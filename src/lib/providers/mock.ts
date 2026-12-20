/**
 * 确定性 mock 演示 provider。
 *
 * 仅用于离线演示与流程验证：
 * - 不访问网络、不伪装真实模型；isMock() 恒为 true；
 * - 相同输入永远得到相同输出（不使用 Math.random / 时间）；
 * - mock embedding 用词项哈希 + CJK 二元组生成 L2 归一化向量，零向量有确定性回退；
 * - mock LLM 严格读取 LlmTaskContext：rewrite 回显问题，hyde 生成通用假设性描述，
 *   answer/repair 只从 evidence 摘录并附带 evidence 内的 citationId，不编造事实。
 */
import type { AppConfig } from "@/lib/config";
import { AppError } from "@/lib/domain/errors";
import type { ChatMessage } from "@/lib/domain/types";
import { deterministicUnit, fnv1a32, validateEmbedding } from "@/lib/retrieval/math";
import { tokenizeForBm25 } from "@/lib/retrieval/tokenize";
import type {
  EmbeddingProvider,
  LlmCompletionOptions,
  LlmEvidenceContext,
  LlmProvider,
  LlmTask,
  LlmTaskContext,
} from "./types";

export const DEFAULT_MOCK_EMBEDDING_DIMENSIONS = 384;
const DEFAULT_MOCK_EMBEDDING_MODEL = "mock-hash-embedding-v1";
const DEFAULT_MOCK_LLM_MODEL = "mock-demo-llm-v1";
const NO_EVIDENCE_ANSWER = "当前资料中未找到相关内容。";
const GENERIC_MOCK_ANSWER =
  "（mock 演示输出）当前未配置真实模型任务，本内容仅用于离线演示，不代表真实模型回答。";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Mock embedding：确定性哈希向量
// ---------------------------------------------------------------------------

/**
 * 从文本抽取 hash 特征：
 * - tokenizeForBm25（不过滤停用词）得到的词/字；
 * - 连续汉字的二元组（提升中文查询与文档因分词差异导致的失配召回）。
 */
function extractMockFeatures(text: string): Map<string, number> {
  const features = new Map<string, number>();
  const add = (key: string, weight: number): void => {
    features.set(key, (features.get(key) ?? 0) + weight);
  };

  for (const token of tokenizeForBm25(text, undefined, { stopwords: false })) {
    add(`w:${token}`, 1);
  }

  const normalized = text.normalize("NFKC").toLowerCase();
  const hanRuns = normalized.match(/\p{Script=Han}+/gu) ?? [];
  for (const run of hanRuns) {
    const chars = Array.from(run);
    for (let i = 0; i + 1 < chars.length; i += 1) {
      add(`b:${chars[i]}${chars[i + 1]}`, 0.5);
    }
  }
  return features;
}

/** 零特征/哈希抵消时的回退：由 hash(text) 播种的确定性非零向量，再 L2 归一化。 */
function fallbackMockVector(seedText: string, dimensions: number): number[] {
  const seed = fnv1a32(seedText);
  const vector = new Array<number>(dimensions).fill(0);
  let normSq = 0;
  for (let i = 0; i < dimensions; i += 1) {
    const sample = deterministicUnit((seed + Math.imul(i + 1, 0x9e3779b1)) | 0);
    const value = sample - 0.5;
    vector[i] = value;
    normSq += value * value;
  }
  if (normSq > 0 && Number.isFinite(normSq)) {
    const norm = Math.sqrt(normSq);
    for (let i = 0; i < dimensions; i += 1) vector[i] /= norm;
  } else {
    vector[0] = 1;
  }
  return vector;
}

/**
 * 生成确定性的 mock embedding 向量：
 * 每个特征用 fnv1a32 哈希到 [0, dimensions) 的一个槽位，符号由另一哈希决定；
 * 累加后做 L2 归一化；结果必为有限非零向量。
 */
