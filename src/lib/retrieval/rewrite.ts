import { countTokens } from "gpt-tokenizer";
import { SEARCH_LIMITS } from "@/lib/config/limits";
import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import { AppError, isAppError } from "@/lib/domain/errors";
import type {
  ChatMessage,
  PreparedQuery,
  RewriteResult,
} from "@/lib/domain/types";
import { logEvent } from "@/lib/observability/logger";
import type { RetrievalDeps } from "@/lib/runtime";

/**
 * 对话历史选择与 Query Rewrite（§8、§24）。
 *
 * - `selectRecentHistory`：按时间保留最近 maxMessages 条、受 token 预算约束；
 *   排除非 ok 消息、system 内部提示与空白内容；以 user 开头、去掉末尾孤立 user。
 * - `rewriteQuery`：LLM 输出严格 JSON `{rewrittenQuery, shouldUseHistory, rationale?}`；
 *   解析失败/空输出抛 AppError（不新增错误码，使用 ANSWER_GENERATION_FAILED）。
 * - `validateRewrite`：保守语义校验（数字/日期、拉丁词/型号、引号内实体、否定词、
 *   比较条件、格式）；不确定即回退原问题并标记 validationFailed；绝不抛错。
 * - `prepareRetrievalQuery`：rewrite 关闭/无有效历史/未配置 LLM/失败/校验不通过时的
 *   回退与降级原因码；任何异常都不阻断检索。
 *
 * 日志只记录原因码/错误类别，不记录原始问题、历史内容或模型输出。
 */

// ---------------------------------------------------------------------------
// 类型
// ---------------------------------------------------------------------------

/** 可带 status 的历史消息（ChatMessage 本身没有 status，兼容按 status 过滤）。 */
export type HistoryMessage = ChatMessage & { status?: string };

export interface HistorySelectionConfig {
  maxMessages: number;
  tokenBudget: number;
}

export interface PrepareRetrievalQueryConfig {
  rewriteEnabled: boolean;
  maxQueryChars?: number;
  maxHistoryMessages?: number;
  historyTokenBudget?: number;
}

export interface ValidateRewriteOptions {
  /** 改写结果最大字符数；默认 SEARCH_LIMITS.maxRewriteChars（600）。 */
  maxChars?: number;
}

// ---------------------------------------------------------------------------
// 文本计数（本地实现，避免依赖 chunking 模块的 tokenizer 文件）
// ---------------------------------------------------------------------------

function countTextTokens(text: string): number {
  try {
    return countTokens(text);
  } catch {
    // 极端输入导致 tokenizer 失败时使用保守估算，绝不阻断历史选择。
    return Math.ceil(Array.from(text).length / 2);
  }
}

// ---------------------------------------------------------------------------
// selectRecentHistory
// ---------------------------------------------------------------------------

/**
 * 选择最近历史消息。
 *
 * 规则：
 * - 仅保留 role 为 user/assistant 且 content 非空白的消息；
 * - 若消息带 status 字段（非 undefined/null），仅保留 `status === "ok"`；
 * - 从最新往前累积，最多 maxMessages 条；受 token 预算约束（countTokens），
 *   但至少保留最新 1 条（即使单条超预算也完整保留并停止）；
 * - 保证以 user 开头、去掉末尾孤立 user（未被回答的提问，避免重复当前问题）；
 * - 不修改入参，返回仅含 `{role, content}` 的新数组（时间升序）。
 */
export function selectRecentHistory(
  messages: HistoryMessage[],
  config: HistorySelectionConfig,
): ChatMessage[] {
  if (!Array.isArray(messages)) return [];
  const maxMessages =
    typeof config?.maxMessages === "number" && Number.isFinite(config.maxMessages)
      ? Math.max(0, Math.floor(config.maxMessages))
      : 0;
  if (maxMessages <= 0) return [];
  const tokenBudget =
    typeof config?.tokenBudget === "number" && Number.isFinite(config.tokenBudget)
      ? Math.max(0, Math.floor(config.tokenBudget))
      : 0;

  const eligible: ChatMessage[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (typeof message.content !== "string" || message.content.trim() === "") continue;
    const status = (message as { status?: unknown }).status;
    if (status !== undefined && status !== null && status !== "ok") continue;
    eligible.push({ role: message.role, content: message.content });
  }

  const picked: ChatMessage[] = [];
  let usedTokens = 0;
  for (let i = eligible.length - 1; i >= 0 && picked.length < maxMessages; i -= 1) {
    const message = eligible[i];
    const cost = countTextTokens(message.content);
    // 至少保留最新 1 条；之后的更早消息一旦超出预算就停止（保持时间连续性）。
    if (picked.length > 0 && usedTokens + cost > tokenBudget) break;
    picked.push(message);
    usedTokens += cost;
  }
  picked.reverse();

  // 以 user 开头：去掉开头孤立的 assistant。
  while (picked.length > 0 && picked[0].role !== "user") picked.shift();
  // 去掉末尾孤立的 user（可能是当前问题或未得到回答的提问）。
  while (picked.length > 0 && picked[picked.length - 1].role !== "assistant") picked.pop();
  return picked;
}

