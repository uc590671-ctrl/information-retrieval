import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "@/lib/domain/errors";
import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import { validateSearchOptions } from "@/lib/retrieval/options";
import { checkEmbeddingCompatibility, denseSearch } from "@/lib/retrieval/dense";
import { retrieve } from "@/lib/retrieval";
import {
  createTestKnowledgeBase,
  makeDeps,
  makeEmbeddingStub,
  makeLlmStub,
  seedDocument,
  setupRetrievalTestEnv,
  TEST_EMBEDDING_MODEL,
  withBrokenBm25,
  type RetrievalTestEnv,
} from "./retrievalFixtures";
import type { SearchExecOptions } from "@/lib/retrieval";
import type { RetrievalDeps } from "@/lib/runtime";

let env: RetrievalTestEnv;

beforeAll(() => {
  env = setupRetrievalTestEnv();
});

afterAll(() => {
  env.cleanup();
});

function expectAppError(fn: () => unknown, code: string): AppError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe(code);
    return error as AppError;
  }
  throw new Error(`expected AppError(${code}) but no error was thrown`);
}

async function expectRejectsAppError(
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
  throw new Error(`expected rejection AppError(${code}) but promise resolved`);
}

function denseOpts(
  deps: RetrievalDeps,
  overrides: Partial<SearchExecOptions> = {},
): SearchExecOptions {
  return {
    deps,
    topK: overrides.topK ?? 5,
    candidateK: overrides.candidateK ?? 20,
    ...(overrides.allowBm25Fallback !== undefined
      ? { allowBm25Fallback: overrides.allowBm25Fallback }
      : {}),
    ...(overrides.source !== undefined ? { source: overrides.source } : {}),
  };
}

// ===========================================================================
// validateSearchOptions
// ===========================================================================

