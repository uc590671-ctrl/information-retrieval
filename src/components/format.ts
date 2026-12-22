/**
 * 前端展示辅助：文案映射、格式化、状态判断。
 * 只依赖纯常量（limits / degradation）与类型，不引入任何服务端模块。
 */

import { degradationReasonLabel } from "@/lib/domain/degradation";
import {
  PROGRESS_STAGES,
  RETRIEVAL_MODES,
  SEARCH_LIMITS,
} from "@/lib/config/limits";
import type {
  ConversationMessageDTO,
  ConversationSummaryDTO,
  DocumentSummary,
} from "@/lib/api/contracts";
import type {
  Citation,
  DocumentStatus,
  RetrievalMode,
  SearchHitSource,
} from "@/lib/domain/types";

/** ---------------- 共享 UI 类型 ---------------- */

export type LoadState = "loading" | "ready" | "error";

export type MessagesState = "idle" | "loading" | "ready" | "error";

export interface ChatSettings {
  mode: RetrievalMode;
  topK: number;
  rewriteEnabled: boolean;
  allowBm25Fallback: boolean;
}

export interface DocMeta {
  total: number;
  completed: number;
  processing: number;
  failed: number;
}

export interface UploadLimits {
  maxBytes: number;
  allowedExtensions: readonly string[];
}

export type DocumentFileKind = "pdf" | "docx" | "md" | "txt" | "other";

/** ---------------- 检索模式 ---------------- */

export interface ModeMeta {
  label: string;
  name: string;
  description: string;
}

export const MODE_META: Record<RetrievalMode, ModeMeta> = {
  bm25: {
    label: "BM25",
    name: "关键词检索",
    description:
      "关键词检索：按词项匹配（SQLite FTS5 BM25），适合精确术语、编号与短语，不调用 Embedding。",
  },
  dense: {
    label: "Dense",
    name: "语义检索",
    description:
      "向量语义检索：用 Embedding 计算语义相似度，适合近义表达与概念性问题；需要索引使用相同的 embedding 模型。",
  },
  hybrid: {
    label: "Hybrid",
    name: "混合检索",
    description:
      "混合检索：BM25 与 Dense 各自召回后以 RRF 融合排序，兼顾关键词与语义；任一路失败时可能降级。",
  },
  hyde: {
    label: "HyDE",
    name: "假设文档",
    description:
      "HyDE：先由 LLM 生成假设性回答，再用其向量做 Dense 检索并融合 BM25；LLM 不可用时会自动降级。",
  },
};

export const RETRIEVAL_MODE_OPTIONS: readonly RetrievalMode[] = RETRIEVAL_MODES;

export function modeLabel(mode: string | null | undefined): string {
  if (!mode) return "—";
  return MODE_META[mode as RetrievalMode]?.label ?? mode;
}

export function sourceLabel(source: SearchHitSource | string): string {
  switch (source) {
    case "bm25":
      return "BM25";
    case "dense":
      return "Dense";
    case "hyde_dense":
      return "HyDE·Dense";
    case "hybrid":
      return "Hybrid";
    default:
      return source;
  }
}

/** 将降级原因码转成中文说明（来自共享的 DEGRADATION_LABELS）。 */
export function degradationLabel(reason: string | null | undefined): string | null {
  if (!reason) return null;
  // 支持 '+' 连接的组合原因（rewrite 回退 + hybrid 单路降级等）。
  const label = degradationReasonLabel(reason);
  return label ?? `检索已降级（原因码：${reason}）。`;
}

const WARNING_LABELS: Record<string, string> = {
  EVIDENCE_BUDGET_INSUFFICIENT:
    "检索到的片段超出证据 token 预算，部分片段未用于生成回答。",
  CITATION_VALIDATION_FAILED:
    "模型输出的引用未通过校验，系统已对回答中的引用做修正或降级处理。",
  CITATION_SOURCE_MISSING:
    "部分引用未能对应到有效证据片段，已从引用列表中移除。",
  EVIDENCE_REMOVED_DURING_GENERATION:
    "回答生成期间相关文档已被删除或索引已切换，系统已丢弃本轮答案并返回证据不足提示。",
};

