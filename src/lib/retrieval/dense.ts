import { AppError, isAppError } from "@/lib/domain/errors";
import type { SearchHit, SearchSource } from "@/lib/domain/types";
import { getActiveChunksWithFilenamesByIds } from "@/lib/storage/chunkRepo";
import { searchVectors } from "@/lib/storage/vectorStore";
import { listActiveEmbeddingInfo } from "@/lib/storage/versionRepo";
import { validateEmbedding } from "./math";
import type { SearchExecOptions } from "./options";
import { normalizeTopK } from "./options";
import {
  assertActiveEmbeddingCompatibility,
  checkEmbeddingCompatibility,
} from "./compatibility";

export { checkEmbeddingCompatibility } from "./compatibility";

/**
 * Dense 向量检索（§6、§23）。
 *
 * 流程：
 *   1. 空 query → []（不调用 provider）；
 *   2. embedding provider 为空 → `MODEL_NOT_CONFIGURED`；
 *   3. 读取知识库 active 索引的 embedding 模型/维度：无 active 文档 → []；
 *   4. 先按 provider 声明的模型/维度做兼容性预检（不兼容直接 `INDEX_MODEL_MISMATCH`，
 *      不会把不兼容当普通网络错误吞掉）；
 *   5. `embedQuery(query)`（超时/重试由 provider 负责）→ 校验向量；
 *   6. 用 `listActiveEmbeddingInfo` 再次校验模型/维度；多模型、维度不一致均抛
 *      `INDEX_MODEL_MISMATCH`，消息提示"重建索引"；
 *   7. `searchVectors({ knowledgeBaseId, vector, limit: candidateK, embeddingModel, dimensions })`
 *      —— 存储层返回 cosine similarity（越大越相关），**不做** 1-distance 转换；
 *   8. 可选 `config.retrieval.minDenseScore` 过滤（保留 score >= 阈值）；
 *   9. 按 similarity 降序（tie-break：documentId → chunkIndex），跳过缺失 chunk，
 *      最终最多 topK 条，rank 从 1 连续编号；source 默认 `dense`，HyDE 传 `hyde_dense`。
 *
 * 注意：Dense 失败不会自动回退 BM25；显式回退由 `retrieve` / `hybridSearch` / `hydeSearch`
 * 根据 `allowBm25Fallback` 处理。
 */

const DENSE_SOURCES: ReadonlySet<SearchSource> = new Set<SearchSource>(["dense", "hyde_dense"]);

function modelNotConfigured(): AppError {
  return new AppError(
    "MODEL_NOT_CONFIGURED",
    "尚未配置 Embedding 服务，无法执行 Dense 向量检索。请在页面右上角「API 设置」中配置 Embedding。",
  );
}

