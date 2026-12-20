import { AppError } from "@/lib/domain/errors";

/**
 * Embedding 模型/维度兼容性检查（§6、§23）。
 *
 * 不能只因维度相同就认定两个模型兼容：索引模型与查询模型必须完全一致，
 * 且索引维度与查询维度必须一致。不兼容时抛出 `INDEX_MODEL_MISMATCH`，
 * 用户消息里明确提示"重建索引"，供上层映射为 409 错误或显式 BM25 回退。
 */

export interface EmbeddingCompatibilityDimensions {
  index: number;
  query: number;
}

export interface ActiveEmbeddingDescriptor {
  embeddingModel: string;
  embeddingDimensions: number;
}

function describeModel(value: unknown): string {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : "（未知）";
}

function describeDimensions(value: unknown): string {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "（未知）";
}

/**
 * 校验一组索引模型/维度与查询模型/维度是否兼容；不兼容抛
 * `AppError("INDEX_MODEL_MISMATCH")`，消息含"重建索引"。
 */
export function checkEmbeddingCompatibility(
  indexModel: string,
  queryModel: string,
  dimensions: { index: number; query: number },
): void {
  const index = describeModel(indexModel);
  const query = describeModel(queryModel);
  const indexDims = dimensions?.index;
  const queryDims = dimensions?.query;

  const modelOk =
    typeof indexModel === "string" &&
    typeof queryModel === "string" &&
    indexModel.trim() !== "" &&
    queryModel.trim() !== "" &&
    indexModel.trim() === queryModel.trim();
  const dimensionsOk =
    typeof indexDims === "number" &&
    typeof queryDims === "number" &&
    Number.isFinite(indexDims) &&
    Number.isFinite(queryDims) &&
    indexDims > 0 &&
    queryDims > 0 &&
    indexDims === queryDims;

  if (modelOk && dimensionsOk) return;

  const reasons: string[] = [];
  if (!modelOk) reasons.push(`embedding 模型不一致（索引：${index}；当前查询：${query}）`);
  if (!dimensionsOk) {
    reasons.push(
      `向量维度不一致（索引：${describeDimensions(indexDims)}；当前查询：${describeDimensions(queryDims)}）`,
    );
  }

  throw new AppError(
    "INDEX_MODEL_MISMATCH",
    `索引与当前 embedding 查询不兼容：${reasons.join("；")}。请重建索引（在文档列表中对该文档执行"重建索引"，或使用当前 embedding 配置重新上传并索引）后再使用 Dense / Hybrid / HyDE 检索。`,
    {
      retryable: false,
      details: {
        indexModel: index,
        queryModel: query,
        indexDimensions: indexDims,
        queryDimensions: queryDims,
      },
    },
  );
}

/**
 * 校验知识库内所有 active 索引版本与当前查询的兼容性。
 *
 * - active 版本存在多个不同 embedding 模型 → 抛 INDEX_MODEL_MISMATCH；
 * - active 版本维度不一致 → 抛 INDEX_MODEL_MISMATCH；
 * - 任一 active 版本与查询模型/维度不一致 → 抛 INDEX_MODEL_MISMATCH。
 *
 * `queryDimensions` 未知（provider 未声明维度、尚未 embed）时只校验模型与
 * 库内一致性，维度留待拿到实际向量长度后再校验。
 */
export function assertActiveEmbeddingCompatibility(
  active: readonly ActiveEmbeddingDescriptor[],
  queryModel: string,
  queryDimensions: number | undefined,
): void {
  if (active.length === 0) return;

  const models = Array.from(new Set(active.map((entry) => entry.embeddingModel)));
  if (models.length > 1) {
    throw new AppError(
      "INDEX_MODEL_MISMATCH",
      `知识库内存在多个不同 embedding 模型的 active 索引（${models.map(describeModel).join("、")}），无法进行一致的向量检索。请重建索引，使知识库内所有文档使用同一 embedding 模型后再使用 Dense / Hybrid / HyDE 检索。`,
      { retryable: false, details: { models } },
    );
  }

  const projectDimensions = Array.from(
    new Set(active.map((entry) => entry.embeddingDimensions)),
  );
  if (projectDimensions.length > 1) {
    throw new AppError(
      "INDEX_MODEL_MISMATCH",
      `知识库内 active 索引的向量维度不一致（${projectDimensions.map(describeDimensions).join("、")}）。请重建索引后再使用 Dense / Hybrid / HyDE 检索。`,
      { retryable: false, details: { dimensions: projectDimensions } },
    );
  }

  for (const entry of active) {
    checkEmbeddingCompatibility(entry.embeddingModel, queryModel, {
      index: entry.embeddingDimensions,
      // 维度未知时视为一致，仅校验模型；拿到实际 query 向量后再单独校验维度。
      query: queryDimensions ?? entry.embeddingDimensions,
    });
  }
}