export function warningLabel(code: string): string {
  return WARNING_LABELS[code] ?? `提示：${code}`;
}

/** ---------------- topK ---------------- */

export function clampTopK(value: number): number {
  const { min, max } = SEARCH_LIMITS.topK;
  if (!Number.isFinite(value)) return SEARCH_LIMITS.topK.default;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** ---------------- 时间 / 大小 ---------------- */

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/** 列表/消息里用的紧凑时间：今天 HH:mm / 昨天 HH:mm / M月D日 HH:mm / YYYY年M月D日 */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const now = new Date();
  const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const sameYear = date.getFullYear() === now.getFullYear();
  if (sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()) {
    return `今天 ${time}`;
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${time}`;
  }
  if (sameYear) return `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日`;
}

/** title 属性用的完整时间。 */
export function formatFullDateTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleString("zh-CN", { hour12: false });
}

/** 二进制单位（1 KB = 1024 B），如 20 MB。 */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return "—";
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  const fixed = value.toFixed(digits);
  const trimmed =
    digits > 0 ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed;
  return `${trimmed} ${units[unitIndex]}`;
}

export function formatScore(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) return "—";
  const abs = Math.abs(score);
  if (abs >= 1000) return score.toFixed(1);
  if (abs >= 100) return score.toFixed(2);
  return score.toFixed(4);
}

/** ---------------- 文档类型 / 状态 ---------------- */

export function extensionOf(filename: string): string {
  const base = filename.trim().toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return base.slice(dot);
}

export function documentFileKind(
  doc: Pick<DocumentSummary, "filename" | "mimeType">,
): DocumentFileKind {
  const ext = extensionOf(doc.filename);
  if (ext === ".pdf" || doc.mimeType === "application/pdf") return "pdf";
  if (
    ext === ".docx" ||
    doc.mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
  ) {
    return "docx";
  }
  if (ext === ".md" || ext === ".markdown") return "md";
  if (ext === ".txt" || doc.mimeType.startsWith("text/plain")) return "txt";
  return "other";
}

export function documentFileLabel(kind: DocumentFileKind): string {
  switch (kind) {
    case "pdf":
      return "PDF";
    case "docx":
      return "DOCX";
    case "md":
      return "MD";
    case "txt":
      return "TXT";
    default:
      return "FILE";
  }
}

export interface StatusMeta {
  label: string;
  tone: "neutral" | "info" | "success" | "warn" | "danger";
}

export const DOCUMENT_STATUS_META: Record<DocumentStatus, StatusMeta> = {
  queued: { label: "排队中", tone: "neutral" },
  processing: { label: "处理中", tone: "info" },
  completed: { label: "已完成", tone: "success" },
  failed: { label: "失败", tone: "danger" },
  deleting: { label: "删除中", tone: "warn" },
};

export function documentStatusMeta(status: DocumentStatus): StatusMeta {
  return DOCUMENT_STATUS_META[status] ?? { label: status, tone: "neutral" };
}

const STAGE_LABELS: Record<string, string> = {
  queued: "排队等待",
  parsing: "解析文本",
  chunking: "切分片段",
  embedding: "生成向量",
  indexing: "写入索引",
  activating: "激活索引",
  completed: "完成",
};

export function progressStageLabel(stage: string | null | undefined): string | null {
  if (!stage) return null;
  return STAGE_LABELS[stage] ?? stage;
}

/** 将阶段映射成 0–100 的进度，未知阶段返回 null。 */
export function progressStagePercent(stage: string | null | undefined): number | null {
  if (!stage) return null;
  const index = (PROGRESS_STAGES as readonly string[]).indexOf(stage);
  if (index < 0) return null;
  const last = PROGRESS_STAGES.length - 1;
  return Math.round((index / last) * 100);
}

/** 文档是否仍需轮询：queued/processing/deleting，或最近任务仍在排队/运行。 */
export function needsDocumentPolling(doc: DocumentSummary): boolean {
  if (doc.status === "queued" || doc.status === "processing" || doc.status === "deleting") {
    return true;
  }
  const jobStatus = doc.latestJob?.status;
  return jobStatus === "queued" || jobStatus === "running";
}

/** 最近一次重建索引任务是否正在进行。 */
export function isReindexInProgress(doc: DocumentSummary): boolean {
  const jobStatus = doc.latestJob?.status;
  return doc.status === "completed" && (jobStatus === "queued" || jobStatus === "running");
}

export function isReindexFailed(doc: DocumentSummary): boolean {
  return doc.status === "completed" && doc.latestJob?.status === "failed";
}

/** ---------------- 引用位置 / 回答解析 ---------------- */

export function citationLocationText(
  citation: Pick<Citation, "pageNumber" | "pageStart" | "pageEnd">,
): string {
  const { pageNumber, pageStart, pageEnd } = citation;
  if (typeof pageNumber === "number" && Number.isFinite(pageNumber)) {
    return `第 ${pageNumber} 页`;
  }
  if (
    typeof pageStart === "number" &&
    Number.isFinite(pageStart) &&
    typeof pageEnd === "number" &&
    Number.isFinite(pageEnd) &&
    pageStart !== pageEnd
  ) {
    return `第 ${pageStart}–${pageEnd} 页`;
  }
  if (typeof pageStart === "number" && Number.isFinite(pageStart)) {
    return `第 ${pageStart} 页`;
  }
  if (typeof pageEnd === "number" && Number.isFinite(pageEnd)) {
    return `第 ${pageEnd} 页`;
  }
  return "未标注页码";
}

export type AnswerSegment =
  | { kind: "text"; text: string }
  | { kind: "citation"; citationId: string };

/**
 * 把回答里的 [C1] 标记安全地拆成文本与引用 chip（不渲染 HTML）。
 * 只有标记里每个 token 都命中 citations 的 citationId 时才变成引用，
 * 其余方括号内容原样保留为文本。
 */
export function parseAnswerSegments(
  answer: string,
  citations: ReadonlyArray<Pick<Citation, "citationId">>,
): AnswerSegment[] {
  if (!answer) return [];
  const knownIds = new Set(
    citations.map((citation) => citation.citationId.trim()).filter(Boolean),
  );
  if (knownIds.size === 0) return [{ kind: "text", text: answer }];

  const bracketPattern = /\[([^[\]\n]{1,80})\]/g;
  const segments: AnswerSegment[] = [];
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = bracketPattern.exec(answer)) !== null) {
    const inner = match[1].trim();
    if (!inner) continue;

    let ids = inner
      .split(/\s*[,，、;；]\s*/)
      .map((part) => part.trim())
      .filter(Boolean);
    let allKnown = ids.length > 0 && ids.every((id) => knownIds.has(id));
    if (!allKnown) {
      // 也兼容 "[C1 C2]" 这类空格分隔的写法。
      const spaced = inner.split(/\s+/).filter(Boolean);
      if (spaced.length > 1 && spaced.every((id) => knownIds.has(id))) {
        ids = spaced;
        allKnown = true;
      }
    }
    if (!allKnown) continue;

    if (match.index > cursor) {
      segments.push({ kind: "text", text: answer.slice(cursor, match.index) });
    }
    for (const id of ids) {
      segments.push({ kind: "citation", citationId: id });
    }
    cursor = match.index + match[0].length;
  }

  if (cursor < answer.length) {
    segments.push({ kind: "text", text: answer.slice(cursor) });
  }
  return segments;
}

/** ---------------- 错误可重试性（历史消息用） ---------------- */

const NON_RETRYABLE_CODES = new Set([
  "INVALID_REQUEST",
  "FILE_TOO_LARGE",
  "UNSUPPORTED_FILE_TYPE",
  "DOCUMENT_PARSE_FAILED",
  "NO_EXTRACTABLE_TEXT",
  "DOCUMENT_NOT_FOUND",
  "KNOWLEDGE_BASE_NOT_FOUND",
  "CONVERSATION_NOT_FOUND",
  "MODEL_NOT_CONFIGURED",
  "MODEL_AUTH_FAILED",
  "INDEX_MODEL_MISMATCH",
  "CITATION_VALIDATION_FAILED",
  "INVALID_CONFIG",
  "CONFLICT",
]);

/**
 * 历史消息只有 errorCode、没有 retryable 字段；这里按错误码做保守推断。
 * 当次发送失败时以服务端 error.retryable 为准（不调用本函数）。
 */
export function isLikelyRetryableCode(code: string | null | undefined): boolean {
  if (!code) return true;
  return !NON_RETRYABLE_CODES.has(code);
}

/** ---------------- 会话 / 文档辅助 ---------------- */

export function sortConversations(
  list: ReadonlyArray<ConversationSummaryDTO>,
): ConversationSummaryDTO[] {
  return [...list].sort((a, b) => {
    const diff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
    if (Number.isFinite(diff) && diff !== 0) return diff;
    return b.id.localeCompare(a.id);
  });
}

export function sortDocsNewestFirst(
  list: ReadonlyArray<DocumentSummary>,
): DocumentSummary[] {
  return [...list].sort((a, b) => {
    const diff = Date.parse(b.createdAt) - Date.parse(a.createdAt);
    if (Number.isFinite(diff) && diff !== 0) return diff;
    return b.id.localeCompare(a.id);
  });
}

export function computeDocMeta(docs: ReadonlyArray<DocumentSummary>): DocMeta {
  let completed = 0;
  let processing = 0;
  let failed = 0;
  for (const doc of docs) {
    if (doc.status === "completed") completed += 1;
    else if (doc.status === "failed") failed += 1;
    else processing += 1; // queued / processing / deleting
  }
  return { total: docs.length, completed, processing, failed };
}

export function fileSignature(file: Pick<File, "name" | "size" | "lastModified">): string {
  return `${file.name}::${file.size}::${file.lastModified}`;
}

export function formatAllowedExtensions(extensions: ReadonlyArray<string>): string {
  return extensions.join("、");
}

/** 防满屏的列表 key：取后缀做短码展示（调试面板用）。 */
export function shortId(id: string | null | undefined, tail = 8): string {
  if (!id) return "—";
  return id.length <= tail ? id : `…${id.slice(-tail)}`;
}

/** 会话的最后一条消息是否已经展示了该失败回合（用于避免重复错误卡）。 */
export function lastMessageIsFailedAssistant(
  messages: ReadonlyArray<ConversationMessageDTO>,
): boolean {
  if (messages.length === 0) return false;
  const last = messages[messages.length - 1];
  return last.role === "assistant" && last.status === "failed";
}

/** 某条 assistant 消息前面最近的 user 消息内容（用于“重试此问题”）。 */
export function precedingUserQuestion(
  messages: ReadonlyArray<ConversationMessageDTO>,
  index: number,
): string | null {
  for (let i = index - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === "user") return message.content;
    if (message.role === "assistant") break;
  }
  return null;
}

/** 与后端 NO_EVIDENCE_ANSWER 固定文案保持一致（纯展示比较用）。 */
export const NO_EVIDENCE_ANSWER_TEXT = "当前资料中未找到相关内容。";

export const KB_NAME_MAX_CHARS = SEARCH_LIMITS.kbNameMaxChars;
export const QUESTION_MAX_CHARS = SEARCH_LIMITS.questionMaxChars;
