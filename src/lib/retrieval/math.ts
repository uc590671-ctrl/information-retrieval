import { AppError } from "@/lib/domain/errors";

/**
 * 余弦相似度：cos(a,b) = (a·b) / (||a||₂ · ||b||₂)。
 * 维度不一致、空向量、非有限值或零范数直接抛错（绝不返回 NaN）。
 * 取值范围理论上为 [-1, 1]，保持原值作为"越大越相关"的排序分数。
 */
export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a || !b) {
    throw new AppError("EMBEDDING_FAILED", "向量为空，无法计算余弦相似度。", {
      retryable: false,
    });
  }
  if (a.length !== b.length) {
    throw new AppError(
      "EMBEDDING_FAILED",
      `向量维度不一致：a=${a.length}，b=${b.length}。`,
      { retryable: false },
    );
  }
  if (a.length === 0) {
    throw new AppError("EMBEDDING_FAILED", "向量为空，无法计算余弦相似度。", {
      retryable: false,
    });
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) {
      throw new AppError("EMBEDDING_FAILED", "向量包含非有限数值（NaN/Infinity）。", {
        retryable: false,
      });
    }
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) {
    throw new AppError("EMBEDDING_FAILED", "向量为零向量，无法计算余弦相似度。", {
      retryable: false,
    });
  }
  const score = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  // 浮点误差可能让结果略超出 [-1, 1]；夹紧到理论范围，避免 UI/阈值困惑。
  if (score > 1) return 1;
  if (score < -1) return -1;
  return score;
}

/**
 * 校验单个 embedding：维度一致、全部为有限数值、非空且非零向量。
 * 返回原始向量（不做归一化；归一化策略由 provider 契约统一决定）。
 * 失败抛 AppError("EMBEDDING_FAILED", ...)。
 */
export function validateEmbedding(
  vector: unknown,
  expectedDimensions?: number,
): number[] {
  if (!Array.isArray(vector)) {
    throw new AppError("EMBEDDING_FAILED", "embedding 返回值不是数值数组。", {
      retryable: false,
    });
  }
  if (vector.length === 0) {
    throw new AppError("EMBEDDING_FAILED", "embedding 返回了空向量。", {
      retryable: false,
    });
  }
  if (expectedDimensions !== undefined && vector.length !== expectedDimensions) {
    throw new AppError(
      "EMBEDDING_FAILED",
      `embedding 维度不一致：期望 ${expectedDimensions}，实际 ${vector.length}。`,
      { retryable: false },
    );
  }
  let normSq = 0;
  for (let i = 0; i < vector.length; i += 1) {
    const value = vector[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new AppError("EMBEDDING_FAILED", "embedding 包含非有限数值（NaN/Infinity）。", {
        retryable: false,
      });
    }
    normSq += value * value;
  }
  if (normSq === 0) {
    throw new AppError("EMBEDDING_FAILED", "embedding 是零向量。", { retryable: false });
  }
  return vector as number[];
}

/** 简单确定性伪随机（mulberry32），用于重试抖动与 mock 向量。 */
export function deterministicUnit(seed: number): number {
  let t = (seed + 0x6d2b79f5) | 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** 取一个字符串的 32 位 FNV-1a 哈希（mock embedding 用，非安全哈希）。 */
export function fnv1a32(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}
