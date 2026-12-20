import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "@/lib/domain/errors";
import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import { hybridSearch } from "@/lib/retrieval/hybrid";
import { bm25Search } from "@/lib/retrieval/bm25";
import {
  createTestKnowledgeBase,
  makeDeps,
  makeEmbeddingStub,
  seedDocument,
  setupRetrievalTestEnv,
  withBrokenBm25,
  type RetrievalTestEnv,
} from "./retrievalFixtures";
import type { SearchExecOptions } from "@/lib/retrieval";
import type { RetrievalDeps } from "@/lib/runtime";

let env: RetrievalTestEnv;
let kb: string;

/**
 * 四个 chunk 文本完全相同（"needle"），BM25 同分 → 按 documentId 排：
 *   bm25  rank: h_a(1), h_b(2), h_c(3), h_d(4)
 * dense 用向量控制相似度：
 *   h_c 1.0 > h_d 0.9 > h_a 0.7 > h_b 0.6
 * 因此 RRF（k=60, weight=1）：
 *   h_a = 1/61 + 1/63 （bm25 1 + dense 3）
 *   h_c = 1/63 + 1/61 （bm25 3 + dense 1）  → 与 h_a 同分，tie-break docId：h_a 在前
 *   h_b = 1/62 + 1/64 （bm25 2 + dense 4）
 *   h_d = 1/64 + 1/62 （bm25 4 + dense 2）  → 与 h_b 同分，tie-break docId：h_b 在前
 * 最终：h_a > h_c > h_b > h_d。
 */
beforeAll(() => {
  env = setupRetrievalTestEnv();
  kb = createTestKnowledgeBase("hybrid-main");
  seedDocument(kb, {
    documentId: "h_a",
    filename: "h-a.md",
    chunks: [{ text: "needle", vector: [0.7, Math.sqrt(1 - 0.49), 0] }],
  });
  seedDocument(kb, {
    documentId: "h_b",
    filename: "h-b.md",
    chunks: [{ text: "needle", vector: [0.6, 0.8, 0] }],
  });
  seedDocument(kb, {
    documentId: "h_c",
    filename: "h-c.md",
    chunks: [{ text: "needle", vector: [1, 0, 0] }],
  });
  seedDocument(kb, {
    documentId: "h_d",
    filename: "h-d.md",
    chunks: [{ text: "needle", vector: [0.9, Math.sqrt(1 - 0.81), 0] }],
  });
});

afterAll(() => {
  env.cleanup();
});

function hybridOpts(
  deps: RetrievalDeps,
  overrides: Partial<SearchExecOptions> = {},
): SearchExecOptions {
  return {
    deps,
    topK: overrides.topK ?? 4,
    candidateK: overrides.candidateK ?? 4,
    ...(overrides.allowBm25Fallback !== undefined
      ? { allowBm25Fallback: overrides.allowBm25Fallback }
      : {}),
  };
}

function depsWith(embedding: RetrievalDeps["embedding"]): RetrievalDeps {
  return makeDeps(undefined, { embedding });
}

async function rejectsWithCode(
  promise: Promise<unknown>,
  code: string,
): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    return error as AppError;
  }
  throw new Error(`expected rejection AppError(${code}), but promise resolved`);
}

