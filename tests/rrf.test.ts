import { describe, expect, it } from "vitest";
import { AppError } from "@/lib/domain/errors";
import type { SearchHit, SearchSource } from "@/lib/domain/types";
import { reciprocalRankFusion } from "@/lib/retrieval/rrf";

interface HitSpec {
  doc: string;
  idx?: number;
  rank?: number;
  score?: number;
  source?: SearchHit["source"];
  id?: string;
}

function h(spec: HitSpec): SearchHit {
  const chunkIndex = spec.idx ?? 0;
  return {
    chunk: {
      id: spec.id ?? `chk_${spec.doc}_${chunkIndex}`,
      documentId: spec.doc,
      knowledgeBaseId: "kb_test",
      indexVersionId: "iv_test",
      chunkIndex,
      text: `${spec.doc} text ${chunkIndex}`,
      tokenCount: 2,
      metadata: {},
      createdAt: "2026-01-01T00:00:00.000Z",
    },
    filename: `${spec.doc}.md`,
    score: spec.score ?? 1,
    rank: spec.rank ?? 1,
    source: spec.source ?? "bm25",
  };
}

/** 独立手算 RRF：Σ weight / (k + rank)。 */
function rrf(k: number, pairs: Array<[weight: number, rank: number]>): number {
  return pairs.reduce((sum, [weight, rank]) => sum + weight / (k + rank), 0);
}

function isInvalidRequest(error: unknown): boolean {
  return error instanceof AppError && error.code === "INVALID_REQUEST";
}

