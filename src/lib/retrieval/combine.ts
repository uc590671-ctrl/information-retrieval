import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import { AppError, isAppError } from "@/lib/domain/errors";
import type { RetrievalResult, SearchHit, SearchSource } from "@/lib/domain/types";
import { logEvent } from "@/lib/observability/logger";
import type { SearchExecOptions } from "./options";
import { normalizeTopK } from "./options";
import { reciprocalRankFusion } from "./rrf";

/**
 * 两路召回（BM25 + 向量路）的统一合并/降级逻辑，供 hybridSearch 与 hydeSearch 共用，
 * 保证单路故障策略（§23）一致：
 *
 * - 两路都成功 → RRF 融合（source = hybrid），degraded=false；
 * - 向量路 `INDEX_MODEL_MISMATCH`：
 *     - allowBm25Fallback=true 且 BM25 成功 → BM25-only，reason INDEX_MODEL_MISMATCH_BM25_FALLBACK；
 *     - 否则抛原 INDEX_MODEL_MISMATCH（即使 BM25 成功也不静默回退）；
 * - 向量路其他失败 + BM25 成功 → BM25-only（保持 source='bm25'），reason = 调用方给定（HYBRID/HYDE_DENSE_FAILED）；
 * - BM25 失败 + 向量路成功 → 向量-only（保持 source='dense'/'hyde_dense'），reason = 调用方给定；
 * - 两路都失败 → 优先抛 INDEX_MODEL_MISMATCH，否则抛 SEARCH_FAILED（带 cause）；
 * - 降级时保持单路 source，不标成 hybrid；rank 截断到 topK 后从 1 重新编号。
 */

export interface RouteOutcome {
  ok: boolean;
  hits?: SearchHit[];
  error?: unknown;
}

export interface CombineRoutesParams {
  mode: "hybrid" | "hyde";
  queryUsed: string;
  knowledgeBaseId: string;
  options: SearchExecOptions;
  bm25: RouteOutcome;
  dense: RouteOutcome;
  /** 向量路在本次融合中使用的来源标记：hybrid → 'dense'，HyDE → 'hyde_dense'。 */
  denseSource: "dense" | "hyde_dense";
  reasons: { denseFailed: string; bm25Failed: string };
}

export function toRouteOutcome(settled: PromiseSettledResult<SearchHit[]>): RouteOutcome {
  if (settled.status === "fulfilled") return { ok: true, hits: settled.value };
  return { ok: false, error: settled.reason };
}

export function describeErrorCode(error: unknown): string {
  if (isAppError(error)) return error.code;
  if (error instanceof Error) return error.name;
  return "UnknownError";
}

/** 单路降级结果：截取 topK，rank 从 1 连续重排；source 等字段保持原样。 */
export function finalizeSingleRouteHits(hits: SearchHit[], topK: number): SearchHit[] {
  const limit = normalizeTopK(topK, 0);
  return hits.slice(0, limit).map((hit, index) => ({ ...hit, rank: index + 1 }));
}

function errorTag(error: unknown): string | null {
  return error === undefined || error === null ? null : describeErrorCode(error);
}

/**
 * 合并两路 outcome。成功则返回 RetrievalResult；失败按上述策略抛 AppError。
 */
export function combineRouteOutcomes(params: CombineRoutesParams): RetrievalResult {
  const { mode, queryUsed, knowledgeBaseId, options, bm25, dense, denseSource, reasons } =
    params;
  const config = options.deps.config;
  const topK = normalizeTopK(options.topK, 0);
  const candidateK = normalizeTopK(options.candidateK, topK);

  const denseMismatch =
    !dense.ok && isAppError(dense.error) && dense.error.code === "INDEX_MODEL_MISMATCH";
  const bm25Mismatch =
    !bm25.ok && isAppError(bm25.error) && bm25.error.code === "INDEX_MODEL_MISMATCH";

  const diagnostics = {
    mode,
    knowledgeBaseId,
    topK,
    candidateK,
    bm25ErrorCode: bm25.ok ? null : errorTag(bm25.error),
    denseErrorCode: dense.ok ? null : errorTag(dense.error),
  };

  const bm25Hits = bm25.ok ? (bm25.hits ?? []) : [];
  const denseHits = dense.ok ? (dense.hits ?? []) : [];

  // ---- 两路成功：RRF 融合 ----
  if (bm25.ok && dense.ok) {
    const weights: Partial<Record<SearchSource, number>> = {
      bm25: config.retrieval.rrfWeightBm25,
      [denseSource]: config.retrieval.rrfWeightDense,
    };
    const fused = reciprocalRankFusion(
      [
        { source: "bm25", hits: bm25Hits },
        { source: denseSource, hits: denseHits },
      ],
      { rrfK: config.retrieval.rrfK, weights, topK },
    );
    return { mode, queryUsed, hits: fused, degraded: false };
  }

  // ---- 仅 BM25 成功 ----
  if (bm25.ok) {
    if (denseMismatch && options.allowBm25Fallback !== true) {
      // 模型不兼容不能当普通网络错误吞掉：未显式允许回退时必须让调用方看到。
      logEvent("retrieval_index_model_mismatch", { ...diagnostics, fallbackAllowed: false }, "warn");
      throw dense.error;
    }
    const reason = denseMismatch
      ? DEGRADATION_REASONS.INDEX_MODEL_MISMATCH_BM25_FALLBACK
      : reasons.denseFailed;
    logEvent("retrieval_degraded", { ...diagnostics, reason }, "warn");
    return {
      mode,
      queryUsed,
      hits: finalizeSingleRouteHits(bm25Hits, topK),
      degraded: true,
      degradationReason: reason,
    };
  }

  // ---- 仅向量路成功 ----
  if (dense.ok) {
    logEvent("retrieval_degraded", { ...diagnostics, reason: reasons.bm25Failed }, "warn");
    return {
      mode,
      queryUsed,
      hits: finalizeSingleRouteHits(denseHits, topK),
      degraded: true,
      degradationReason: reasons.bm25Failed,
    };
  }

  // ---- 两路都失败：INDEX_MODEL_MISMATCH 优先 ----
  const mismatchError = denseMismatch ? dense.error : bm25Mismatch ? bm25.error : undefined;
  if (mismatchError !== undefined) {
    logEvent("retrieval_failed", { ...diagnostics, reason: "INDEX_MODEL_MISMATCH" }, "warn");
    throw mismatchError;
  }

  logEvent("retrieval_failed", { ...diagnostics, reason: "BOTH_ROUTES_FAILED" }, "error");
  throw new AppError(
    "SEARCH_FAILED",
    mode === "hyde"
      ? "HyDE 检索失败：BM25 与假设文档向量两路召回均失败，请稍后重试或改用其他检索模式。"
      : "混合检索失败：BM25 与 Dense 两路召回均失败，请稍后重试或改用其他检索模式。",
    {
      cause: dense.error ?? bm25.error,
      retryable: false,
      details: { ...diagnostics },
    },
  );
}