export async function denseSearch(
  query: string,
  knowledgeBaseId: string,
  options: SearchExecOptions,
): Promise<SearchHit[]> {
  const text = typeof query === "string" ? query : "";
  if (text.trim() === "") return [];
  const topK = normalizeTopK(options.topK);
  if (topK <= 0) return [];
  const candidateK = normalizeTopK(options.candidateK, topK);
  if (candidateK <= 0) return [];

  const { deps } = options;
  const provider = deps.embedding;
  if (!provider) throw modelNotConfigured();

  const source = options.source ?? "dense";
  if (!DENSE_SOURCES.has(source)) {
    throw new AppError(
      "INVALID_REQUEST",
      `Dense 检索的 source 只能是 dense 或 hyde_dense，当前为 ${String(source)}。`,
    );
  }

  // 1) 知识库是否有 active 索引；无 active 文档直接返回 []（不调用 embedding）。
  const activeIndexInfo = listActiveEmbeddingInfo(knowledgeBaseId);
  if (activeIndexInfo.length === 0) return [];

  const queryModel = provider.modelId();
  const declaredDimensions = provider.dimensions();

  // 2) 先用 provider 声明的模型/维度做预检：明显不兼容时不必浪费一次 embedding 调用。
  assertActiveEmbeddingCompatibility(activeIndexInfo, queryModel, declaredDimensions);

  // 3) 生成查询向量（超时/重试/错误映射由 provider 负责）。
  let rawVector: number[];
  try {
    rawVector = await provider.embedQuery(text);
  } catch (error) {
    if (isAppError(error)) throw error;
    throw new AppError("EMBEDDING_FAILED", "Embedding 查询向量生成失败，请稍后重试。", {
      cause: error,
      retryable: true,
      details: { operation: "embedQuery" },
    });
  }
  let queryVector: number[];
  try {
    queryVector = validateEmbedding(rawVector);
  } catch (error) {
    if (isAppError(error)) throw error;
    throw new AppError("EMBEDDING_FAILED", "Embedding 查询向量无效。", {
      cause: error,
      retryable: false,
      details: { operation: "embedQuery" },
    });
  }

  // 4) 用实际查询向量维度完成兼容性校验（覆盖 provider 未声明维度的情况）。
  //    provider 声明了维度却返回了不同长度的向量 → 视为 embedding 服务错误，
  //    不能带着错误维度去 searchVectors 静默得到空结果。
  const actualDimensions = queryVector.length;
  if (declaredDimensions !== undefined && declaredDimensions !== actualDimensions) {
    throw new AppError(
      "EMBEDDING_FAILED",
      `Embedding 服务返回的查询向量维度（${actualDimensions}）与其声明维度（${declaredDimensions}）不一致，请检查 embedding 模型/维度配置。`,
      {
        retryable: false,
        details: {
          operation: "embedQuery",
          declaredDimensions,
          actualDimensions,
        },
      },
    );
  }
  const queryDimensions = declaredDimensions ?? actualDimensions;
  assertActiveEmbeddingCompatibility(activeIndexInfo, queryModel, queryDimensions);

  // 5) 精确余弦扫描（存储层返回 similarity，越大越相关；调用方不转换距离）。
  let results: ReturnType<typeof searchVectors>;
  try {
    results = searchVectors({
      knowledgeBaseId,
      vector: queryVector,
      limit: candidateK,
      embeddingModel: queryModel,
      dimensions: queryDimensions,
    });
  } catch (error) {
    if (isAppError(error)) throw error;
    throw new AppError("SEARCH_FAILED", "Dense 向量检索失败，请稍后重试。", {
      cause: error,
      retryable: false,
      details: { operation: "searchVectors" },
    });
  }

  // 6) 可选最低相似度阈值（默认关闭）；保留 score >= minDenseScore。
  const minDenseScore = deps.config.retrieval.minDenseScore;
  const filtered = results
    .filter((result) => Number.isFinite(result.score))
    .filter(
      (result) =>
        minDenseScore === null ||
        minDenseScore === undefined ||
        result.score >= minDenseScore,
    );

  // 存储层已按 (score desc, documentId asc, chunkIndex asc) 排序；这里再显式排序一次，
  // 保证规则独立于存储实现。
  filtered.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.documentId !== b.documentId) return a.documentId < b.documentId ? -1 : 1;
    if (a.chunkIndex !== b.chunkIndex) return a.chunkIndex - b.chunkIndex;
    return a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0;
  });

  const pool = filtered.slice(0, candidateK);
  if (pool.length === 0) return [];

  const chunkPairs = getActiveChunksWithFilenamesByIds(
    pool.map((result) => result.chunkId),
    knowledgeBaseId,
  );
  const byChunkId = new Map(chunkPairs.map((pair) => [pair.chunk.id, pair]));

  const hits: SearchHit[] = [];
  for (const result of pool) {
    const pair = byChunkId.get(result.chunkId);
    if (!pair) continue; // 检索与读取之间被删除/退役：跳过，不伪造 chunk。
    hits.push({
      chunk: pair.chunk,
      filename: pair.filename,
      score: result.score,
      rank: hits.length + 1,
      source,
    });
    if (hits.length >= topK) break;
  }
  return hits;
}
