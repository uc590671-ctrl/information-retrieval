/**
 * embedChunks：按配置分批调用 EmbeddingProvider，并校验每一批的返回。
 *
 * - 批大小 config.embedding.batchSize；并发上限 config.embedding.concurrency（简单 worker pool）；
 * - 校验返回数量、每个向量的有限性/非零/非空、批内维度一致、跨批维度一致；
 * - provider 已负责超时/有限重试；这里遇到“批过大”类错误（AppError.details.status=413/400
 *   或错误信息提示）时把批对半拆小重试，最低到 1 条；单条仍失败则抛；
 * - 结果严格按输入顺序返回，保留 chunkIndex 与原文；
 * - 失败日志含 batch 号与首个 chunkIndex，不记录任何正文。
 */
import type { AppConfig } from "@/lib/config";
import { AppError, isAppError } from "@/lib/domain/errors";
import type { ChunkDraft, EmbeddedChunk } from "@/lib/domain/types";
import { logEvent } from "@/lib/observability/logger";
import { validateEmbedding } from "@/lib/retrieval/math";
import type { EmbeddingProvider } from "./types";

const DEFAULT_BATCH_SIZE = 32;
const DEFAULT_CONCURRENCY = 1;

/** 批过大类错误的文本线索（中英文）。仅在 AppError("EMBEDDING_FAILED") 上判定。 */
const BATCH_TOO_LARGE_PATTERN = new RegExp(
  [
    "too\\s+(?:large|many)",
    "request\\s+entity\\s+too\\s+large",
    "payload\\s+too\\s+large",
    "batch\\s+(?:size|limit)",
    "array\\s+too\\s+long",
    "maximum\\s+context",
    "context[ _-]?length",
    "token\\s+limit",
    "exceeds?\\s+(?:the\\s+)?(?:max|maximum|limit)",
    "input\\s+(?:is\\s+)?too\\s+long",
    "过大",
    "太大",
    "过多",
    "超限",
    "超过.{0,8}(?:上限|限制|最大)",
    "批量.{0,6}超",
    "长度.{0,6}(?:超限|过长)",
  ].join("|"),
  "i",
);

interface DimensionState {
  dims: number | undefined;
}

interface BatchMeta extends Record<string, unknown> {
  batchIndex: number;
  batchNo: string;
  firstChunkIndex: number | undefined;
}

function providerLabel(provider: EmbeddingProvider): string {
  return provider.isMock() ? "mock" : "openai-compatible";
}

function safeModelId(provider: EmbeddingProvider): string {
  try {
    return provider.modelId();
  } catch {
    return "unknown";
  }
}