describe("validateSearchOptions", () => {
  it("默认值：mode=hybrid、topK=config.defaultTopK、candidateK=max(config.candidateK, topK)、布尔开关 false", () => {
    const config = makeDeps().config;
    const normalized = validateSearchOptions({}, config);
    expect(normalized).toEqual({
      mode: "hybrid",
      topK: config.retrieval.defaultTopK,
      candidateK: config.retrieval.candidateK,
      rewriteEnabled: false,
      allowBm25Fallback: false,
    });
    expect("conversationId" in normalized).toBe(false);
    expect(config.retrieval.defaultTopK).toBe(5);
    expect(config.retrieval.candidateK).toBe(20);
  });

  it("显式合法值被保留并 trim conversationId", () => {
    const config = makeDeps().config;
    const normalized = validateSearchOptions(
      {
        mode: "dense",
        topK: 7,
        candidateK: 30,
        rewriteEnabled: true,
        conversationId: "  conv_123  ",
        allowBm25Fallback: true,
      },
      config,
    );
    expect(normalized).toEqual({
      mode: "dense",
      topK: 7,
      candidateK: 30,
      rewriteEnabled: true,
      conversationId: "conv_123",
      allowBm25Fallback: true,
    });
    // 空字符串 conversationId 视为未提供。
    expect("conversationId" in validateSearchOptions({ conversationId: "   " }, config)).toBe(
      false,
    );
  });

  it("未知 mode / 空 mode → INVALID_REQUEST；缺省 mode → hybrid", () => {
    const config = makeDeps().config;
    for (const mode of ["semantic", "BM25", "hybrid2", ""]) {
      const error = expectAppError(
        () => validateSearchOptions({ mode }, config),
        "INVALID_REQUEST",
      );
      expect(error.message).toContain("检索模式");
    }
    expect(validateSearchOptions({ mode: "bm25" }, config).mode).toBe("bm25");
    expect(validateSearchOptions({ mode: "dense" }, config).mode).toBe("dense");
    expect(validateSearchOptions({ mode: "hybrid" }, config).mode).toBe("hybrid");
    expect(validateSearchOptions({ mode: "hyde" }, config).mode).toBe("hyde");
    expect(validateSearchOptions({ mode: undefined }, config).mode).toBe("hybrid");
  });

  it("topK：NaN/非整数/0/负数/超上限/非数字 → INVALID_REQUEST；边界值合法", () => {
    const config = makeDeps().config;
    const invalid = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 21, "5"];
    for (const topK of invalid) {
      expect(() =>
        validateSearchOptions({ topK: topK as number }, config),
      ).toThrowError(AppError);
      try {
        validateSearchOptions({ topK: topK as number }, config);
      } catch (error) {
        expect((error as AppError).code).toBe("INVALID_REQUEST");
      }
    }
    expect(validateSearchOptions({ topK: 1 }, config).topK).toBe(1);
    expect(validateSearchOptions({ topK: 20 }, config).topK).toBe(20);
    const error = expectAppError(
      () => validateSearchOptions({ topK: 21 }, config),
      "INVALID_REQUEST",
    );
    expect(error.message).toContain("20");
  });

  it("candidateK：默认/显式至少为 max(config.candidateK, topK)，且不超过 limits 上限", () => {
    const config = makeDeps().config;
    // 显式小于 config.candidateK → 提升到 config 值（至少 max(config, topK)）。
    expect(validateSearchOptions({ candidateK: 5 }, config).candidateK).toBe(20);
    expect(validateSearchOptions({ candidateK: 30 }, config).candidateK).toBe(30);
    expect(validateSearchOptions({ candidateK: 100 }, config).candidateK).toBe(100);
    expect(validateSearchOptions({ topK: 20 }, config).candidateK).toBe(20);
    expect(
      validateSearchOptions({ topK: 20, candidateK: 20 }, config).candidateK,
    ).toBe(20);

    for (const candidateK of [0, -1, 2.5, Number.NaN, 101, "10"]) {
      expect(() =>
        validateSearchOptions({ candidateK: candidateK as number }, config),
      ).toThrowError(AppError);
    }
    const error = expectAppError(
      () => validateSearchOptions({ candidateK: 101 }, config),
      "INVALID_REQUEST",
    );
    expect(error.message).toContain("candidateK");
  });

  it("config.retrieval.candidateK 小于 topK 时，candidateK 提升到 topK", () => {
    const config = env.setEnv({ RETRIEVAL_CANDIDATE_K: "3" });
    try {
      expect(validateSearchOptions({ topK: 5 }, config).candidateK).toBe(5);
      expect(validateSearchOptions({ topK: 2 }, config).candidateK).toBe(3);
      expect(validateSearchOptions({ topK: 2, candidateK: 2 }, config).candidateK).toBe(3);
      expect(validateSearchOptions({ topK: 7, candidateK: 8 }, config).candidateK).toBe(8);
    } finally {
      env.setEnv({ RETRIEVAL_CANDIDATE_K: "20" });
    }
  });

  it("rewriteEnabled / allowBm25Fallback / conversationId 类型非法 → INVALID_REQUEST", () => {
    const config = makeDeps().config;
    expect(() =>
      validateSearchOptions({ rewriteEnabled: "yes" as unknown as boolean }, config),
    ).toThrowError(AppError);
    expect(() =>
      validateSearchOptions({ allowBm25Fallback: 1 as unknown as boolean }, config),
    ).toThrowError(AppError);
    expect(() =>
      validateSearchOptions({ conversationId: 123 as unknown as string }, config),
    ).toThrowError(AppError);
    expect(validateSearchOptions({ rewriteEnabled: false }, config).rewriteEnabled).toBe(false);
  });
});

// ===========================================================================
// checkEmbeddingCompatibility
// ===========================================================================

