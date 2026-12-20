import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import type { RetrievalResult } from "@/lib/domain/types";
import { bm25Search } from "./bm25";
import {
  combineRouteOutcomes,
  toRouteOutcome,
  type RouteOutcome,
} from "./combine";
import { denseSearch } from "./dense";
import type { SearchExecOptions } from "./options";
import { normalizeTopK } from "./options";

export type { RouteOutcome };

/**
 * Hybrid 检索（§7、§23）：并行跑 BM25 与 Dense，然后：
 * - 两路成功 → RRF 融合（weights: rrfWeightBm25 / rrfWeightDense；rrfK；topK），
 *   命中 source='hybrid'，sourceRanks 含 bm25 与 dense；
 * - dense 抛 INDEX_MODEL_MISMATCH → 仅当 options.allowBm25Fallback 时 BM25-only
 *   （reason INDEX_MODEL_MISMATCH_BM25_FALLBACK），否则抛 INDEX_MODEL_MISMATCH；
 * - dense 其他失败且 bm25 成功 → BM25-only（reason HYBRID_DENSE_FAILED）；
 * - bm25 失败且 dense 成功 → Dense-only（reason HYBRID_BM25_FAILED）；
 * - 两路都失败 → 抛 INDEX_MODEL_MISMATCH（若存在）否则 SEARCH_FAILED。
 *
 * 单路降级时保持单路 source（bm25 / dense）并截到 topK、rank 从 1 重排。
 * 单路预取数量为 candidateK（≥ topK），RRF 之后再截最终 topK。
 */
export async function hybridSearch(
  query: string,
  knowledgeBaseId: string,
  options: SearchExecOptions,
): Promise<RetrievalResult> {
  const text = typeof query === "string" ? query : "";
  if (text.trim() === "") {
    return { mode: "hybrid", queryUsed: text, hits: [], degraded: false };
  }

  const topK = normalizeTopK(options.topK, 0);
  const candidateK = normalizeTopK(options.candidateK, topK);
  // 单路必须预取到至少 candidateK（且不少于 topK）条，供 RRF 融合后截 topK。
  const prefetchK = Math.max(candidateK, topK);

  const routeOptions: SearchExecOptions = {
    deps: options.deps,
    topK: prefetchK,
    candidateK: prefetchK,
    allowBm25Fallback: options.allowBm25Fallback,
  };

  const [bm25Settled, denseSettled] = await Promise.allSettled([
    bm25Search(text, knowledgeBaseId, routeOptions),
    denseSearch(text, knowledgeBaseId, { ...routeOptions, source: "dense" }),
  ]);

  return combineRouteOutcomes({
    mode: "hybrid",
    queryUsed: text,
    knowledgeBaseId,
    options,
    bm25: toRouteOutcome(bm25Settled),
    dense: toRouteOutcome(denseSettled),
    denseSource: "dense",
    reasons: {
      denseFailed: DEGRADATION_REASONS.HYBRID_DENSE_FAILED,
      bm25Failed: DEGRADATION_REASONS.HYBRID_BM25_FAILED,
    },
  });
}