export function buildMockEmbeddingVector(text: string, dimensions: number): number[] {
  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new AppError("INVALID_CONFIG", "mock embedding 维度必须是正整数。", {
      httpStatus: 500,
    });
  }
  const safeText = typeof text === "string" ? text : String(text ?? "");
  const vector = new Array<number>(dimensions).fill(0);

  for (const [feature, weight] of extractMockFeatures(safeText)) {
    if (!Number.isFinite(weight) || weight === 0) continue;
    const position = fnv1a32(`pos|${feature}`) % dimensions;
    const sign = (fnv1a32(`sign|${feature}`) & 1) === 0 ? 1 : -1;
    vector[position] += sign * weight;
  }

  let normSq = 0;
  for (let i = 0; i < dimensions; i += 1) normSq += vector[i] * vector[i];
  if (!Number.isFinite(normSq) || normSq <= 0) {
    return validateEmbedding(fallbackMockVector(safeText, dimensions), dimensions);
  }
  const norm = Math.sqrt(normSq);
  for (let i = 0; i < dimensions; i += 1) vector[i] /= norm;
  return validateEmbedding(vector, dimensions);
}

/** 确定性哈希 mock embedding provider（isMock() === true）。 */
export class MockEmbeddingProvider implements EmbeddingProvider {
  private readonly dimensionsValue: number;
  private readonly model: string;

  constructor(config: AppConfig) {
    const configured = config.embedding.dimensions;
    const mockDims = config.mock?.embeddingDimensions;
    const dimensions =
      typeof configured === "number" && Number.isFinite(configured)
        ? configured
        : typeof mockDims === "number" && Number.isFinite(mockDims)
          ? mockDims
          : DEFAULT_MOCK_EMBEDDING_DIMENSIONS;
    if (!Number.isInteger(dimensions) || dimensions <= 0) {
      throw new AppError("INVALID_CONFIG", "mock embedding 维度必须是正整数。", {
        httpStatus: 500,
      });
    }
    this.dimensionsValue = dimensions;
    this.model =
      typeof config.embedding.model === "string" && config.embedding.model.trim() !== ""
        ? config.embedding.model
        : DEFAULT_MOCK_EMBEDDING_MODEL;
  }

  modelId(): string {
    return this.model;
  }

  dimensions(): number {
    return this.dimensionsValue;
  }

  isMock(): boolean {
    return true;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (!Array.isArray(texts)) {
      throw new AppError("INVALID_REQUEST", "embedDocuments 需要字符串数组。", {
        retryable: false,
      });
    }
    return texts.map((text) => buildMockEmbeddingVector(text, this.dimensionsValue));
  }

  async embedQuery(text: string): Promise<number[]> {
    const vectors = await this.embedDocuments([text]);
    return vectors[0];
  }
}

// ---------------------------------------------------------------------------
// Mock LLM：严格按 options.task / options.context 生成确定性输出
// ---------------------------------------------------------------------------

function taskOf(options: LlmCompletionOptions): LlmTask {
  return options.task ?? options.context?.task ?? "generic";
}

function extractLastUserMessage(messages: ChatMessage[]): string {
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (
      message &&
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.trim() !== ""
    ) {
      return message.content.trim();
    }
  }
  return "";
}

/** 问题来源：context.question → 最后一条 user message → context.originalQuestion → ""。 */
function resolveQuestion(
  context: LlmTaskContext | undefined,
  messages: ChatMessage[],
): string {
  const fromContext = context?.question;
  if (typeof fromContext === "string" && fromContext.trim() !== "") {
    return fromContext.trim();
  }
  const fromMessages = extractLastUserMessage(messages);
  if (fromMessages !== "") return fromMessages;
  const original = context?.originalQuestion;
  if (typeof original === "string" && original.trim() !== "") {
    return original.trim();
  }
  return "";
}

/**
 * rewrite 的历史来源：context.history 优先（包括显式空数组，表示“无历史”，
 * 此时不回退 messages）；未提供时从 messages 中兜底解析。
 */
function resolveRewriteHistory(
  context: LlmTaskContext | undefined,
  messages: ChatMessage[],
): ChatMessage[] {
  if (Array.isArray(context?.history)) return context.history;
  if (!Array.isArray(messages)) return [];
  // 以最后一条非空 user message 作为“当前问题”，它之前的 user/assistant 消息视为历史。
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (
      message &&
      message.role === "user" &&
      typeof message.content === "string" &&
      message.content.trim() !== ""
    ) {
      lastUserIndex = i;
      break;
    }
  }
  if (lastUserIndex <= 0) return [];
  const history: ChatMessage[] = [];
  for (let i = 0; i < lastUserIndex; i += 1) {
    const message = messages[i];
    if (!message) continue;
    if (message.role !== "user" && message.role !== "assistant") continue;
    if (typeof message.content !== "string" || message.content.trim() === "") continue;
    history.push({ role: message.role, content: message.content });
  }
  return history;
}

