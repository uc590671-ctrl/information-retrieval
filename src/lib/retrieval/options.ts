import { RETRIEVAL_MODES, SEARCH_LIMITS } from "@/lib/config/limits";
import type { AppConfig } from "@/lib/config";
import { AppError } from "@/lib/domain/errors";
import type {
  NormalizedSearchOptions,
  RetrievalMode,
  SearchSource,
} from "@/lib/domain/types";
import type { RetrievalDeps } from "@/lib/runtime";

/**
 * 检索算法层的公共执行选项。
 *
 * - `topK`：最终要返回的结果数；
 * - `candidateK`：单路预取数量（必须 ≥ topK）；
 * - `allowBm25Fallback`：仅当 embedding 模型/维度与索引不兼容时，显式允许
 *   Dense / Hybrid / HyDE 回退为 BM25-only；
 * - `source`：Dense 检索的命中来源标记（默认 `dense`，HyDE 的假设文档召回用
 *   `hyde_dense`；不允许传 `bm25`）。
 */
export interface SearchExecOptions {
  deps: RetrievalDeps;
  topK: number;
  candidateK: number;
  allowBm25Fallback?: boolean;
  source?: SearchSource;
}

/** `SearchExecOptions` 的别名，便于 service 层按需使用。 */
export type SearchOptions = SearchExecOptions;

/** `retrieve()` 的执行选项：在公共选项上增加检索模式。 */
export interface RetrieveExecOptions extends SearchExecOptions {
  mode: RetrievalMode;
}

/** `validateSearchOptions` 的原始输入（来自请求/查询串，字段可能缺失或非法）。 */
export interface SearchOptionsInput {
  mode?: string;
  topK?: number;
  candidateK?: number;
  rewriteEnabled?: boolean;
  conversationId?: string;
  allowBm25Fallback?: boolean;
}

const VALID_MODES: ReadonlySet<string> = new Set<string>(RETRIEVAL_MODES);

function invalid(message: string): AppError {
  return new AppError("INVALID_REQUEST", message);
}

function describeValue(value: unknown): string {
  if (typeof value === "number") return Number.isNaN(value) ? "NaN" : String(value);
  if (typeof value === "string") return JSON.stringify(value);
  return String(value);
}

/**
 * 校验并归一化检索选项（§12、§20）。
 *
 * 规则：
 * - `mode` 缺省为 `hybrid`；未知 mode 抛 `INVALID_REQUEST`；
 * - `topK` 缺省为 `config.retrieval.defaultTopK`；必须是 [1, config.retrieval.maxTopK] 内整数；
 * - `candidateK` 缺省为 `max(config.retrieval.candidateK, topK)`；传入时必须合法，
 *   最终结果至少为 `max(config.retrieval.candidateK, topK)`，且不超过
 *   `SEARCH_LIMITS.candidateK.max`；
 * - `rewriteEnabled` / `allowBm25Fallback` 缺省为 `false`；
 * - `conversationId` 仅接受非空字符串（归属校验由 service 层完成）。
 */
export function validateSearchOptions(
  input: SearchOptionsInput,
  config: AppConfig,
): NormalizedSearchOptions {
  const raw = (input ?? {}) as SearchOptionsInput;
  const retrieval = config.retrieval;

  // --- mode ---
  const modeInput = raw.mode === undefined || raw.mode === null ? "hybrid" : raw.mode;
  if (typeof modeInput !== "string" || !VALID_MODES.has(modeInput)) {
    throw invalid(
      `未知检索模式 ${describeValue(modeInput)}。可选模式：${RETRIEVAL_MODES.join("、")}。`,
    );
  }
  const mode = modeInput as RetrievalMode;

  // --- topK ---
  let topK: number;
  if (raw.topK === undefined || raw.topK === null) {
    topK = retrieval.defaultTopK;
  } else {
    const value = raw.topK;
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
      throw invalid(`topK 必须是整数，当前为 ${describeValue(value)}。`);
    }
    if (value < SEARCH_LIMITS.topK.min) {
      throw invalid(`topK 不能小于 ${SEARCH_LIMITS.topK.min}，当前为 ${value}。`);
    }
    if (value > retrieval.maxTopK) {
      throw invalid(`topK 不能超过上限 ${retrieval.maxTopK}，当前为 ${value}。`);
    }
    topK = value;
  }
  if (
    !Number.isInteger(topK) ||
    topK < SEARCH_LIMITS.topK.min ||
    topK > retrieval.maxTopK
  ) {
    // 配置本身可能被外部错误构造；仍以 INVALID_REQUEST 明确拒绝，不静默放行。
    throw invalid(`topK 必须是 [${SEARCH_LIMITS.topK.min}, ${retrieval.maxTopK}] 内的整数。`);
  }

  // --- candidateK ---
  const minimumCandidateK = Math.max(retrieval.candidateK, topK);
  const maxCandidateK = SEARCH_LIMITS.candidateK.max;
  let candidateK: number;
  if (raw.candidateK === undefined || raw.candidateK === null) {
    candidateK = minimumCandidateK;
  } else {
    const value = raw.candidateK;
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) {
      throw invalid(`candidateK 必须是整数，当前为 ${describeValue(value)}。`);
    }
    if (value < SEARCH_LIMITS.candidateK.min || value > maxCandidateK) {
      throw invalid(
        `candidateK 必须在 ${SEARCH_LIMITS.candidateK.min} 到 ${maxCandidateK} 之间，当前为 ${value}。`,
      );
    }
    candidateK = Math.max(value, minimumCandidateK);
  }
  if (candidateK > maxCandidateK) {
    throw invalid(
      `candidateK 不能超过上限 ${maxCandidateK}（当前至少需要 ${candidateK}）。请降低 topK 或配置的候选数。`,
    );
  }

  // --- 布尔开关 ---
  let rewriteEnabled: boolean;
  if (raw.rewriteEnabled === undefined || raw.rewriteEnabled === null) {
    rewriteEnabled = false;
  } else if (typeof raw.rewriteEnabled === "boolean") {
    rewriteEnabled = raw.rewriteEnabled;
  } else {
    throw invalid(`rewriteEnabled 必须是布尔值，当前为 ${describeValue(raw.rewriteEnabled)}。`);
  }

  let allowBm25Fallback: boolean;
  if (raw.allowBm25Fallback === undefined || raw.allowBm25Fallback === null) {
    allowBm25Fallback = false;
  } else if (typeof raw.allowBm25Fallback === "boolean") {
    allowBm25Fallback = raw.allowBm25Fallback;
  } else {
    throw invalid(
      `allowBm25Fallback 必须是布尔值，当前为 ${describeValue(raw.allowBm25Fallback)}。`,
    );
  }

  // --- conversationId ---
  let conversationId: string | undefined;
  if (raw.conversationId !== undefined && raw.conversationId !== null) {
    if (typeof raw.conversationId !== "string") {
      throw invalid("conversationId 必须是字符串。");
    }
    const trimmed = raw.conversationId.trim();
    if (trimmed !== "") conversationId = trimmed;
  }

  const result: NormalizedSearchOptions = {
    mode,
    topK,
    candidateK,
    rewriteEnabled,
    allowBm25Fallback,
  };
  if (conversationId !== undefined) result.conversationId = conversationId;
  return result;
}

/** 把外部传入的 topK/candidateK 规整成非负整数（仅算法层兜底，不替代校验）。 */
export function normalizeTopK(value: number, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : fallback;
}

export function normalizeCandidateK(value: number, topK: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return Math.max(0, topK);
  return Math.max(0, Math.floor(value));
}