describe("reciprocalRankFusion 手算与归因", () => {
  // bm25:  A(1, score 9), B(2, score 5), C(3, score 1)
  // dense: D(1, score .9), B(2, score .8), A(3, score .1)
  const bm25Hits = () => [
    h({ doc: "a", rank: 1, score: 9, source: "bm25" }),
    h({ doc: "b", rank: 2, score: 5, source: "bm25" }),
    h({ doc: "c", rank: 3, score: 1, source: "bm25" }),
  ];
  const denseHits = () => [
    h({ doc: "d", rank: 1, score: 0.9, source: "dense" }),
    h({ doc: "b", rank: 2, score: 0.8, source: "dense" }),
    h({ doc: "a", rank: 3, score: 0.1, source: "dense" }),
  ];

  it("按 Σ 1/(k+rank) 融合并手算校验（k=60，权重 1/1）", () => {
    const fused = reciprocalRankFusion(
      [
        { source: "bm25", hits: bm25Hits() },
        { source: "dense", hits: denseHits() },
      ],
      { rrfK: 60, weights: { bm25: 1, dense: 1 } },
    );

    // A = 1/61 + 1/63, B = 2/62, D = 1/61, C = 1/63
    const expectedA = 1 / 61 + 1 / 63;
    const expectedB = 1 / 62 + 1 / 62;
    const expectedD = 1 / 61;
    const expectedC = 1 / 63;
    expect(expectedA).toBeCloseTo(0.032266458495966696, 12);
    expect(expectedA).toBeGreaterThan(expectedB); // 0.032266 > 0.032258，极接近
    expect(expectedB).toBeGreaterThan(expectedD);
    expect(expectedD).toBeGreaterThan(expectedC);

    expect(fused.map((x) => x.chunk.documentId)).toEqual(["a", "b", "d", "c"]);
    expect(fused.map((x) => x.rank)).toEqual([1, 2, 3, 4]);
    expect(fused.every((x) => x.source === "hybrid")).toBe(true);
    expect(fused[0].score).toBeCloseTo(expectedA, 12);
    expect(fused[1].score).toBeCloseTo(expectedB, 12);
    expect(fused[2].score).toBeCloseTo(expectedD, 12);
    expect(fused[3].score).toBeCloseTo(expectedC, 12);

    // 来源归因：每个 chunk 一条，sourceRanks/sourceScores 记录原始 rank/score。
    expect(fused[0].sourceRanks).toEqual({ bm25: 1, dense: 3 });
    expect(fused[0].sourceScores).toEqual({ bm25: 9, dense: 0.1 });
    expect(fused[1].sourceRanks).toEqual({ bm25: 2, dense: 2 });
    expect(fused[1].sourceScores).toEqual({ bm25: 5, dense: 0.8 });
    expect(fused[2].sourceRanks).toEqual({ dense: 1 });
    expect(fused[2].sourceScores).toEqual({ dense: 0.9 });
    expect(fused[3].sourceRanks).toEqual({ bm25: 3 });
    expect(fused[3].sourceScores).toEqual({ bm25: 1 });
    // 不是简单相加原始分数：A 的 RRF 分数远小于 9 + 0.1。
    expect(fused[0].score).toBeLessThan(1);
    // 原始输入不被修改。
    expect(bm25Hits()[0].rank).toBe(1);
  });

  it("权重生效：{bm25:2, dense:1} 改变排序；默认权重均为 1", () => {
    const weighted = reciprocalRankFusion(
      [
        { source: "bm25", hits: bm25Hits() },
        { source: "dense", hits: denseHits() },
      ],
      { rrfK: 60, weights: { bm25: 2, dense: 1 } },
    );
    expect(weighted.map((x) => x.chunk.documentId)).toEqual(["a", "b", "c", "d"]);
    expect(weighted[0].score).toBeCloseTo(rrf(60, [[2, 1], [1, 3]]), 12);
    expect(weighted[1].score).toBeCloseTo(rrf(60, [[2, 2], [1, 2]]), 12);
    expect(weighted[2].score).toBeCloseTo(2 / 63, 12);
    expect(weighted[3].score).toBeCloseTo(1 / 61, 12);
    expect(weighted[0].sourceRanks).toEqual({ bm25: 1, dense: 3 });

    const defaultWeights = reciprocalRankFusion(
      [
        { source: "bm25", hits: bm25Hits() },
        { source: "dense", hits: denseHits() },
      ],
      { rrfK: 60, weights: {} },
    );
    const omitted = reciprocalRankFusion(
      [
        { source: "bm25", hits: bm25Hits() },
        { source: "dense", hits: denseHits() },
      ],
      { rrfK: 60 },
    );
    expect(defaultWeights.map((x) => x.score)).toEqual(omitted.map((x) => x.score));
    expect(defaultWeights.map((x) => x.chunk.documentId)).toEqual(["a", "b", "d", "c"]);
  });

  it("同一来源内按 chunkId 去重只取最高排名：重复项不重复计分", () => {
    const duplicated = [
      h({ doc: "a", rank: 1, score: 9 }),
      h({ doc: "b", rank: 2, score: 5 }),
      h({ doc: "a", rank: 3, score: 2 }), // 重复的 a，排名更低 → 忽略
      h({ doc: "a", rank: 1, score: 1 }), // 同排名重复 → 忽略
    ];
    const fused = reciprocalRankFusion(
      [{ source: "bm25", hits: duplicated }],
      { rrfK: 60, weights: { bm25: 1 } },
    );
    expect(fused.map((x) => x.chunk.documentId)).toEqual(["a", "b"]);
    expect(fused[0].score).toBeCloseTo(1 / 61, 12);
    expect(fused[0].sourceRanks).toEqual({ bm25: 1 });
    expect(fused[0].sourceScores).toEqual({ bm25: 9 });
    expect(fused[1].score).toBeCloseTo(1 / 62, 12);
  });

  it("输入 rank 优先于数组顺序；缺失/非法 rank 才回退为数组顺序（1 起）", () => {
    // 数组顺序是 b 在前，但 rank 指明 a=1、b=2。
    const ranked = [
      h({ doc: "b", rank: 2, score: 5 }),
      h({ doc: "a", rank: 1, score: 9 }),
    ];
    const fusedRanked = reciprocalRankFusion(
      [{ source: "bm25", hits: ranked }],
      { rrfK: 60, weights: { bm25: 1 } },
    );
    expect(fusedRanked.map((x) => x.chunk.documentId)).toEqual(["a", "b"]);
    expect(fusedRanked[0].sourceRanks).toEqual({ bm25: 1 });
    expect(fusedRanked[1].sourceRanks).toEqual({ bm25: 2 });

    // 缺失 rank：按数组顺序 1..n。
    const unranked: SearchHit[] = [
      { ...h({ doc: "b" }), rank: undefined as unknown as number },
      { ...h({ doc: "a" }), rank: Number.NaN },
      { ...h({ doc: "c" }), rank: 0 },
    ];
    const fusedUnranked = reciprocalRankFusion(
      [{ source: "dense", hits: unranked }],
      { rrfK: 60, weights: { dense: 1 } },
    );
    expect(fusedUnranked.map((x) => x.chunk.documentId)).toEqual(["b", "a", "c"]);
    expect(fusedUnranked.map((x) => x.sourceRanks?.dense)).toEqual([1, 2, 3]);

    // 同一 chunk 重复且先后 rank 不同：保留更小（更高）的 rank。
    const betterLater = [
      h({ doc: "a", rank: 4, score: 1 }),
      h({ doc: "a", rank: 2, score: 8 }),
    ];
    const fusedBetter = reciprocalRankFusion(
      [{ source: "bm25", hits: betterLater }],
      { rrfK: 60, weights: { bm25: 1 } },
    );
    expect(fusedBetter).toHaveLength(1);
    expect(fusedBetter[0].sourceRanks).toEqual({ bm25: 2 });
    expect(fusedBetter[0].sourceScores).toEqual({ bm25: 8 });
    expect(fusedBetter[0].score).toBeCloseTo(1 / 62, 12);
  });

  it("同分 tie-break：documentId 升序 → chunkIndex 升序；与原始分数大小无关", () => {
    // 两路 rank 1 各一个：RRF 分数相同（1/61），原始分数差很大也不影响。
    const fused = reciprocalRankFusion(
      [
        { source: "bm25", hits: [h({ doc: "doc_b", rank: 1, score: 99 })] },
        { source: "dense", hits: [h({ doc: "doc_a", rank: 1, score: 0.01 })] },
      ],
      { rrfK: 60, weights: { bm25: 1, dense: 1 } },
    );
    expect(fused).toHaveLength(2);
    expect(fused[0].score).toBe(fused[1].score);
    expect(fused.map((x) => x.chunk.documentId)).toEqual(["doc_a", "doc_b"]);
    expect(fused.map((x) => x.rank)).toEqual([1, 2]);

    // 同一 document 不同 chunkIndex：chunkIndex 升序。
    const byChunkIndex = reciprocalRankFusion(
      [
        {
          source: "bm25",
          hits: [h({ doc: "doc_a", idx: 2, rank: 1, score: 10 })],
        },
        {
          source: "dense",
          hits: [
            h({ doc: "doc_a", idx: 0, rank: 1, score: 0.5 }),
            h({ doc: "doc_a", idx: 1, rank: 1, score: 0.4 }),
          ],
        },
      ],
      { rrfK: 60, weights: { bm25: 1, dense: 1 } },
    );
    // 两个 dense 命中（idx0/idx1）各 1/61；bm25 的 idx2 同样 1/61 → 三者同分。
    expect(byChunkIndex.map((x) => x.chunk.chunkIndex)).toEqual([0, 1, 2]);
    expect(byChunkIndex.every((x) => Math.abs(x.score - 1 / 61) < 1e-12)).toBe(true);
  });

  it("topK 截断并重排 rank；topK=0 返回 []；无输入返回 []", () => {
    const fused = reciprocalRankFusion(
      [
        { source: "bm25", hits: bm25Hits() },
        { source: "dense", hits: denseHits() },
      ],
      { rrfK: 60, weights: { bm25: 1, dense: 1 }, topK: 2 },
    );
    expect(fused.map((x) => x.chunk.documentId)).toEqual(["a", "b"]);
    expect(fused.map((x) => x.rank)).toEqual([1, 2]);

    expect(
      reciprocalRankFusion(
        [
          { source: "bm25", hits: bm25Hits() },
          { source: "dense", hits: denseHits() },
        ],
        { rrfK: 60, weights: { bm25: 1, dense: 1 }, topK: 0 },
      ),
    ).toEqual([]);

    expect(
      reciprocalRankFusion([], { rrfK: 60, weights: { bm25: 1, dense: 1 } }),
    ).toEqual([]);
    expect(
      reciprocalRankFusion(
        [
          { source: "bm25", hits: [] },
          { source: "dense", hits: [] },
        ],
        { rrfK: 60, weights: { bm25: 1, dense: 1 } },
      ),
    ).toEqual([]);
  });

  it("hyde_dense 来源可用：weights 按来源名取用，sourceRanks 含 bm25/hyde_dense", () => {
    const fused = reciprocalRankFusion(
      [
        { source: "bm25", hits: [h({ doc: "a", rank: 1, score: 3 })] },
        {
          source: "hyde_dense",
          hits: [
            h({ doc: "b", rank: 1, score: 0.9, source: "hyde_dense" }),
            h({ doc: "a", rank: 2, score: 0.5, source: "hyde_dense" }),
          ],
        },
      ],
      { rrfK: 60, weights: { bm25: 1, hyde_dense: 2 } },
    );
    // a: 1/61 + 2/62 = 0.04865；b: 2/61 = 0.03279
    expect(fused.map((x) => x.chunk.documentId)).toEqual(["a", "b"]);
    expect(fused[0].score).toBeCloseTo(1 / 61 + 2 / 62, 12);
    expect(fused[1].score).toBeCloseTo(2 / 61, 12);
    expect(fused[0].sourceRanks).toEqual({ bm25: 1, hyde_dense: 2 });
    expect(fused[1].sourceRanks).toEqual({ hyde_dense: 1 });
    expect(fused[0].sourceScores).toEqual({ bm25: 3, hyde_dense: 0.5 });
    expect(fused.every((x) => x.source === "hybrid")).toBe(true);
  });

  it("只融合出现过的 chunk：未命中的 chunk 不得凭空出现", () => {
    const fused = reciprocalRankFusion(
      [
        { source: "bm25", hits: [h({ doc: "only_bm25", rank: 1 })] },
        { source: "dense", hits: [h({ doc: "only_dense", rank: 1, source: "dense" })] },
      ],
      { rrfK: 60, weights: { bm25: 1, dense: 1 } },
    );
    expect(fused.map((x) => x.chunk.documentId).sort()).toEqual(["only_bm25", "only_dense"]);
  });

  it("参数校验：rrfK>=1、权重非负且不能全 0、topK 非法 → AppError(INVALID_REQUEST)", () => {
    const lists = [
      { source: "bm25" as SearchSource, hits: [h({ doc: "a", rank: 1 })] },
      { source: "dense" as SearchSource, hits: [h({ doc: "b", rank: 1, source: "dense" })] },
    ];
    const valid = { rrfK: 60, weights: { bm25: 1, dense: 1 } };

    expect(() => reciprocalRankFusion(lists, { ...valid, rrfK: 0 })).toThrowError(AppError);
    try {
      reciprocalRankFusion(lists, { ...valid, rrfK: 0 });
      throw new Error("expected throw");
    } catch (error) {
      expect(isInvalidRequest(error)).toBe(true);
    }
    expect(() => reciprocalRankFusion(lists, { ...valid, rrfK: -5 })).toThrowError(AppError);
    expect(() => reciprocalRankFusion(lists, { ...valid, rrfK: Number.NaN })).toThrowError(
      AppError,
    );
    expect(() =>
      reciprocalRankFusion(lists, { ...valid, rrfK: "60" as unknown as number }),
    ).toThrowError(AppError);

    // 负权重 / NaN 权重
    expect(() =>
      reciprocalRankFusion(lists, { ...valid, weights: { bm25: -1, dense: 1 } }),
    ).toThrowError(AppError);
    expect(() =>
      reciprocalRankFusion(lists, { ...valid, weights: { bm25: Number.NaN } }),
    ).toThrowError(AppError);

    // 权重全 0（针对参与融合的来源）
    try {
      reciprocalRankFusion(lists, { rrfK: 60, weights: { bm25: 0, dense: 0 } });
      throw new Error("expected throw");
    } catch (error) {
      expect(isInvalidRequest(error)).toBe(true);
    }
    expect(() =>
      reciprocalRankFusion(
        [{ source: "bm25", hits: [h({ doc: "a", rank: 1 })] }],
        { rrfK: 60, weights: { bm25: 0 } },
      ),
    ).toThrowError(AppError);
    // 只含 0 权重来源的列表被忽略，另一来源有权重 → 合法。
    expect(() =>
      reciprocalRankFusion(lists, { rrfK: 60, weights: { bm25: 0, dense: 1 } }),
    ).not.toThrow();

    // 非法 topK
    expect(() =>
      reciprocalRankFusion(lists, { ...valid, topK: -1 }),
    ).toThrowError(AppError);
    expect(() =>
      reciprocalRankFusion(lists, { ...valid, topK: Number.NaN }),
    ).toThrowError(AppError);
    // rrfK 可以不是整数，只要 >= 1。
    expect(reciprocalRankFusion(lists, { ...valid, rrfK: 1.5 })).toHaveLength(2);
  });
});