describe("checkEmbeddingCompatibility", () => {
  it("模型一致且维度一致 → 通过", () => {
    expect(() =>
      checkEmbeddingCompatibility("embed-v1", "embed-v1", { index: 384, query: 384 }),
    ).not.toThrow();
  });

  it("模型不同但维度相同 → 仍判不兼容（不能只因维度相同就认定兼容）", () => {
    const error = expectAppError(
      () =>
        checkEmbeddingCompatibility("embed-v1", "embed-v2", { index: 384, query: 384 }),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
    expect(error.message).toContain("embed-v1");
    expect(error.message).toContain("embed-v2");
    expect(error.retryable).toBe(false);
  });

  it("模型相同但维度不同 → INDEX_MODEL_MISMATCH，消息含重建索引", () => {
    const error = expectAppError(
      () =>
        checkEmbeddingCompatibility("embed-v1", "embed-v1", { index: 384, query: 768 }),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
    expect(error.message).toContain("384");
    expect(error.message).toContain("768");
  });

  it("空模型名或非法维度同样视为不兼容", () => {
    expect(() =>
      checkEmbeddingCompatibility("", "", { index: 3, query: 3 }),
    ).toThrowError(AppError);
    expect(() =>
      checkEmbeddingCompatibility("embed-v1", "embed-v1", {
        index: Number.NaN,
        query: 3,
      }),
    ).toThrowError(AppError);
  });
});

// ===========================================================================
// denseSearch
// ===========================================================================

describe("denseSearch", () => {
  let kb: string;
  let tieKb: string;

  beforeAll(() => {
    kb = createTestKnowledgeBase("dense-main");
    seedDocument(kb, {
      documentId: "dense_a",
      filename: "dense-a.md",
      chunks: [{ text: "dense alpha", vector: [1, 0, 0] }],
    });
    seedDocument(kb, {
      documentId: "dense_b",
      filename: "dense-b.md",
      chunks: [{ text: "dense beta", vector: [0.8, 0.6, 0] }],
    });
    seedDocument(kb, {
      documentId: "dense_c",
      filename: "dense-c.md",
      chunks: [{ text: "dense gamma", vector: [0, 1, 0] }],
    });
    seedDocument(kb, {
      documentId: "dense_d",
      filename: "dense-d.md",
      chunks: [{ text: "dense delta", vector: [-1, 0, 0] }],
    });

    tieKb = createTestKnowledgeBase("dense-tie");
    seedDocument(tieKb, {
      documentId: "d_a",
      chunks: [
        { text: "tie zero", vector: [1, 0, 0] },
        { text: "tie one", vector: [1, 0, 0] },
      ],
    });
    seedDocument(tieKb, {
      documentId: "d_b",
      chunks: [{ text: "tie two", vector: [1, 0, 0] }],
    });
  });

  it("按 cosine similarity 降序返回（越大越相关），不做 1-distance 转换；rank 1..n、source='dense'", async () => {
    const deps = makeDeps(undefined, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
    const hits = await denseSearch("dense query", kb, denseOpts(deps));

    expect(hits.map((hit) => hit.chunk.documentId)).toEqual([
      "dense_a",
      "dense_b",
      "dense_c",
      "dense_d",
    ]);
    expect(hits.map((hit) => hit.rank)).toEqual([1, 2, 3, 4]);
    expect(hits.every((hit) => hit.source === "dense")).toBe(true);
    expect(hits.map((hit) => hit.filename)).toEqual([
      "dense-a.md",
      "dense-b.md",
      "dense-c.md",
      "dense-d.md",
    ]);
    // 原始 cosine similarity 直接作为分数（含负值、0），未做任何距离转换。
    expect(hits[0].score).toBeCloseTo(1, 4);
    expect(hits[1].score).toBeCloseTo(0.8, 4);
    expect(hits[2].score).toBeCloseTo(0, 5);
    expect(hits[3].score).toBeCloseTo(-1, 5);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(hits[1].score).toBeGreaterThan(hits[2].score);
    expect(hits[2].score).toBeGreaterThan(hits[3].score);
    // 传给 embedQuery 的就是 query 文本。
    const recorded = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    await denseSearch("dense query", kb, denseOpts(makeDeps(undefined, { embedding: recorded })));
    expect(recorded.queries).toEqual(["dense query"]);
  });

  it("topK 截断并重排 rank；candidateK 是向量搜索的预取上限", async () => {
    const deps = makeDeps(undefined, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
    const top2 = await denseSearch("q", kb, denseOpts(deps, { topK: 2 }));
    expect(top2.map((h) => h.chunk.documentId)).toEqual(["dense_a", "dense_b"]);
    expect(top2.map((h) => h.rank)).toEqual([1, 2]);

    const deps2 = makeDeps(undefined, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
    const capped = await denseSearch("q", kb, denseOpts(deps2, { topK: 5, candidateK: 2 }));
    expect(capped.map((h) => h.chunk.documentId)).toEqual(["dense_a", "dense_b"]);
    expect(capped).toHaveLength(2);
  });

  it("同分 tie-break：documentId 升序 → chunkIndex 升序", async () => {
    const deps = makeDeps(undefined, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
    const hits = await denseSearch("q", tieKb, denseOpts(deps));
    expect(hits.map((h) => `${h.chunk.documentId}#${h.chunk.chunkIndex}`)).toEqual([
      "d_a#0",
      "d_a#1",
      "d_b#0",
    ]);
    expect(hits.every((h) => Math.abs(h.score - 1) < 1e-6)).toBe(true);

    const deps2 = makeDeps(undefined, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
    const top1 = await denseSearch("q", tieKb, denseOpts(deps2, { topK: 1 }));
    expect(top1.map((h) => h.chunk.id)).toEqual([hits[0].chunk.id]);
  });

  it("minDenseScore 阈值：只保留 score >= 阈值（默认关闭时保留负相似度）", async () => {
    const config = env.setEnv({ MIN_DENSE_SCORE: "0.5" });
    try {
      const deps = makeDeps(config, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
      const hits = await denseSearch("q", kb, denseOpts(deps));
      expect(hits.map((h) => h.chunk.documentId)).toEqual(["dense_a", "dense_b"]);
      expect(hits.map((h) => h.rank)).toEqual([1, 2]);

      // Float32 存储会带来极小误差（0.8 → 约 0.79999999），阈值取 0.79 仍应保留 dense_b。
      const config2 = env.setEnv({ MIN_DENSE_SCORE: "0.79" });
      const deps2 = makeDeps(config2, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
      const hits2 = await denseSearch("q", kb, denseOpts(deps2));
      expect(hits2.map((h) => h.chunk.documentId)).toEqual(["dense_a", "dense_b"]);

      const config3 = env.setEnv({ MIN_DENSE_SCORE: "0.81" });
      const deps3 = makeDeps(config3, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
      const hits3 = await denseSearch("q", kb, denseOpts(deps3));
      expect(hits3.map((h) => h.chunk.documentId)).toEqual(["dense_a"]);
    } finally {
      env.setEnv({ MIN_DENSE_SCORE: undefined });
    }
  });

  it("embedding provider 为空 → MODEL_NOT_CONFIGURED", async () => {
    const deps = makeDeps(undefined, { embedding: null });
    const error = await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(deps)),
      "MODEL_NOT_CONFIGURED",
    );
    expect(error.message).toContain("Embedding");
  });

  it("KB 无 active 文档（空库 / 仅 retired 版本）→ []，且不调用 embedQuery", async () => {
    const emptyKb = createTestKnowledgeBase("dense-empty");
    const embedding1 = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const hits1 = await denseSearch(
      "q",
      emptyKb,
      denseOpts(makeDeps(undefined, { embedding: embedding1 })),
    );
    expect(hits1).toEqual([]);
    expect(embedding1.queries).toEqual([]);

    const retiredKb = createTestKnowledgeBase("dense-retired");
    seedDocument(retiredKb, {
      documentId: "retired_doc",
      versionState: "retired",
      chunks: [{ text: "retired", vector: [1, 0, 0] }],
    });
    const embedding2 = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const hits2 = await denseSearch(
      "q",
      retiredKb,
      denseOpts(makeDeps(undefined, { embedding: embedding2 })),
    );
    expect(hits2).toEqual([]);
    expect(embedding2.queries).toEqual([]);
  });

  it("模型不兼容 → INDEX_MODEL_MISMATCH（消息含重建索引），且不调用 embedQuery", async () => {
    const embedding = makeEmbeddingStub({ model: "other-embed-v9", queryVector: [1, 0, 0] });
    const error = await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(makeDeps(undefined, { embedding }))),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
    expect(error.message).toContain("other-embed-v9");
    expect(error.message).toContain(TEST_EMBEDDING_MODEL);
    expect(embedding.queries).toEqual([]);
  });

  it("声明维度不一致 → INDEX_MODEL_MISMATCH（不调用 embedQuery）", async () => {
    const embedding = makeEmbeddingStub({
      declaredDimensions: 4,
      queryVector: [1, 0, 0, 0],
    });
    const error = await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(makeDeps(undefined, { embedding }))),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
    expect(error.message).toContain("4");
    expect(embedding.queries).toEqual([]);
  });

  it("provider 未声明维度时按实际向量长度校验：维度不一致 → INDEX_MODEL_MISMATCH", async () => {
    const embedding = makeEmbeddingStub({
      declaredDimensions: null,
      queryVector: [1, 0, 0, 0],
    });
    const error = await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(makeDeps(undefined, { embedding }))),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
    expect(embedding.queries).toEqual(["q"]);
  });

  it("provider 声明维度与实际返回向量长度不一致 → EMBEDDING_FAILED（不静默返回空结果）", async () => {
    const embedding = makeEmbeddingStub({
      declaredDimensions: 3,
      queryVector: [1, 0, 0, 0],
    });
    const error = await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(makeDeps(undefined, { embedding }))),
      "EMBEDDING_FAILED",
    );
    expect(error.message).toContain("维度");
    expect(embedding.queries).toEqual(["q"]);
  });

  it("KB 内 active 索引存在多个不同 embedding 模型 → INDEX_MODEL_MISMATCH", async () => {
    const multiKb = createTestKnowledgeBase("dense-multi-model");
    seedDocument(multiKb, {
      documentId: "multi_a",
      embeddingModel: "embed-A",
      chunks: [{ text: "a", vector: [1, 0, 0] }],
    });
    seedDocument(multiKb, {
      documentId: "multi_b",
      embeddingModel: "embed-B",
      chunks: [{ text: "b", vector: [1, 0, 0] }],
    });
    const embedding = makeEmbeddingStub({ model: "embed-A", queryVector: [1, 0, 0] });
    const error = await expectRejectsAppError(
      denseSearch("q", multiKb, denseOpts(makeDeps(undefined, { embedding }))),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
    expect(embedding.queries).toEqual([]);
  });

  it("KB 内 active 索引维度不一致 → INDEX_MODEL_MISMATCH", async () => {
    const mixedKb = createTestKnowledgeBase("dense-mixed-dims");
    seedDocument(mixedKb, {
      documentId: "mixed_a",
      embeddingDimensions: 3,
      chunks: [{ text: "a", vector: [1, 0, 0] }],
    });
    seedDocument(mixedKb, {
      documentId: "mixed_b",
      embeddingDimensions: 4,
      chunks: [{ text: "b", vector: [1, 0, 0, 0] }],
    });
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const error = await expectRejectsAppError(
      denseSearch("q", mixedKb, denseOpts(makeDeps(undefined, { embedding }))),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
  });

  it("source 标记：默认 'dense'，可传 'hyde_dense'；传 'bm25' → INVALID_REQUEST", async () => {
    const deps1 = makeDeps(undefined, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
    const hydeHits = await denseSearch("q", kb, denseOpts(deps1, { source: "hyde_dense" }));
    expect(hydeHits.length).toBeGreaterThan(0);
    expect(hydeHits.every((h) => h.source === "hyde_dense")).toBe(true);

    const deps2 = makeDeps(undefined, { embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }) });
    await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(deps2, { source: "bm25" })),
      "INVALID_REQUEST",
    );
  });

  it("空/纯空白 query → []，不检查 provider、不调用 embedQuery", async () => {
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const hits = await denseSearch(
      "   ",
      kb,
      denseOpts(makeDeps(undefined, { embedding })),
    );
    expect(hits).toEqual([]);
    expect(embedding.queries).toEqual([]);

    // 即使 embedding 未配置，空 query 也统一返回 []（不抛 MODEL_NOT_CONFIGURED）。
    await expect(
      denseSearch("", kb, denseOpts(makeDeps(undefined, { embedding: null }))),
    ).resolves.toEqual([]);
  });

  it("embedQuery 的 AppError 原样抛出（不吞成 SEARCH_FAILED）", async () => {
    const embedding = makeEmbeddingStub({
      queryError: new AppError("MODEL_TIMEOUT", "embedding 超时"),
    });
    const error = await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(makeDeps(undefined, { embedding }))),
      "MODEL_TIMEOUT",
    );
    expect(error.message).toContain("超时");
  });

  it("embedQuery 抛出非 AppError 时包装为 EMBEDDING_FAILED；返回非法向量 → EMBEDDING_FAILED", async () => {
    const throwing = makeEmbeddingStub({ queryError: new Error("network down") });
    await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(makeDeps(undefined, { embedding: throwing }))),
      "EMBEDDING_FAILED",
    );

    const zeroVector = makeEmbeddingStub({ queryVector: [0, 0, 0] });
    await expectRejectsAppError(
      denseSearch("q", kb, denseOpts(makeDeps(undefined, { embedding: zeroVector }))),
      "EMBEDDING_FAILED",
    );
  });
});

