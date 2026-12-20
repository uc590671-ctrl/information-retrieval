import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import { AppError, isAppError } from "@/lib/domain/errors";
import type { RetrievalResult } from "@/lib/domain/types";
import { logEvent } from "@/lib/observability/logger";
import { bm25Search } from "./bm25";
import { denseSearch } from "./dense";
import { hybridSearch } from "./hybrid";
import { hydeSearch } from "./hyde";
import type { RetrieveExecOptions } from "./options";
import { normalizeTopK } from "./options";

/**
 * 检索模块统一入口（§12、§23）。
 *
 * 模式分派：
 * - bm25   → bm25Search；失败照抛（不回退 Dense）；
 * - dense  → denseSearch；失败照抛。仅当 `INDEX_MODEL_MISMATCH` 且
 *            `options.allowBm25Fallback === true` 时显式回退 BM25-only：
 *            mode 仍为 'dense'，hits 保持 source='bm25'，degraded=true，
 *            reason=INDEX_MODEL_MISMATCH_BM25_FALLBACK；
 * - hybrid → hybridSearch（内部 RRF / 单路降级）；
 * - hyde   → hydeSearch（内部假设文档 + RRF / 单路降级 / 回退 hybrid）。
 *
 * 空/纯空白 query：所有模式统一返回空结果（degraded=false），不触发 provider 检查。
 * 所有失败最终以 AppError 抛出（交上层映射为错误响应）。
 */
export async function retrieve(
  query: string,
  knowledgeBaseId: string,
  options: RetrieveExecOptions,
): Promise<RetrievalResult> {
  const mode = (options as { mode?: unknown } | undefined)?.mode;
  const text = typeof query === "string" ? query : "";
  const emptyResult = (resolvedMode: RetrievalResult["mode"]): RetrievalResult => ({
    mode: resolvedMode,
    queryUsed: text,
    hits: [],
    degraded: false,
  });

  switch (mode) {
    case "bm25": {
      if (text.trim() === "") return emptyResult("bm25");
      const hits = await bm25Search(text, knowledgeBaseId, options);
      return { mode: "bm25", queryUsed: text, hits, degraded: false };
    }

    case "dense": {
      if (text.trim() === "") return emptyResult("dense");
      try {
        const hits = await denseSearch(text, knowledgeBaseId, {
          ...options,
          source: "dense",
        });
        return { mode: "dense", queryUsed: text, hits, degraded: false };
      } catch (error) {
        if (
          isAppError(error) &&
          error.code === "INDEX_MODEL_MISMATCH" &&
          options.allowBm25Fallback === true
        ) {
          logEvent(
            "retrieval_index_model_mismatch",
            {
              mode: "dense",
              knowledgeBaseId,
              topK: normalizeTopK(options.topK, 0),
              fallback: "bm25",
            },
            "warn",
          );
          try {
            const hits = await bm25Search(text, knowledgeBaseId, options);
            return {
              mode: "dense",
              queryUsed: text,
              hits, // source 保持 'bm25'
              degraded: true,
              degradationReason: DEGRADATION_REASONS.INDEX_MODEL_MISMATCH_BM25_FALLBACK,
            };
          } catch (fallbackError) {
            logEvent(
              "retrieval_bm25_fallback_failed",
              {
                mode: "dense",
                knowledgeBaseId,
                errorCode: isAppError(fallbackError)
                  ? fallbackError.code
                  : fallbackError instanceof Error
                    ? fallbackError.name
                    : "UnknownError",
              },
              "error",
            );
            // 回退也失败：保留最可操作的 INDEX_MODEL_MISMATCH（不吞掉不兼容错误）。
            throw error;
          }
        }
        throw error;
      }
    }

    case "hybrid": {
      const result = await hybridSearch(text, knowledgeBaseId, options);
      return { ...result, mode: "hybrid" };
    }

    case "hyde": {
      const result = await hydeSearch(text, knowledgeBaseId, options);
      return { ...result, mode: "hyde" };
    }

    default:
      throw new AppError(
        "INVALID_REQUEST",
        `未知检索模式：${String(mode)}。可选模式：bm25、dense、hybrid、hyde。`,
      );
  }
}

// ---- 公共选项与校验 ----
export * from "./options";

// ---- 单路检索 ----
export { bm25Search } from "./bm25";
export { denseSearch, checkEmbeddingCompatibility } from "./dense";
export { assertActiveEmbeddingCompatibility } from "./compatibility";

// ---- RRF / 合并 ----
export { reciprocalRankFusion } from "./rrf";
export type { RrfOptions, RrfResultList } from "./rrf";
export {
  combineRouteOutcomes,
  describeErrorCode,
  finalizeSingleRouteHits,
  toRouteOutcome,
} from "./combine";
export type { CombineRoutesParams, RouteOutcome } from "./combine";

// ---- Hybrid / HyDE ----
export { hybridSearch } from "./hybrid";
export {
  generateHypotheticalDocument,
  HYDE_SYSTEM_PROMPT,
  hydeSearch,
} from "./hyde";

// ---- Query rewrite / 历史选择 ----
export {
  extractFirstJsonObject,
  prepareRetrievalQuery,
  REWRITE_SYSTEM_PROMPT,
  rewriteQuery,
  selectRecentHistory,
  validateRewrite,
} from "./rewrite";
export type {
  HistoryMessage,
  HistorySelectionConfig,
  PrepareRetrievalQueryConfig,
  ValidateRewriteOptions,
} from "./rewrite";