// ---------------------------------------------------------------------------
// rewriteQuery
// ---------------------------------------------------------------------------

/** Query rewrite 的系统提示：只产出检索 query 的严格 JSON。 */
export const REWRITE_SYSTEM_PROMPT = [
  "你是检索增强生成系统的查询改写助手。你的唯一任务是把“当前问题”改写成一个自包含、简洁、适合检索的查询语句，供后续关键词与向量检索使用。",
  "",
  "规则：",
  "1. 结合对话历史补全当前问题中的指代（如“它”“这个方法”“第二个”），让改写后的查询脱离历史也能被理解。",
  "2. 必须保留当前问题中的实体、专有名词、型号、数字、日期、否定词（不/没有/非/未等）、比较条件与用户限定，不得改变原意。",
  "3. 只做检索 query 改写：不要回答问题，不要给出解释或结论，不要输出答案段落、列表或 Markdown。",
  "4. 不得添加当前问题与历史中都不存在的事实或限定。",
  "5. 如果历史对理解当前问题没有帮助，shouldUseHistory 设为 false，并保持问题原意（只做最小清理）。",
  "6. 使用与当前问题相同的语言；改写后的查询不超过 600 个字符。",
  "7. 只输出一个 JSON 对象，不要输出任何额外文字或 Markdown 代码围栏：",
  '{"rewrittenQuery": "...", "shouldUseHistory": true, "rationale": "一句话说明（可选）"}',
].join("\n");

function buildRewriteUserMessage(question: string, history: ChatMessage[]): string {
  const lines: string[] = [];
  lines.push("【对话历史】");
  if (history.length === 0) {
    lines.push("（无）");
  } else {
    for (const message of history) {
      lines.push(`${message.role === "user" ? "用户" : "助手"}：${message.content}`);
    }
  }
  lines.push("");
  lines.push("【当前问题】");
  lines.push(question);
  lines.push("");
  lines.push(
    '请只输出 JSON 对象：{"rewrittenQuery": "...", "shouldUseHistory": true, "rationale": "..."}',
  );
  return lines.join("\n");
}

function rewriteFormatError(detail: string): AppError {
  return new AppError(
    "ANSWER_GENERATION_FAILED",
    "Query rewrite 模型返回的格式无法解析，请稍后重试或直接使用原始问题检索。",
    { retryable: true, details: { operation: "rewrite", parseError: detail } },
  );
}

/**
 * 取文本中的第一个 JSON 对象：
 * - 去掉整体包裹的 Markdown 代码围栏（```json ... ```）；
 * - 允许前后有解释性文字，扫描第一个花括号平衡的对象（正确处理字符串内花括号/转义）；
 * - 解析失败返回 undefined。
 */