// ===========================================================================
// retrieve（模式分派 + dense 的显式 BM25 回退）
// ===========================================================================

describe("retrieve 模式分派", () => {
  let kb: string;

  beforeAll(() => {
    kb = createTestKnowledgeBase("retrieve-main");
    seedDocument(kb, {
      documentId: "r_a",
      filename: "r-a.md",
      chunks: [{ text: "alpha beta", vector: [1, 0, 0] }],
    });
    seedDocument(kb, {
      documentId: "r_b",
      filename: "r-b.md",
      chunks: [{ text: "beta gamma", vector: [0.8, 0.6, 0] }],
    });
    seedDocument(kb, {
      documentId: "r_c",
      filename: "r-c.md",
      chunks: [{ text: "gamma delta", vector: [0, 1, 0] }],
    });
  });

  it("bm25 模式：包装为 RetrievalResult{mode:'bm25', queryUsed, hits(source=bm25), degraded:false}", async () => {
    const deps = makeDeps(undefined, {
      embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }),
    });
    const result = await retrieve("alpha beta", kb, {
      mode: "bm25",
      topK: 2,
      candidateK: 10,
      deps,
    });
    expect(result.mode).toBe("bm25");
    expect(result.queryUsed).toBe("alpha beta");
    expect(result.degraded).toBe(false);
    expect(result.degradationReason).toBeUndefined();
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.length).toBeLessThanOrEqual(2);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
    expect(result.hits.map((h) => h.rank)).toEqual(result.hits.map((_, i) => i + 1));
    expect(result.hits[0].chunk.documentId).toBe("r_a");
  });

  it("dense 模式：成功时 source='dense'、degraded:false", async () => {
    const deps = makeDeps(undefined, {
      embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }),
    });
    const result = await retrieve("alpha beta", kb, {
      mode: "dense",
      topK: 3,
      candidateK: 10,
      deps,
    });
    expect(result.mode).toBe("dense");
    expect(result.queryUsed).toBe("alpha beta");
    expect(result.degraded).toBe(false);
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["r_a", "r_b", "r_c"]);
    expect(result.hits.every((h) => h.source === "dense")).toBe(true);
  });

  it("dense 模型不兼容且未允许回退 → INDEX_MODEL_MISMATCH（不回退 BM25）", async () => {
    const deps = makeDeps(undefined, {
      embedding: makeEmbeddingStub({ model: "wrong-model", queryVector: [1, 0, 0] }),
    });
    const error = await expectRejectsAppError(
      retrieve("alpha beta", kb, {
        mode: "dense",
        topK: 3,
        candidateK: 10,
        deps,
        allowBm25Fallback: false,
      }),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
  });

  it("dense 模型不兼容 + allowBm25Fallback → mode:'dense' 但 hits 为 bm25 source，degraded=true", async () => {
    const deps = makeDeps(undefined, {
      embedding: makeEmbeddingStub({ model: "wrong-model", queryVector: [1, 0, 0] }),
    });
    const result = await retrieve("alpha beta", kb, {
      mode: "dense",
      topK: 2,
      candidateK: 10,
      deps,
      allowBm25Fallback: true,
    });
    expect(result.mode).toBe("dense");
    expect(result.queryUsed).toBe("alpha beta");
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(
      DEGRADATION_REASONS.INDEX_MODEL_MISMATCH_BM25_FALLBACK,
    );
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.length).toBeLessThanOrEqual(2);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
    expect(result.hits.map((h) => h.rank)).toEqual(result.hits.map((_, i) => i + 1));
    expect(result.hits[0].chunk.documentId).toBe("r_a");
  });

  it("dense 不兼容 + allowBm25Fallback + BM25 也失败 → 仍抛 INDEX_MODEL_MISMATCH", async () => {
    const deps = makeDeps(undefined, {
      embedding: makeEmbeddingStub({ model: "wrong-model", queryVector: [1, 0, 0] }),
    });
    await withBrokenBm25(async () => {
      await expectRejectsAppError(
        retrieve("alpha beta", kb, {
          mode: "dense",
          topK: 3,
          candidateK: 10,
          deps,
          allowBm25Fallback: true,
        }),
        "INDEX_MODEL_MISMATCH",
      );
    });
  });

  it("dense 的普通失败（非模型不兼容）即使 allowBm25Fallback=true 也不回退", async () => {
    const deps = makeDeps(undefined, {
      embedding: makeEmbeddingStub({
        queryError: new AppError("MODEL_TIMEOUT", "embedding 超时"),
      }),
    });
    await expectRejectsAppError(
      retrieve("alpha beta", kb, {
        mode: "dense",
        topK: 3,
        candidateK: 10,
        deps,
        allowBm25Fallback: true,
      }),
      "MODEL_TIMEOUT",
    );
  });

  it("hybrid 模式：返回 hybrid 融合结果，mode='hybrid'、degraded:false", async () => {
    const deps = makeDeps(undefined, {
      embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }),
    });
    const result = await retrieve("alpha beta", kb, {
      mode: "hybrid",
      topK: 2,
      candidateK: 10,
      deps,
    });
    expect(result.mode).toBe("hybrid");
    expect(result.queryUsed).toBe("alpha beta");
    expect(result.degraded).toBe(false);
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((h) => h.source === "hybrid")).toBe(true);
    expect(result.hits[0].chunk.documentId).toBe("r_a");
    expect(result.hits[0].sourceRanks).toMatchObject({ bm25: 1, dense: 1 });
  });

  it("hyde 模式：mode='hyde'，queryUsed 为真实 query，假设文档不进入 hits", async () => {
    const hypothetical = "这是一段用于向量召回的假设性说明：alpha beta gamma delta。";
    const llm = makeLlmStub(() => hypothetical);
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await retrieve("alpha beta", kb, {
      mode: "hyde",
      topK: 3,
      candidateK: 10,
      deps,
    });
    expect(result.mode).toBe("hyde");
    expect(result.queryUsed).toBe("alpha beta");
    expect(result.degraded).toBe(false);
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((h) => h.source === "hybrid")).toBe(true);
    expect(result.hits.every((h) => h.chunk.text !== hypothetical)).toBe(true);
    expect(result.hits[0].sourceRanks).toHaveProperty("bm25");
    expect(result.hits[0].sourceRanks).toHaveProperty("hyde_dense");
    expect(embedding.queries).toEqual([hypothetical]);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].options?.task).toBe("hyde");
  });

  it("未知 mode → AppError(INVALID_REQUEST)", async () => {
    const deps = makeDeps();
    await expectRejectsAppError(
      retrieve("q", kb, {
        mode: "semantic" as unknown as "bm25",
        topK: 5,
        candidateK: 20,
        deps,
      }),
      "INVALID_REQUEST",
    );
  });

  it("空/纯空白 query：所有模式统一空结果且不触发 provider 检查", async () => {
    const depsNoProviders = makeDeps(undefined, { embedding: null, llm: null });
    for (const mode of ["bm25", "dense", "hybrid", "hyde"] as const) {
      const result = await retrieve("   ", kb, {
        mode,
        topK: 5,
        candidateK: 20,
        deps: depsNoProviders,
      });
      expect(result).toEqual({
        mode,
        queryUsed: "   ",
        hits: [],
        degraded: false,
      });
    }
  });

  it("bm25 模式失败照抛（不回退 dense）", async () => {
    const deps = makeDeps(undefined, {
      embedding: makeEmbeddingStub({ queryVector: [1, 0, 0] }),
    });
    await withBrokenBm25(async () => {
      const error = await expectRejectsAppError(
        retrieve("alpha beta", kb, {
          mode: "bm25",
          topK: 3,
          candidateK: 10,
          deps,
        }),
        "SEARCH_FAILED",
      );
      expect(error.message).toContain("BM25");
    });
  });

  it("hybrid 在 embedding 未配置时降级为 BM25-only（HYBRID_DENSE_FAILED）", async () => {
    const deps = makeDeps(undefined, { embedding: null });
    const result = await retrieve("alpha beta", kb, {
      mode: "hybrid",
      topK: 2,
      candidateK: 10,
      deps,
    });
    expect(result.mode).toBe("hybrid");
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYBRID_DENSE_FAILED);
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
  });
});