/**
 * rewrite 的确定性输出：
 * - history 中存在与当前 question 不同的 user 消息时，把“最后一条历史 user 问题”
 *   与当前问题拼接（shouldUseHistory=true），让 follow-up 指代能带上上一轮问题检索；
 * - 否则原样返回当前 question（shouldUseHistory=false）。
 * assistant 消息只用于保持上下文结构，不参与 lastUserQuestion 计算。
 */
function buildRewriteOutput(
  question: string,
  context: LlmTaskContext | undefined,
  messages: ChatMessage[],
): string {
  const history = resolveRewriteHistory(context, messages);
  let lastUserQuestion = "";
  let hasDifferentUserQuestion = false;
  for (const message of history) {
    if (!message || message.role !== "user" || typeof message.content !== "string") continue;
    const content = message.content.trim();
    if (content === "") continue;
    lastUserQuestion = content;
    if (content !== question) hasDifferentUserQuestion = true;
  }
  if (lastUserQuestion !== "" && hasDifferentUserQuestion) {
    return JSON.stringify({
      rewrittenQuery: `${lastUserQuestion} ${question}`.trim(),
      shouldUseHistory: true,
    });
  }
  return JSON.stringify({ rewrittenQuery: question, shouldUseHistory: false });
}

function clipChars(text: string, maxChars: number): string {
  const chars = Array.from(text.replace(/\s+/g, " ").trim());
  if (chars.length <= maxChars) return chars.join("");
  return `${chars.slice(0, maxChars).join("")}…`;
}

/** HyDE 假设性说明：只做召回，不编造具体数字/事实，长度 ≤ 2000。 */
function buildHydeText(question: string): string {
  const clipped = clipChars(question, 600);
  const subject = clipped !== "" ? `关于“${clipped}”的资料说明：` : "资料说明：";
  const text =
    `${subject}该主题涉及相关概念、方法、条件与示例，可能包含定义、适用场景与注意事项。` +
    "本段文字为检索召回生成的假设性描述，并非已核实的事实，不应作为回答依据。";
  // 上面最多约 700 字符；仍按硬上限截断，保证契约 ≤ 2000。
  return text.length <= 2000 ? text : `${text.slice(0, 1999)}…`;
}

function stripTrailingSentencePunctuation(text: string): string {
  return text.replace(/[。！？!?…\.]+$/u, "").trim();
}

/** 去掉 evidence 原文中的 [xxx] 形式，避免文档内容被误判为回答引用标记。 */
function neutralizeSquareBrackets(text: string): string {
  return text.replace(/\[([^\[\]\n]{1,80})\]/g, "（$1）");
}

/**
 * 从 evidence.text 开头摘录一句话（或前 ~160 字符），去掉末尾标点供拼接。
 * 只做截取与空白规整，不添加原文没有的事实/数字。
 */
function extractLeadSnippet(rawText: string, maxChars = 160): string {
  const clean = rawText.replace(/\s+/g, " ").trim();
  if (clean === "") return "";
  const chars = Array.from(clean);
  let end = Math.min(chars.length, maxChars);
  for (let i = 0; i < end; i += 1) {
    const ch = chars[i];
    if (ch === "。" || ch === "！" || ch === "？" || ch === "!" || ch === "?") {
      end = i + 1;
      break;
    }
    if (ch === "." && (i + 1 === chars.length || chars[i + 1] === " ")) {
      end = i + 1;
      break;
    }
  }
  let snippet = chars.slice(0, end).join("").trim();
  if (end < chars.length && !/[。！？!?.…]$/.test(snippet)) snippet += "…";
  snippet = neutralizeSquareBrackets(snippet);
  return stripTrailingSentencePunctuation(snippet);
}

function noEvidenceAnswer(): string {
  return JSON.stringify({ answer: NO_EVIDENCE_ANSWER, citedChunkIds: [] });
}

/**
 * answer/repair 的相关性守卫所用的“问题”：
 * 只采信结构化的 context.question / context.originalQuestion，不从 messages 猜问题
 * （answer prompt 的最后一条 user message 含整段 evidence，拿它做词项匹配会恒为命中）。
 */
function resolveGuardQuestion(context: LlmTaskContext | undefined): string {
  const fromContext = context?.question;
  if (typeof fromContext === "string" && fromContext.trim() !== "") {
    return fromContext.trim();
  }
  const original = context?.originalQuestion;
  if (typeof original === "string" && original.trim() !== "") {
    return original.trim();
  }
  return "";
}