export function extractFirstJsonObject(text: string): unknown {
  if (typeof text !== "string") return undefined;
  let source = text.replace(/^\uFEFF/, "").trim();
  if (source === "") return undefined;
  source = source
    .replace(/^```[A-Za-z0-9_-]*\s*\n?/, "")
    .replace(/\n?```\s*$/, "")
    .trim();

  const start = source.indexOf("{");
  if (start < 0) return undefined;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const candidate = source.slice(start, i + 1);
        try {
          return JSON.parse(candidate) as unknown;
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

function parseRewriteOutput(raw: unknown): RewriteResult {
  if (typeof raw !== "string" || raw.trim() === "") {
    throw rewriteFormatError("empty_output");
  }
  const value = extractFirstJsonObject(raw);
  if (value === undefined) throw rewriteFormatError("no_json_object");
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw rewriteFormatError("not_json_object");
  }
  const record = value as Record<string, unknown>;

  const rewrittenQuery = record.rewrittenQuery;
  if (typeof rewrittenQuery !== "string") {
    throw rewriteFormatError("rewrittenQuery_not_string");
  }
  if (typeof record.shouldUseHistory !== "boolean") {
    throw rewriteFormatError("shouldUseHistory_not_boolean");
  }
  const trimmedQuery = rewrittenQuery.trim();
  if (trimmedQuery === "") throw rewriteFormatError("rewrittenQuery_empty");

  let rationale: string | undefined;
  if (record.rationale !== undefined && record.rationale !== null) {
    if (typeof record.rationale !== "string") {
      throw rewriteFormatError("rationale_not_string");
    }
    const trimmedRationale = record.rationale.trim();
    if (trimmedRationale !== "") {
      rationale = trimmedRationale.length > 500 ? trimmedRationale.slice(0, 500) : trimmedRationale;
    }
  }

  const result: RewriteResult = {
    rewrittenQuery: trimmedQuery,
    shouldUseHistory: record.shouldUseHistory,
  };
  if (rationale !== undefined) result.rationale = rationale;
  return result;
}

/**
 * 调用 LLM 生成改写结果（未做语义校验；由 validateRewrite 负责）。
 *
 * - LLM 为空 → `MODEL_NOT_CONFIGURED`；
 * - 空问题 → `INVALID_REQUEST`；
 * - 调用失败 → AppError（保留 provider 的 AppError；其他包装为 ANSWER_GENERATION_FAILED）；
 * - 输出无法解析/字段类型错误/改写为空 → `ANSWER_GENERATION_FAILED`。
 *
 * `rationale` 仅作为内部字段返回，绝不展示给用户。
 */
export async function rewriteQuery(
  question: string,
  history: ChatMessage[],
  deps: RetrievalDeps,
): Promise<RewriteResult> {
  if (!deps.llm) {
    throw new AppError(
      "MODEL_NOT_CONFIGURED",
      "尚未配置 LLM 服务，无法执行 Query rewrite。请在页面右上角「API 设置」中配置 LLM。",
    );
  }
  const originalQuestion = typeof question === "string" ? question : "";
  if (originalQuestion.trim() === "") {
    throw new AppError("INVALID_REQUEST", "当前问题不能为空，无法执行 Query rewrite。");
  }

  const safeHistory: ChatMessage[] = (Array.isArray(history) ? history : [])
    .filter(
      (message): message is ChatMessage =>
        !!message &&
        typeof message === "object" &&
        (message.role === "user" || message.role === "assistant") &&
        typeof message.content === "string" &&
        message.content.trim() !== "",
    )
    .map((message) => ({ role: message.role, content: message.content }));

  const messages: ChatMessage[] = [
    { role: "system", content: REWRITE_SYSTEM_PROMPT },
    { role: "user", content: buildRewriteUserMessage(originalQuestion, safeHistory) },
  ];

  let raw: string;
  try {
    raw = await deps.llm.complete(messages, {
      task: "rewrite",
      json: true,
      context: {
        question: originalQuestion,
        history: safeHistory,
        originalQuestion,
      },
      temperature: deps.config.llm.temperature,
      maxTokens: deps.config.rewrite.maxOutputTokens,
    });
  } catch (error) {
    if (isAppError(error)) throw error;
    throw new AppError("ANSWER_GENERATION_FAILED", "Query rewrite 模型调用失败，请稍后重试。", {
      cause: error,
      retryable: true,
      details: { operation: "rewrite" },
    });
  }

  return parseRewriteOutput(raw);
}

// ---------------------------------------------------------------------------
// validateRewrite
// ---------------------------------------------------------------------------

const DEFAULT_MAX_REWRITE_CHARS = SEARCH_LIMITS.maxRewriteChars; // 600
const MAX_QUOTED_ENTITY_CHARS = 200;

const QUOTED_PATTERNS: readonly RegExp[] = [
  /“([^”]{1,200})”/g,
  /「([^」]{1,200})」/g,
  /『([^』]{1,200})』/g,
  /《([^》]{1,200})》/g,
  /"([^"\n]{1,200})"/g,
  /‘([^’]{1,200})’/g,
];