function statusFromError(error: AppError): number | undefined {
  const details = error.details;
  if (!details) return undefined;
  for (const key of ["status", "statusCode", "httpStatus"] as const) {
    const value = details[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * 判断一个 AppError 是否属于“批过大”类：可据此把批对半拆小。
 * 只在 EMBEDDING_FAILED 上生效，避免把限流/鉴权/超时误判为批过大。
 */
function isBatchTooLargeError(error: AppError): boolean {
  if (error.code !== "EMBEDDING_FAILED") return false;
  const status = statusFromError(error);
  if (status === 413) return true;
  const upstreamCode =
    typeof error.details?.upstreamCode === "string" ? error.details.upstreamCode : "";
  if (BATCH_TOO_LARGE_PATTERN.test(`${error.message} ${upstreamCode}`)) return true;
  if (status === 400) return true;
  return false;
}

function batchMetaOf(items: ChunkDraft[], batchLabel: string, batchIndex: number): BatchMeta {
  return {
    batchIndex,
    batchNo: batchLabel.replace(/^#/, ""),
    firstChunkIndex: items[0]?.chunkIndex,
  };
}

function batchPrefix(items: ChunkDraft[], batchLabel: string): string {
  return `Embedding 批 ${batchLabel}（首个 chunkIndex=${items[0]?.chunkIndex}）`;
}

/**
 * 给 provider 抛出的错误补充 batch/首个 chunkIndex 上下文：
 * - AppError 保留原 code、retryable、httpStatus，消息前加“Embedding 批 #n（首个 chunkIndex=...）：”；
 * - 非 AppError 统一包成 EMBEDDING_FAILED（不把原始 message 放进面向用户的 message）。
 */
function toBatchError(
  error: unknown,
  items: ChunkDraft[],
  batchLabel: string,
  batchIndex: number,
): AppError {
  const meta = batchMetaOf(items, batchLabel, batchIndex);
  const prefix = batchPrefix(items, batchLabel);
  if (isAppError(error)) {
    return new AppError(error.code, `${prefix}：${error.message}`, {
      retryable: error.retryable,
      httpStatus: error.httpStatus,
      details: { ...(error.details ?? {}), ...meta },
      cause: error,
    });
  }
  return new AppError(
    "EMBEDDING_FAILED",
    `${prefix}调用 embedding 服务失败，请稍后重试。`,
    {
      retryable: false,
      details: {
        ...meta,
        errorName: error instanceof Error ? error.name : typeof error,
      },
      cause: error,
    },
  );
}

/**
 * 校验单批返回并返回规范化后的向量数组。
 * 消息只包含批号、chunkIndex、数量与维度，绝不包含 chunk 正文。
 */
function validateBatchVectors(
  raw: unknown,
  items: ChunkDraft[],
  batchLabel: string,
  batchIndex: number,
  state: DimensionState,
): number[][] {
  const meta = batchMetaOf(items, batchLabel, batchIndex);
  const prefix = batchPrefix(items, batchLabel);
  const fail: (message: string, extra?: Record<string, unknown>) => never = (
    message,
    extra = {},
  ) => {
    throw new AppError("EMBEDDING_FAILED", `${prefix}${message}`, {
      retryable: false,
      details: { ...meta, ...extra },
    });
  };

  if (!Array.isArray(raw)) {
    fail("的返回结果不是向量数组。", { reason: "invalid_response" });
  }
  const vectors = raw as unknown[];
  if (vectors.length !== items.length) {
    fail(`返回了 ${vectors.length} 条向量，期望 ${items.length} 条。`, {
      reason: "count_mismatch",
      expectedCount: items.length,
      receivedCount: vectors.length,
    });
  }

  let batchDims: number | undefined;
  const validated: number[][] = [];
  for (let i = 0; i < vectors.length; i += 1) {
    const rawVector = vectors[i];
    if (!Array.isArray(rawVector)) {
      fail(`第 ${i + 1} 条向量不是数值数组。`, {
        reason: "invalid_vector",
        vectorIndex: i,
      });
    }
    const length = rawVector.length;
    if (batchDims === undefined) {
      batchDims = length;
    } else if (length !== batchDims) {
      fail(
        `内向量维度不一致：第 1 条为 ${batchDims} 维，第 ${i + 1} 条为 ${length} 维。`,
        {
          reason: "dimension_mismatch_within_batch",
          vectorIndex: i,
          expectedDimensions: batchDims,
          actualDimensions: length,
        },
      );
    }
    try {
      validated.push(validateEmbedding(rawVector, batchDims));
    } catch (error) {
      const detail = isAppError(error) ? error.message : "向量校验失败。";
      fail(`第 ${i + 1} 条向量校验失败：${detail}`, {
        reason: "invalid_vector",
        vectorIndex: i,
      });
    }
  }

  const dims = batchDims as number;
  if (state.dims !== undefined && dims !== state.dims) {
    fail(`向量维度 ${dims} 与已确认的期望维度 ${state.dims} 不一致。`, {
      reason: "dimension_mismatch",
      expectedDimensions: state.dims,
      actualDimensions: dims,
    });
  }
  if (state.dims === undefined) state.dims = dims;
  return validated;
}

function resolveExpectedDimensions(
  config: AppConfig,
  provider: EmbeddingProvider,
): number | undefined {
  const configured = config.embedding.dimensions;
  if (typeof configured === "number" && Number.isFinite(configured) && configured > 0) {
    return Math.floor(configured);
  }
  const fromProvider = provider.dimensions();
  if (typeof fromProvider === "number" && Number.isFinite(fromProvider) && fromProvider > 0) {
    return Math.floor(fromProvider);
  }
  return undefined;
}

function resolveBatchSize(config: AppConfig): number {
  const value = config.embedding.batchSize;
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return DEFAULT_BATCH_SIZE;
}

function resolveConcurrency(config: AppConfig): number {
  const value = config.embedding.concurrency;
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return DEFAULT_CONCURRENCY;
}

/**
 * 分批计算 chunks 的 embedding。
 * 返回与输入等长、顺序对应的 EmbeddedChunk[]；任何失败都抛出 AppError，不静默丢数据。
 */
export async function embedChunks(
  chunks: ChunkDraft[],
  provider: EmbeddingProvider,
  config: AppConfig,
): Promise<EmbeddedChunk[]> {
  if (!Array.isArray(chunks)) {
    throw new AppError("INVALID_REQUEST", "embedChunks 的 chunks 必须是数组。", {
      retryable: false,
    });
  }
  if (chunks.length === 0) return [];

  const startedAt = Date.now();
  const batchSize = resolveBatchSize(config);
  const concurrency = resolveConcurrency(config);
  const label = providerLabel(provider);
  const model = safeModelId(provider);
  const dimensionState: DimensionState = {
    dims: resolveExpectedDimensions(config, provider),
  };

  const topBatches: ChunkDraft[][] = [];
  for (let start = 0; start < chunks.length; start += batchSize) {
    topBatches.push(chunks.slice(start, start + batchSize));
  }

  const processBatch = async (
    items: ChunkDraft[],
    batchLabel: string,
    batchIndex: number,
  ): Promise<EmbeddedChunk[]> => {
    const meta = batchMetaOf(items, batchLabel, batchIndex);
    let raw: unknown;
    try {
      raw = await provider.embedDocuments(items.map((chunk) => chunk.text));
    } catch (error) {
      const batchError = toBatchError(error, items, batchLabel, batchIndex);
      if (items.length > 1 && isBatchTooLargeError(batchError)) {
        const mid = Math.ceil(items.length / 2);
        const left = items.slice(0, mid);
        const right = items.slice(mid);
        logEvent(
          "provider.embedding.batch_split",
          {
            provider: label,
            model,
            ...meta,
            batchSize: items.length,
            leftSize: left.length,
            rightSize: right.length,
            errorCode: batchError.code,
            status: statusFromError(batchError) ?? null,
            outcome: "split",
          },
          "warn",
        );
        const leftEmbedded = await processBatch(left, `${batchLabel}.1`, batchIndex);
        const rightEmbedded = await processBatch(right, `${batchLabel}.2`, batchIndex);
        return [...leftEmbedded, ...rightEmbedded];
      }
      logEvent(
        "provider.embedding.batch_failed",
        {
          provider: label,
          model,
          ...meta,
          batchSize: items.length,
          errorCode: batchError.code,
          retryable: batchError.retryable,
          status: statusFromError(batchError) ?? null,
          outcome: "failed",
        },
        "error",
      );
      throw batchError;
    }

    let vectors: number[][];
    try {
      vectors = validateBatchVectors(raw, items, batchLabel, batchIndex, dimensionState);
    } catch (error) {
      const batchError = isAppError(error)
        ? error
        : new AppError(
            "EMBEDDING_FAILED",
            `${batchPrefix(items, batchLabel)}向量校验失败。`,
            { retryable: false, details: meta },
          );
      logEvent(
        "provider.embedding.batch_failed",
        {
          provider: label,
          model,
          ...meta,
          batchSize: items.length,
          errorCode: batchError.code,
          retryable: batchError.retryable,
          status: statusFromError(batchError) ?? null,
          outcome: "failed",
        },
        "error",
      );
      throw batchError;
    }

    return items.map((chunk, i) => ({
      chunkIndex: chunk.chunkIndex,
      text: chunk.text,
      vector: vectors[i],
    }));
  };

  const results: Array<EmbeddedChunk[] | undefined> = new Array(topBatches.length);
  const failures: Array<{ batchIndex: number; error: AppError }> = [];
  let nextBatch = 0;

  const worker = async (): Promise<void> => {
    while (failures.length === 0) {
      const batchIndex = nextBatch;
      nextBatch += 1;
      if (batchIndex >= topBatches.length) return;
      const items = topBatches[batchIndex];
      try {
        results[batchIndex] = await processBatch(items, `#${batchIndex + 1}`, batchIndex);
      } catch (error) {
        const batchError = isAppError(error)
          ? error
          : new AppError(
              "EMBEDDING_FAILED",
              `${batchPrefix(items, `#${batchIndex + 1}`)}处理失败，请稍后重试。`,
              { retryable: false, details: batchMetaOf(items, `#${batchIndex + 1}`, batchIndex) },
            );
        failures.push({ batchIndex, error: batchError });
        return;
      }
    }
  };

  const workerCount = Math.min(concurrency, topBatches.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (failures.length > 0) {
    failures.sort((a, b) => a.batchIndex - b.batchIndex);
    const first = failures[0];
    logEvent(
      "provider.embedding.failed",
      {
        provider: label,
        model,
        batchCount: topBatches.length,
        batchIndex: first.batchIndex,
        batchNo: String(first.batchIndex + 1),
        chunkCount: chunks.length,
        errorCode: first.error.code,
        successBatchCount: results.filter((entry) => entry !== undefined).length,
        durationMs: Date.now() - startedAt,
        outcome: "failed",
      },
      "error",
    );
    throw first.error;
  }

  const embedded: EmbeddedChunk[] = [];
  for (const batchResult of results) {
    if (batchResult) embedded.push(...batchResult);
  }
  if (embedded.length !== chunks.length) {
    throw new AppError("INTERNAL_ERROR", "embedChunks 结果数量与输入不一致。", {
      details: { expected: chunks.length, actual: embedded.length },
    });
  }

  logEvent(
    "provider.embedding.completed",
    {
      provider: label,
      model,
      batchCount: topBatches.length,
      batchSize,
      concurrency,
      chunkCount: chunks.length,
      dimensions: dimensionState.dims ?? null,
      durationMs: Date.now() - startedAt,
      outcome: "success",
    },
    "info",
  );
  return embedded;
}