function questionTermSet(question: string): Set<string> {
  return new Set(tokenizeForBm25(question, undefined, { stopwords: true }));
}

/** evidence.text 的 token 集合与问题词项是否有非空交集（确定性的相关性守卫）。 */
function evidenceSharesTerm(text: string, questionTerms: Set<string>): boolean {
  if (questionTerms.size === 0) return false;
  for (const term of tokenizeForBm25(text, undefined, { stopwords: true })) {
    if (questionTerms.has(term)) return true;
  }
  return false;
}

/**
 * answer / repair：只从前 1–2 条合法 evidence 摘录并在句末附 [citationId]。
 * repair 场景的 invalidCitationIds 会被过滤；若没有剩余合法 evidence，返回“未找到”。
 * 相关性守卫：有结构化 question 时，只使用文本与问题有词项交集的 evidence，
 * 避免 dense 检索的无关 chunk 被 mock 拿来作答；无交集则明确返回“未找到”。
 */
function buildGroundedAnswer(
  evidence: LlmEvidenceContext[] | undefined,
  invalidCitationIds: string[] | undefined,
  questionForGuard: string,
): string {
  const invalid = new Set<string>();
  if (Array.isArray(invalidCitationIds)) {
    for (const id of invalidCitationIds) {
      if (typeof id === "string") invalid.add(id);
    }
  }
  const questionTerms =
    questionForGuard !== "" ? questionTermSet(questionForGuard) : undefined;

  const chosen: Array<{ citationId: string; chunkId: string; snippet: string }> = [];
  const seenCitationIds = new Set<string>();
  const candidates = Array.isArray(evidence) ? evidence : [];
  for (const item of candidates) {
    if (chosen.length >= 2) break;
    if (!isRecord(item)) continue;
    const citationId = typeof item.citationId === "string" ? item.citationId : "";
    const chunkId = typeof item.chunkId === "string" ? item.chunkId : "";
    const text = typeof item.text === "string" ? item.text : "";
    if (citationId.trim() === "" || chunkId.trim() === "" || text.trim() === "") continue;
    if (invalid.has(citationId)) continue;
    if (seenCitationIds.has(citationId)) continue;
    if (questionTerms !== undefined && !evidenceSharesTerm(text, questionTerms)) continue;
    const snippet = extractLeadSnippet(text, 160);
    if (snippet === "") continue;
    seenCitationIds.add(citationId);
    chosen.push({ citationId, chunkId, snippet });
  }

  if (chosen.length === 0) return noEvidenceAnswer();

  const segments = chosen.map((entry) => `${entry.snippet}[${entry.citationId}]`);
  const answer = `根据检索到的资料：${segments.join("；")}。`;
  return JSON.stringify({
    answer,
    citedChunkIds: chosen.map((entry) => entry.chunkId),
    citedCitationIds: chosen.map((entry) => entry.citationId),
  });
}

function genericOutput(json: boolean): string {
  if (json) {
    return JSON.stringify({ answer: GENERIC_MOCK_ANSWER, citedChunkIds: [] });
  }
  return GENERIC_MOCK_ANSWER;
}

/** 确定性 mock LLM provider（isMock() === true，不做任何网络调用）。 */
export class MockLlmProvider implements LlmProvider {
  private readonly model: string;

  constructor(config: AppConfig) {
    this.model =
      typeof config.llm.model === "string" && config.llm.model.trim() !== ""
        ? config.llm.model
        : DEFAULT_MOCK_LLM_MODEL;
  }

  modelId(): string {
    return this.model;
  }

  isMock(): boolean {
    return true;
  }

  async complete(
    messages: ChatMessage[],
    options: LlmCompletionOptions = {},
  ): Promise<string> {
    const task = taskOf(options);
    const context = options.context;

    switch (task) {
      case "rewrite":
        return buildRewriteOutput(resolveQuestion(context, messages), context, messages);
      case "hyde":
        return buildHydeText(resolveQuestion(context, messages));
      case "answer":
      case "repair":
        return buildGroundedAnswer(
          context?.evidence,
          context?.invalidCitationIds,
          resolveGuardQuestion(context),
        );
      case "generic":
      default:
        return genericOutput(Boolean(options.json));
    }
  }
}