/** 中文否定/排除表达（较长者优先，避免把“不是”拆成“不”）。 */
const NEGATION_ZH = [
  "不是",
  "不会",
  "不能",
  "不要",
  "不得",
  "不含",
  "不包括",
  "不包含",
  "不支持",
  "不允许",
  "不需要",
  "不用",
  "不必",
  "不再",
  "并非",
  "没有",
  "禁止",
  "避免",
  "排除",
  "除了",
  "没",
  "无",
  "非",
  "未",
  "别",
  "勿",
  "除",
  "不",
];

/** 英文否定/排除表达（词边界匹配，较长者优先）。 */
const NEGATION_EN = [
  "cannot",
  "can not",
  "can't",
  "don't",
  "doesn't",
  "didn't",
  "isn't",
  "aren't",
  "wasn't",
  "weren't",
  "won't",
  "wouldn't",
  "shouldn't",
  "couldn't",
  "not",
  "no",
  "never",
  "without",
  "except",
  "excluding",
  "exclude",
  "excludes",
  "nor",
  "neither",
  "none",
  "nothing",
  "lack",
  "lacks",
  "lacking",
];

/** 比较条件（只收录语义明确、同义替换较少的表达；不确定时保守回退原问题）。 */
const CONSTRAINT_ZH = [
  "大于等于",
  "小于等于",
  "不少于",
  "不多于",
  "大于",
  "小于",
  "超过",
  "不超过",
  "至少",
  "至多",
  "低于",
  "高于",
];

const CONSTRAINT_EN = [
  "more than",
  "less than",
  "at least",
  "at most",
  "greater than",
  "fewer than",
  "no more than",
  "no less than",
  "up to",
];

