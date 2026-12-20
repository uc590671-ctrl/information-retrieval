/**
 * 降级原因码（稳定字符串，写入 RetrievalResult.degradationReason 与 API 响应）。
 */
export const DEGRADATION_REASONS = {
  /** Query rewrite 失败/超时/校验不通过 -> 回退原问题。 */
  REWRITE_FALLBACK_ORIGINAL: "QUERY_REWRITE_FALLBACK_ORIGINAL",
  /** Query rewrite 需要 LLM 但未配置 -> 回退原问题。 */
  REWRITE_MODEL_NOT_CONFIGURED: "QUERY_REWRITE_MODEL_NOT_CONFIGURED",
  /** HyDE 生成失败 -> 回退到 hybridSearch。 */
  HYDE_FALLBACK_TO_HYBRID: "HYDE_FALLBACK_TO_HYBRID",
  /** Hybrid 中 dense 路失败（非模型不兼容），只用 BM25 结果。 */
  HYBRID_DENSE_FAILED: "HYBRID_DENSE_FAILED_BM25_ONLY",
  /** Hybrid 中 BM25 路失败，只用 dense 结果。 */
  HYBRID_BM25_FAILED: "HYBRID_BM25_FAILED_DENSE_ONLY",
  /** HyDE 的 dense 路失败（非模型不兼容），只用 BM25 结果。 */
  HYDE_DENSE_FAILED: "HYDE_DENSE_FAILED_BM25_ONLY",
  /** HyDE 的 BM25 路失败，只用 HyDE dense 结果。 */
  HYDE_BM25_FAILED: "HYDE_BM25_FAILED_HYDE_DENSE_ONLY",
  /** embedding 模型不匹配时，按显式请求参数回退 BM25-only。 */
  INDEX_MODEL_MISMATCH_BM25_FALLBACK: "INDEX_MODEL_MISMATCH_BM25_FALLBACK",
} as const;

export type DegradationReason =
  (typeof DEGRADATION_REASONS)[keyof typeof DEGRADATION_REASONS];

/**
 * 合并多个降级原因（去重、保持顺序），用 '+' 连接。
 * 例如 rewrite 回退 + hybrid dense 失败 -> `QUERY_REWRITE_FALLBACK_ORIGINAL+HYBRID_DENSE_FAILED_BM25_ONLY`。
 */
export function combineDegradationReasons(
  ...reasons: Array<string | undefined | null>
): string | undefined {
  const parts: string[] = [];
  for (const reason of reasons) {
    if (!reason) continue;
    for (const piece of reason.split("+")) {
      const trimmed = piece.trim();
      if (trimmed && !parts.includes(trimmed)) parts.push(trimmed);
    }
  }
  return parts.length > 0 ? parts.join("+") : undefined;
}

export function degradationReasonLabel(reason: string | undefined | null): string | undefined {
  if (!reason) return undefined;
  return reason
    .split("+")
    .map((part) => DEGRADATION_LABELS[part.trim()] ?? part.trim())
    .join("；");
}

/** 用于 UI 将原因码转成可读中文说明。 */
export const DEGRADATION_LABELS: Record<string, string> = {
  QUERY_REWRITE_FALLBACK_ORIGINAL: "Query rewrite 失败，已回退到原始问题。",
  QUERY_REWRITE_MODEL_NOT_CONFIGURED: "未配置 LLM，未执行 Query rewrite，使用原始问题。",
  HYDE_FALLBACK_TO_HYBRID: "HyDE 假设文档生成失败，已回退为 Hybrid 检索。",
  HYBRID_DENSE_FAILED_BM25_ONLY: "Dense 检索失败，Hybrid 已降级为仅 BM25 结果。",
  HYBRID_BM25_FAILED_DENSE_ONLY: "BM25 检索失败，Hybrid 已降级为仅 Dense 结果。",
  HYDE_DENSE_FAILED_BM25_ONLY: "HyDE 的 Dense 召回失败，已只返回 BM25 结果。",
  HYDE_BM25_FAILED_HYDE_DENSE_ONLY: "HyDE 的 BM25 召回失败，已只返回假设文档的 Dense 结果。",
  INDEX_MODEL_MISMATCH_BM25_FALLBACK:
    "索引 embedding 模型与当前配置不一致，已按请求回退为仅 BM25 结果。",
};