describe("hybridSearch：RRF 融合、候选预取与来源归因", () => {
  it("两路成功：每 chunk 一条 source='hybrid'，融合分数/来源 rank/原始分数正确，顺序 h_a > h_c > h_b > h_d", async () => {
    const deps = depsWith(makeEmbeddingStub({ queryVector: [1, 0, 0] }));
    const result = await hybridSearch("needle", kb, hybridOpts(deps));

    expect(result.mode).toBe("hybrid");
    expect(result.queryUsed).toBe("needle");
    expect(result.degraded).toBe(false);
    expect(result.degradationReason).toBeUndefined();
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual([
      "h_a",
      "h_c",
      "h_b",
      "h_d",
    ]);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2, 3, 4]);
    expect(result.hits.every((h) => h.source === "hybrid")).toBe(true);

    // 手算 RRF 分数。
    const scoreA = 1 / 61 + 1 / 63;
    const scoreB = 1 / 62 + 1 / 64;
    expect(result.hits[0].score).toBeCloseTo(scoreA, 12);
    expect(result.hits[1].score).toBeCloseTo(scoreA, 12);
    expect(result.hits[2].score).toBeCloseTo(scoreB, 12);
    expect(result.hits[3].score).toBeCloseTo(scoreB, 12);

    // 来源归因：两路 rank 都保留。
    expect(result.hits[0].sourceRanks).toEqual({ bm25: 1, dense: 3 });
    expect(result.hits[1].sourceRanks).toEqual({ bm25: 3, dense: 1 });
    expect(result.hits[2].sourceRanks).toEqual({ bm25: 2, dense: 4 });
    expect(result.hits[3].sourceRanks).toEqual({ bm25: 4, dense: 2 });

    // sourceScores 为各路原始分数：dense 是 cosine similarity，bm25 是 Okapi 分。
    // BM25：N=4, avgdl=1, df=4 → IDF=ln(1+0.5/4.5)，docLen=avgdl 时 factor=1。
    const expectedBm25 = Math.log(1 + 0.5 / 4.5);
    expect(expectedBm25).toBeCloseTo(0.10536051565782628, 12);
    expect(result.hits[0].sourceScores?.bm25).toBeCloseTo(expectedBm25, 10);
    expect(result.hits[0].sourceScores?.dense).toBeCloseTo(0.7, 4);
    expect(result.hits[1].sourceScores?.dense).toBeCloseTo(1, 5);
    expect(result.hits[2].sourceScores?.dense).toBeCloseTo(0.6, 4);
    expect(result.hits[3].sourceScores?.dense).toBeCloseTo(0.9, 4);
    // 与单路检索的原始分数一致（同一 query/同一候选）。
    const bm25Alone = await bm25Search("needle", kb, {
      deps,
      topK: 4,
      candidateK: 4,
    });
    expect(result.hits[0].sourceScores?.bm25).toBeCloseTo(
      bm25Alone.find((h) => h.chunk.documentId === "h_a")!.score,
      12,
    );
  });

  it("单路预取 candidateK 足够大：topK=2、candidateK=4 时 h_a/h_c 能凭跨路中等排名进入 top2", async () => {
    const deps = depsWith(makeEmbeddingStub({ queryVector: [1, 0, 0] }));
    const result = await hybridSearch("needle", kb, hybridOpts(deps, { topK: 2, candidateK: 4 }));

    // 若错误地只预取 topK=2：bm25=[h_a,h_b]、dense=[h_c,h_d]，四者 RRF 全为 1/61，结果会不同。
    expect(result.hits).toHaveLength(2);
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["h_a", "h_c"]);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2]);
    expect(result.hits[0].sourceRanks).toEqual({ bm25: 1, dense: 3 });
    expect(result.hits[1].sourceRanks).toEqual({ bm25: 3, dense: 1 });
    expect(result.hits[0].score).toBeCloseTo(1 / 61 + 1 / 63, 12);
    expect(result.degraded).toBe(false);
  });

  it("空/纯空白 query → 空结果，不触发 provider/DB 检查", async () => {
    const deps = makeDeps(undefined, { embedding: null, llm: null });
    for (const query of ["", "   \t"]) {
      const result = await hybridSearch(query, kb, hybridOpts(deps));
      expect(result).toEqual({
        mode: "hybrid",
        queryUsed: query,
        hits: [],
        degraded: false,
      });
    }
  });
});