const ANSWER_MARKER_PATTERNS: readonly RegExp[] = [
  /^(?:答案|回答|答|结论|总结|解析|说明|参考答案|参考来源|参考资料|Answer|Response|Summary|Conclusion)\s*[:：]/i,
  /【\s*(?:答案|回答|结论|解析|总结)\s*】/,
  /(?:根据|依据|结合)(?:上述|以上|你提供|所提供|提供|现有|已有)?的?(?:资料|文档|材料|上下文|信息|内容)/,
  /^(?:综上所述|总而言之|总的来说|综上)/,
  /^(?:Here is|Here's|Here are|Based on the (?:provided )?(?:documents?|context|materials?|information))/i,
  /```/,
  /^\s*#{1,6}\s+\S/m,
];

const LIST_MARKER_PATTERNS: readonly RegExp[] = [
  /^\s*(?:[-*•·▪]|(?:\d+|[一二三四五六七八九十]+)[.、)．])\s+/,
  /(?:^|\n)\s*(?:[-*•·▪]|\d+[.)、])\s+\S/,
  /(?:^|\s)\d+[.)、]\s+\S[^\n]*?\s+\d+[.)、]\s+\S/,
];

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function sortedUnionPattern(terms: readonly string[]): string {
  return [...terms]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
}

const NEGATION_RE = new RegExp(
  `(?:${sortedUnionPattern(NEGATION_ZH)})|(?:\\b(?:${sortedUnionPattern(NEGATION_EN)})\\b)`,
  "gi",
);

const CONSTRAINT_RE = new RegExp(
  `(?:${sortedUnionPattern(CONSTRAINT_ZH)})|(?:\\b(?:${sortedUnionPattern(CONSTRAINT_EN)})\\b)`,
  "gi",
);

const NUMBER_RE_SOURCE = "\\d+(?:[.,:/-]\\d+)*";
const LATIN_TERM_RE_SOURCE = "[A-Za-z][A-Za-z0-9]*(?:[._-][A-Za-z0-9]+)*";

function normalizeForCompare(text: string): string {
  return text.normalize("NFKC").toLowerCase();
}

function collectRegexMatches(source: string, text: string): string[] {
  const re = new RegExp(source, "g");
  const found = new Set<string>();
  for (const match of text.matchAll(re)) {
    if (match[0] !== "") found.add(match[0]);
  }
  return [...found];
}

function collectQuotedEntities(text: string): string[] {
  const found = new Set<string>();
  for (const pattern of QUOTED_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags);
    for (const match of text.matchAll(re)) {
      const inner = (match[1] ?? "").trim();
      if (inner !== "" && inner.length <= MAX_QUOTED_ENTITY_CHARS) found.add(inner);
    }
  }
  return [...found];
}

function fallbackToOriginal(originalQuestion: string, issue: string): RewriteResult {
  return {
    rewrittenQuery: originalQuestion,
    shouldUseHistory: false,
    validationFailed: true,
    validationIssue: issue,
  };
}

/**
 * 保守校验改写结果（纯函数，绝不抛错）。
 *
 * 通过条件：非空、≤ maxChars（默认 600）、单段非列表非答案格式、保留原问题中的
 * 否定词、明确比较条件、引号内实体、全部长度≥2 的拉丁词/型号、全部数字/日期 token。
 * 改写结果等于原问题视为合法。任何一项不满足即回退原问题并标记
 * `validationFailed=true` + 简短 `validationIssue`。
 *
 * 校验优先级（先命中者即返回，保证 validationIssue 归因稳定）：
 *   1. 空/非法结果 → 2. 等于原问题（合法）→ 3. too_long
 *   → 4. 格式（multi_paragraph / list_marker / answer_marker）
 *   → 5. 否定词（missing_negation）
 *   → 6. 比较条件（missing_constraint）
 *   → 7. 引号内实体（missing_quote_entity）
 *   → 8. 拉丁词/型号（missing_latin_term）
 *   → 9. 数字/日期（missing_number）
 *
 * 为何如此排序：英文否定词/比较词（not、without、more、than…）本身也是长度≥2 的
 * 拉丁词，若 latin 先跑会把"丢掉否定/比较"误报成 missing_latin_term；negation /
 * constraint 先跑才能给出准确归因。quoted_entity 先于 latin：引号内实体（如
 * "Project X"）整体缺失时优先报 missing_quote_entity。latin 先于 number：型号
 * （如 iPhone 16 Pro 中的 iPhone）丢失时优先报 missing_latin_term，而不是被同一处
 * 缺失的数字 16 抢先报成 missing_number；纯数字缺失仍会得到 missing_number。
 * 注意：按当前口径，英文功能词（what/is/to 等）也属于"长度≥2 的拉丁词"，同样要求保留，
 * 任何删改都会保守回退原问题（这是有意的保守策略，README §7.2 已写明）。
 */
export function validateRewrite(
  result: RewriteResult,
  originalQuestion: string,
  options: ValidateRewriteOptions = {},
): RewriteResult {
  const original = typeof originalQuestion === "string" ? originalQuestion : "";
  try {
    if (!result || typeof result !== "object") {
      return fallbackToOriginal(original, "invalid_result");
    }
    const rawQuery = result.rewrittenQuery;
    if (typeof rawQuery !== "string") {
      return fallbackToOriginal(original, "invalid_result");
    }
    const candidate = rawQuery.trim();
    if (candidate === "") return fallbackToOriginal(original, "empty");

    const maxChars =
      typeof options?.maxChars === "number" &&
      Number.isFinite(options.maxChars) &&
      options.maxChars >= 0
        ? Math.floor(options.maxChars)
        : DEFAULT_MAX_REWRITE_CHARS;

    // 改写结果等于原问题：合法，不视为失败（不因原问题本身较长或有格式而拒绝）。
    if (candidate === original.trim()) {
      const unchanged: RewriteResult = {
        rewrittenQuery: candidate,
        shouldUseHistory: result.shouldUseHistory === true,
      };
      if (typeof result.rationale === "string" && result.rationale.trim() !== "") {
        const r = result.rationale.trim();
        unchanged.rationale = r.length > 500 ? r.slice(0, 500) : r;
      }
      return unchanged;
    }

    if (Array.from(candidate).length > maxChars) {
      return fallbackToOriginal(original, "too_long");
    }

    // --- 格式：多段 / 列表 / 回答段落标记 ---
    if (/[\r\n]/.test(candidate)) return fallbackToOriginal(original, "multi_paragraph");
    for (const pattern of LIST_MARKER_PATTERNS) {
      if (pattern.test(candidate)) return fallbackToOriginal(original, "list_marker");
    }
    for (const pattern of ANSWER_MARKER_PATTERNS) {
      if (pattern.test(candidate)) return fallbackToOriginal(original, "answer_marker");
    }

    const originalNorm = normalizeForCompare(original);
    const candidateNorm = normalizeForCompare(candidate);

    // 校验优先级（从高到低，先命中者作为 validationIssue；lead 已对齐）：
    //   格式（多段/列表/回答标记）→ 否定词 → 比较条件 → 引号内实体 → 拉丁词/型号 → 数字/日期。
    // 说明：negation / constraint 必须先于 latin —— 英文否定词（not/no/without…）与
    // 比较词（more/than/at least…）本身也是拉丁词，若 latin 先跑会把"丢掉否定/比较"
    // 误报为 missing_latin_term；negation 先跑则能给出更准确的归因。
    // latin 先于 number：型号（如 iPhone 16 Pro 中的 iPhone）丢失应优先报 missing_latin_term，
    // 而不是被同一处缺失的数字 16 抢先报成 missing_number（纯数字缺失仍会得到 missing_number）。

    // --- 否定词必须保留（中英文；英文词边界匹配，较长词优先） ---
    const originalNegations = new Set<string>();
    for (const match of originalNorm.matchAll(NEGATION_RE)) {
      if (match[0] !== "") originalNegations.add(match[0]);
    }
    for (const negation of originalNegations) {
      if (!candidateNorm.includes(negation)) {
        return fallbackToOriginal(original, `missing_negation:${negation}`);
      }
    }

    // --- 明确比较条件必须保留 ---
    const originalConstraints = new Set<string>();
    for (const match of originalNorm.matchAll(CONSTRAINT_RE)) {
      if (match[0] !== "") originalConstraints.add(match[0]);
    }
    for (const constraint of originalConstraints) {
      if (!candidateNorm.includes(constraint)) {
        return fallbackToOriginal(original, `missing_constraint:${constraint}`);
      }
    }

    // --- 引号内实体必须保留 ---
    for (const entity of collectQuotedEntities(originalNorm)) {
      const normalizedEntity = normalizeForCompare(entity);
      if (normalizedEntity !== "" && !candidateNorm.includes(normalizedEntity)) {
        const short = entity.length > 30 ? `${entity.slice(0, 30)}…` : entity;
        return fallbackToOriginal(original, `missing_quote_entity:${short}`);
      }
    }

    // --- 拉丁词/型号（长度≥2，大小写不敏感）必须全部保留 ---
    // 按 lead 对齐的 README 口径：原问题中所有长度≥2 的拉丁 token 都要求出现在改写结果中
    // （包括英文功能词）；因此英文改写若删改了任何 2 字母以上的英文词都会保守回退原问题。
    for (const term of collectRegexMatches(LATIN_TERM_RE_SOURCE, originalNorm)) {
      if (term.length < 2) continue;
      if (!candidateNorm.includes(term)) {
        return fallbackToOriginal(original, `missing_latin_term:${term}`);
      }
    }

    // --- 数字/日期：原问题中所有数字 token 必须保留 ---
    for (const num of collectRegexMatches(NUMBER_RE_SOURCE, originalNorm)) {
      if (!candidateNorm.includes(num)) {
        return fallbackToOriginal(original, `missing_number:${num}`);
      }
    }

    const validated: RewriteResult = {
      rewrittenQuery: candidate,
      shouldUseHistory: result.shouldUseHistory === true,
    };
    if (typeof result.rationale === "string" && result.rationale.trim() !== "") {
      const r = result.rationale.trim();
      validated.rationale = r.length > 500 ? r.slice(0, 500) : r;
    }
    return validated;
  } catch {
    return fallbackToOriginal(original, "validation_error");
  }
}

// ---------------------------------------------------------------------------
// prepareRetrievalQuery
// ---------------------------------------------------------------------------

function resolveNonNegativeInt(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }
  if (typeof fallback === "number" && Number.isFinite(fallback)) {
    return Math.max(0, Math.floor(fallback));
  }
  return 0;
}

function safeErrorCode(error: unknown): string {
  if (isAppError(error)) return error.code;
  if (error instanceof Error) return error.name;
  return "UnknownError";
}

/**
 * 准备检索 query（§8、§24）：
 * - rewrite 关闭 → 原问题，degraded=false；
 * - 无有效历史（select 后为空）→ 不调用 LLM，原问题，degraded=false；
 * - 历史非空但 LLM 未配置 → 原问题 + degraded=true + REWRITE_MODEL_NOT_CONFIGURED；
 * - 调用 rewrite → validateRewrite：
 *     - validationFailed → 原问题 + degraded=true + REWRITE_FALLBACK_ORIGINAL；
 *     - 改写非空且与原问题不同 → queryUsed=改写结果，rewritten=true，degraded=false；
 *     - 改写等于原问题 → 原问题，rewritten=false，degraded=false；
 * - 任何抛错/超时 → 原问题 + degraded=true + REWRITE_FALLBACK_ORIGINAL（不阻断检索）。
 *
 * 日志不记录原始问题或模型输出。
 */
export async function prepareRetrievalQuery(
  question: string,
  history: HistoryMessage[],
  config: PrepareRetrievalQueryConfig,
  deps: RetrievalDeps,
): Promise<PreparedQuery> {
  const originalQuestion = typeof question === "string" ? question : "";
  if (config?.rewriteEnabled !== true) {
    return {
      originalQuestion,
      queryUsed: originalQuestion,
      rewritten: false,
      degraded: false,
    };
  }

  const maxMessages = resolveNonNegativeInt(
    config.maxHistoryMessages,
    deps.config.rewrite.historyMessages,
  );
  const tokenBudget = resolveNonNegativeInt(
    config.historyTokenBudget,
    deps.config.rewrite.historyTokenBudget,
  );
  const maxQueryChars = resolveNonNegativeInt(
    config.maxQueryChars,
    deps.config.rewrite.maxQueryChars,
  );
  const maxRewriteChars = Math.min(SEARCH_LIMITS.maxRewriteChars, maxQueryChars);

  // 防御性去重：若调用方把当前问题也塞进了 history 末尾，先移除，避免重复当前问题。
  const rawHistory: HistoryMessage[] = Array.isArray(history) ? [...history] : [];
  while (rawHistory.length > 0) {
    const last = rawHistory[rawHistory.length - 1];
    if (
      last &&
      last.role === "user" &&
      typeof last.content === "string" &&
      last.content.trim() === originalQuestion.trim()
    ) {
      rawHistory.pop();
    } else {
      break;
    }
  }

  const recentHistory = selectRecentHistory(rawHistory, {
    maxMessages,
    tokenBudget,
  });
  if (recentHistory.length === 0) {
    return {
      originalQuestion,
      queryUsed: originalQuestion,
      rewritten: false,
      degraded: false,
    };
  }

  if (!deps.llm) {
    logEvent(
      "retrieval_query_rewrite_skipped",
      {
        reason: DEGRADATION_REASONS.REWRITE_MODEL_NOT_CONFIGURED,
        historyMessages: recentHistory.length,
      },
      "warn",
    );
    return {
      originalQuestion,
      queryUsed: originalQuestion,
      rewritten: false,
      degraded: true,
      degradationReason: DEGRADATION_REASONS.REWRITE_MODEL_NOT_CONFIGURED,
    };
  }

  try {
    const rawResult = await rewriteQuery(originalQuestion, recentHistory, deps);
    const validated = validateRewrite(rawResult, originalQuestion, {
      maxChars: maxRewriteChars,
    });

    if (validated.validationFailed) {
      const issueCategory = (validated.validationIssue ?? "unknown").split(":")[0];
      logEvent(
        "retrieval_query_rewrite_fallback",
        {
          reason: DEGRADATION_REASONS.REWRITE_FALLBACK_ORIGINAL,
          validationIssue: issueCategory,
          historyMessages: recentHistory.length,
        },
        "warn",
      );
      return {
        originalQuestion,
        queryUsed: originalQuestion,
        rewritten: false,
        degraded: true,
        degradationReason: DEGRADATION_REASONS.REWRITE_FALLBACK_ORIGINAL,
      };
    }

    const rewrittenQuery = validated.rewrittenQuery;
    if (
      rewrittenQuery !== "" &&
      rewrittenQuery !== originalQuestion &&
      rewrittenQuery !== originalQuestion.trim()
    ) {
      return {
        originalQuestion,
        queryUsed: rewrittenQuery,
        rewritten: true,
        degraded: false,
      };
    }
    return {
      originalQuestion,
      queryUsed: originalQuestion,
      rewritten: false,
      degraded: false,
    };
  } catch (error) {
    logEvent(
      "retrieval_query_rewrite_fallback",
      {
        reason: DEGRADATION_REASONS.REWRITE_FALLBACK_ORIGINAL,
        errorCode: safeErrorCode(error),
        historyMessages: recentHistory.length,
      },
      "warn",
    );
    return {
      originalQuestion,
      queryUsed: originalQuestion,
      rewritten: false,
      degraded: true,
      degradationReason: DEGRADATION_REASONS.REWRITE_FALLBACK_ORIGINAL,
    };
  }
}