describe("hybridSearch：单路失败与降级", () => {
  it("dense 普通失败（embedding 抛 AppError）+ bm25 成功 → BM25-only，HYBRID_DENSE_FAILED，保持 source='bm25'", async () => {
    const deps = depsWith(
      makeEmbeddingStub({ queryError: new AppError("EMBEDDING_FAILED", "embedding 失败") }),
    );
    const result = await hybridSearch(
      "needle",
      kb,
      hybridOpts(deps, { topK: 2, candidateK: 4, allowBm25Fallback: true }),
    );

    expect(result.mode).toBe("hybrid");
    expect(result.queryUsed).toBe("needle");
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYBRID_DENSE_FAILED);
    // 单路 BM25 按分排序：h_a, h_b, h_c, h_d（同分 tie-break），截 topK=2 并重排 rank。
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["h_a", "h_b"]);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2]);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
    expect(result.hits.every((h) => h.source !== "hybrid")).toBe(true);
    // 降级结果不应带 sourceRanks/sourceScores（非融合）。
    expect(result.hits.every((h) => h.sourceRanks === undefined)).toBe(true);
  });

  it("dense 抛非 AppError 也被视为 dense 失败（包装为 EMBEDDING_FAILED）→ BM25-only", async () => {
    const deps = depsWith(makeEmbeddingStub({ queryError: new Error("socket hang up") }));
    const result = await hybridSearch(
      "needle",
      kb,
      hybridOpts(deps, { topK: 3, candidateK: 4 }),
    );
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYBRID_DENSE_FAILED);
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["h_a", "h_b", "h_c"]);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
  });

  it("embedding 未配置（MODEL_NOT_CONFIGURED）视为 dense 失败 → BM25-only（HYBRID_DENSE_FAILED）", async () => {
    const result = await hybridSearch("needle", kb, hybridOpts(makeDeps(undefined, { embedding: null })));
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYBRID_DENSE_FAILED);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["h_a", "h_b", "h_c", "h_d"]);
  });

  it("dense 模型不兼容 + allowBm25Fallback=false → 抛 INDEX_MODEL_MISMATCH（即使 BM25 成功）", async () => {
    const deps = depsWith(
      makeEmbeddingStub({ model: "other-embed", queryVector: [1, 0, 0] }),
    );
    const error = await rejectsWithCode(
      hybridSearch("needle", kb, hybridOpts(deps, { topK: 2, candidateK: 4 })),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
  });

  it("dense 模型不兼容 + allowBm25Fallback=true → BM25-only，reason=INDEX_MODEL_MISMATCH_BM25_FALLBACK", async () => {
    const deps = depsWith(
      makeEmbeddingStub({ model: "other-embed", queryVector: [1, 0, 0] }),
    );
    const result = await hybridSearch(
      "needle",
      kb,
      hybridOpts(deps, { topK: 3, candidateK: 4, allowBm25Fallback: true }),
    );
    expect(result.mode).toBe("hybrid");
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(
      DEGRADATION_REASONS.INDEX_MODEL_MISMATCH_BM25_FALLBACK,
    );
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["h_a", "h_b", "h_c"]);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2, 3]);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
  });

  it("bm25 失败 + dense 成功 → Dense-only，HYBRID_BM25_FAILED，保持 source='dense' 并重排 rank", async () => {
    const deps = depsWith(makeEmbeddingStub({ queryVector: [1, 0, 0] }));
    await withBrokenBm25(async () => {
      const result = await hybridSearch("needle", kb, hybridOpts(deps, { topK: 3, candidateK: 4 }));
      expect(result.mode).toBe("hybrid");
      expect(result.queryUsed).toBe("needle");
      expect(result.degraded).toBe(true);
      expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYBRID_BM25_FAILED);
      // dense 原始排序：h_c, h_d, h_a, h_b → 截 topK=3 并重排 rank。
      expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["h_c", "h_d", "h_a"]);
      expect(result.hits.map((h) => h.rank)).toEqual([1, 2, 3]);
      expect(result.hits.every((h) => h.source === "dense")).toBe(true);
      expect(result.hits.every((h) => h.source !== "hybrid")).toBe(true);
      expect(result.hits[0].sourceRanks).toBeUndefined();
      // 分数仍是 dense 原始 similarity（未与 BM25 相加）。
      expect(result.hits[0].score).toBeCloseTo(1, 5);
      expect(result.hits[1].score).toBeCloseTo(0.9, 4);
    });
  });

  it("两路都失败 → AppError(SEARCH_FAILED)，带 cause，不吞错误", async () => {
    const deps = depsWith(
      makeEmbeddingStub({ queryError: new AppError("EMBEDDING_FAILED", "embedding 失败") }),
    );
    await withBrokenBm25(async () => {
      const error = await rejectsWithCode(
        hybridSearch("needle", kb, hybridOpts(deps, { topK: 2, candidateK: 4 })),
        "SEARCH_FAILED",
      );
      expect(error.message).toContain("混合检索失败");
      expect((error as { cause?: unknown }).cause).toBeInstanceOf(AppError);
      expect(error.retryable).toBe(false);
    });
  });

  it("两路都失败且 dense 为 INDEX_MODEL_MISMATCH → 优先抛 INDEX_MODEL_MISMATCH", async () => {
    const deps = depsWith(
      makeEmbeddingStub({ model: "other-embed", queryVector: [1, 0, 0] }),
    );
    await withBrokenBm25(async () => {
      await rejectsWithCode(
        hybridSearch("needle", kb, hybridOpts(deps, { topK: 2, candidateK: 4 })),
        "INDEX_MODEL_MISMATCH",
      );
      await rejectsWithCode(
        hybridSearch(
          "needle",
          kb,
          hybridOpts(deps, { topK: 2, candidateK: 4, allowBm25Fallback: true }),
        ),
        "INDEX_MODEL_MISMATCH",
      );
    });
  });
});
