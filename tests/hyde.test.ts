import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEGRADATION_REASONS } from "@/lib/domain/degradation";
import { AppError } from "@/lib/domain/errors";
import {
  generateHypotheticalDocument,
  hydeSearch,
} from "@/lib/retrieval/hyde";
import {
  createTestKnowledgeBase,
  makeDeps,
  makeEmbeddingStub,
  makeLlmStub,
  seedDocument,
  setupRetrievalTestEnv,
  withBrokenBm25,
  type RetrievalTestEnv,
} from "./retrievalFixtures";
import type { SearchExecOptions } from "@/lib/retrieval";
import type { RetrievalDeps } from "@/lib/runtime";

const QUESTION = "苹果 手机 新品";
const HYPO_DOC = "假设性说明：苹果手机评测与专属词说明，仅用于向量召回。";

let env: RetrievalTestEnv;
let kb: string;

/**
 * 语料（4 个 chunk）：
 *   hd_a: 命中真实 query（苹果/手机/新品），向量 [0.8,0.6,0] → dense 0.8
 *   hd_b: 不命中 query，向量 [1,0,0] → dense 1.0
 *   hd_c: 命中真实 query（苹果/手机），向量 [0,1,0] → dense 0.0
 *   hd_d: 仅含假设文档词（专属词），向量 [0.2,0.98,0] → dense 0.2
 *
 * 用 HYPO_DOC 做 dense query（向量 [1,0,0]）排序：hd_b 1.0 > hd_a 0.8 > hd_d 0.2 > hd_c 0.0
 * 真实 query BM25：hd_a 1 > hd_c 2（hd_b/hd_d 不命中）
 * RRF(k=60, w=1)：hd_a = 1/61+1/62；hd_c = 1/62+1/64；hd_b = 1/61；hd_d = 1/63
 * 期望顺序：hd_a > hd_c > hd_b > hd_d（hd_d 只来自假设文档的 dense 路，且无 bm25 rank）。
 */
beforeAll(() => {
  env = setupRetrievalTestEnv();
  kb = createTestKnowledgeBase("hyde-main");
  seedDocument(kb, {
    documentId: "hd_a",
    filename: "hd-a.md",
    chunks: [{ text: "苹果 手机 发布 新品", vector: [0.8, 0.6, 0] }],
  });
  seedDocument(kb, {
    documentId: "hd_b",
    filename: "hd-b.md",
    chunks: [{ text: "完全 无关 的 烹饪 教程", vector: [1, 0, 0] }],
  });
  seedDocument(kb, {
    documentId: "hd_c",
    filename: "hd-c.md",
    chunks: [{ text: "苹果 手机 评测 与 使用 体验", vector: [0, 1, 0] }],
  });
  seedDocument(kb, {
    documentId: "hd_d",
    filename: "hd-d.md",
    chunks: [{ text: "假设性 说明 专属词", vector: [0.2, Math.sqrt(1 - 0.04), 0] }],
  });
});

afterAll(() => {
  env.cleanup();
});

function hydeOpts(
  deps: RetrievalDeps,
  overrides: Partial<SearchExecOptions> = {},
): SearchExecOptions {
  return {
    deps,
    topK: overrides.topK ?? 5,
    candidateK: overrides.candidateK ?? 8,
    ...(overrides.allowBm25Fallback !== undefined
      ? { allowBm25Fallback: overrides.allowBm25Fallback }
      : {}),
  };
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

describe("generateHypotheticalDocument", () => {
  it("LLM 为空 → MODEL_NOT_CONFIGURED", async () => {
    const error = await rejectsWithCode(
      generateHypotheticalDocument("问题", makeDeps(undefined, { llm: null })),
      "MODEL_NOT_CONFIGURED",
    );
    expect(error.message).toContain("LLM");
  });

  it("调用 llm.complete：task='hyde'、context.question、系统提示要求假设性说明、返回 trim 后的文本", async () => {
    const llm = makeLlmStub(() => "  苹果手机新品发布说明。  ");
    const deps = makeDeps(undefined, { llm });
    const out = await generateHypotheticalDocument(QUESTION, deps);

    expect(out).toBe("苹果手机新品发布说明。");
    expect(llm.calls).toHaveLength(1);
    const call = llm.calls[0];
    expect(call.options?.task).toBe("hyde");
    expect(call.options?.context?.question).toBe(QUESTION);
    expect(call.options?.temperature).toBe(deps.config.llm.temperature);
    expect(call.messages[0].role).toBe("system");
    expect(call.messages[0].content).toContain("假设性");
    expect(call.messages[0].content).toContain("仅用于向量召回");
    expect(call.messages[1].role).toBe("user");
    expect(call.messages[1].content).toContain(QUESTION);
  });

  it("去掉 Markdown 围栏、合并多余空白，并截断到 2000 字符以内", async () => {
    const llm = makeLlmStub(() => "```text\n  第一段\n\n第二段   内容  \n```");
    const out = await generateHypotheticalDocument("问题", makeDeps(undefined, { llm }));
    expect(out).toBe("第一段 第二段 内容");

    const long = "甲".repeat(2500);
    const longLlm = makeLlmStub(() => "```\n" + long + "\n```");
    const longOut = await generateHypotheticalDocument(
      "问题",
      makeDeps(undefined, { llm: longLlm }),
    );
    expect(Array.from(longOut).length).toBe(2000);
    expect(longOut.length).toBeGreaterThan(0);
  });

  it("模型返回空/纯空白 → AppError(ANSWER_GENERATION_FAILED)", async () => {
    for (const raw of ["", "   \n\t ", "```\n```"]) {
      const llm = makeLlmStub(() => raw);
      await rejectsWithCode(
        generateHypotheticalDocument("问题", makeDeps(undefined, { llm })),
        "ANSWER_GENERATION_FAILED",
      );
    }
  });

  it("LLM 的 AppError 原样抛出；非 AppError 包装为 ANSWER_GENERATION_FAILED", async () => {
    const timeoutLlm = makeLlmStub(() => {
      throw new AppError("MODEL_TIMEOUT", "llm 超时");
    });
    const timeout = await rejectsWithCode(
      generateHypotheticalDocument("问题", makeDeps(undefined, { llm: timeoutLlm })),
      "MODEL_TIMEOUT",
    );
    expect(timeout.message).toContain("超时");

    const crashLlm = makeLlmStub(() => {
      throw new Error("unexpected crash");
    });
    await rejectsWithCode(
      generateHypotheticalDocument("问题", makeDeps(undefined, { llm: crashLlm })),
      "ANSWER_GENERATION_FAILED",
    );
  });

  it("空问题 → INVALID_REQUEST", async () => {
    const llm = makeLlmStub(() => "假设性说明");
    await rejectsWithCode(
      generateHypotheticalDocument("   ", makeDeps(undefined, { llm })),
      "INVALID_REQUEST",
    );
    expect(llm.calls).toHaveLength(0);
  });
});

describe("hydeSearch：固定流程（假设文档只用于向量召回）", () => {
  it("完整流程：BM25 用真实 query + dense 用假设文档(source=hyde_dense) → RRF；queryUsed=真实问题，假设文档不进 hits", async () => {
    const llm = makeLlmStub(() => HYPO_DOC);
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await hydeSearch(QUESTION, kb, hydeOpts(deps));

    expect(result.mode).toBe("hyde");
    expect(result.queryUsed).toBe(QUESTION);
    expect(result.degraded).toBe(false);
    expect(result.degradationReason).toBeUndefined();
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual([
      "hd_a",
      "hd_c",
      "hd_b",
      "hd_d",
    ]);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2, 3, 4]);
    expect(result.hits.every((h) => h.source === "hybrid")).toBe(true);

    // 手算 RRF。
    expect(result.hits[0].score).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(result.hits[1].score).toBeCloseTo(1 / 62 + 1 / 64, 12);
    expect(result.hits[2].score).toBeCloseTo(1 / 61, 12);
    expect(result.hits[3].score).toBeCloseTo(1 / 63, 12);

    // sourceRanks：bm25 来自真实 query；hyde_dense 来自假设文档向量。
    expect(result.hits[0].sourceRanks).toEqual({ bm25: 1, hyde_dense: 2 });
    expect(result.hits[1].sourceRanks).toEqual({ bm25: 2, hyde_dense: 4 });
    expect(result.hits[2].sourceRanks).toEqual({ hyde_dense: 1 });
    expect(result.hits[3].sourceRanks).toEqual({ hyde_dense: 3 });
    // 关键：hd_d 只被假设文档的向量路召回，绝没有 bm25 归因
    // （若 BM25 误用假设文档，hd_d 会因“专属词”命中而出现 bm25 rank）。
    expect(result.hits[3].sourceRanks?.bm25).toBeUndefined();
    expect(result.hits[2].sourceRanks?.bm25).toBeUndefined();
    // sourceScores 是原始分数：dense=cosine，bm25 只出现在真实 query 命中的 chunk 上。
    expect(result.hits[2].sourceScores?.hyde_dense).toBeCloseTo(1, 5);
    expect(result.hits[0].sourceScores?.hyde_dense).toBeCloseTo(0.8, 4);
    expect(result.hits[3].sourceScores?.hyde_dense).toBeCloseTo(0.2, 4);
    expect(result.hits[1].sourceScores?.hyde_dense).toBeCloseTo(0, 5);
    expect(result.hits[0].sourceScores?.bm25).toBeGreaterThan(0);

    // 假设文档只用于 dense 向量召回：embedQuery 收到的正是假设文档。
    expect(embedding.queries).toEqual([HYPO_DOC]);
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].options?.task).toBe("hyde");
    expect(llm.calls[0].options?.context?.question).toBe(QUESTION);
    // 假设文档绝不进入 hits；hits 都是真实 chunk 的原文。
    expect(result.hits.every((h) => h.chunk.text !== HYPO_DOC)).toBe(true);
    expect(result.hits.some((h) => h.chunk.text.includes("仅用于向量召回"))).toBe(false);
  });

  it("topK 只截最终结果并重排 rank（candidateK 仍预取完整候选供 RRF）", async () => {
    const llm = makeLlmStub(() => HYPO_DOC);
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await hydeSearch(QUESTION, kb, hydeOpts(deps, { topK: 2, candidateK: 8 }));
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["hd_a", "hd_c"]);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2]);
    expect(result.hits[0].sourceRanks).toEqual({ bm25: 1, hyde_dense: 2 });
    expect(result.degraded).toBe(false);
  });

  it("LLM 未配置 → MODEL_NOT_CONFIGURED（不静默回退）", async () => {
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const error = await rejectsWithCode(
      hydeSearch(QUESTION, kb, hydeOpts(makeDeps(undefined, { embedding, llm: null }))),
      "MODEL_NOT_CONFIGURED",
    );
    expect(error.message).toContain("LLM");
  });

  it("空/纯空白 query → 空结果（即使 LLM 未配置）", async () => {
    const deps = makeDeps(undefined, { embedding: null, llm: null });
    for (const query of ["", "  \t "]) {
      const result = await hydeSearch(query, kb, hydeOpts(deps));
      expect(result).toEqual({
        mode: "hyde",
        queryUsed: query,
        hits: [],
        degraded: false,
      });
    }
  });
});

describe("hydeSearch：假设文档生成失败 → 回退 hybridSearch", () => {
  it("生成失败（空输出）→ hybrid 结果，mode 仍 hyde，reason=HYDE_FALLBACK_TO_HYBRID", async () => {
    const llm = makeLlmStub(() => "   ");
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await hydeSearch(QUESTION, kb, hydeOpts(deps));

    expect(result.mode).toBe("hyde");
    expect(result.queryUsed).toBe(QUESTION);
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYDE_FALLBACK_TO_HYBRID);
    // hybrid 两路成功：source='hybrid'，sourceRanks 是 bm25+dense（不是 hyde_dense）。
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits.every((h) => h.source === "hybrid")).toBe(true);
    expect(result.hits[0].sourceRanks).toEqual({ bm25: 1, dense: 2 });
    expect(result.hits[0].sourceRanks).not.toHaveProperty("hyde_dense");
    // 回退后 dense 用的是真实问题（不是假设文档）。
    expect(embedding.queries).toEqual([QUESTION]);
    expect(llm.calls).toHaveLength(1);
  });

  it("生成失败（LLM 超时 AppError）→ 同样回退 hybrid，HYDE_FALLBACK_TO_HYBRID", async () => {
    const llm = makeLlmStub(() => {
      throw new AppError("MODEL_TIMEOUT", "llm 超时");
    });
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await hydeSearch(QUESTION, kb, hydeOpts(deps));
    expect(result.mode).toBe("hyde");
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYDE_FALLBACK_TO_HYBRID);
    expect(result.hits.every((h) => h.source === "hybrid")).toBe(true);
  });

  it("生成失败 + hybrid 自身也降级（dense 失败 → BM25-only）→ 复合 reason 保留两因", async () => {
    const llm = makeLlmStub(() => "");
    const embedding = makeEmbeddingStub({
      queryError: new AppError("EMBEDDING_FAILED", "embedding 失败"),
    });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await hydeSearch(QUESTION, kb, hydeOpts(deps, { topK: 2 }));

    expect(result.mode).toBe("hyde");
    expect(result.queryUsed).toBe(QUESTION);
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(
      `${DEGRADATION_REASONS.HYDE_FALLBACK_TO_HYBRID}+${DEGRADATION_REASONS.HYBRID_DENSE_FAILED}`,
    );
    expect(result.degradationReason).toContain(DEGRADATION_REASONS.HYDE_FALLBACK_TO_HYBRID);
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["hd_a", "hd_c"]);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2]);
  });

  it("生成失败 + hybrid 遇 INDEX_MODEL_MISMATCH 且未允许回退 → 正常抛 INDEX_MODEL_MISMATCH", async () => {
    const llm = makeLlmStub(() => "");
    const embedding = makeEmbeddingStub({ model: "other-embed", queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const error = await rejectsWithCode(
      hydeSearch(QUESTION, kb, hydeOpts(deps, { allowBm25Fallback: false })),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
  });

  it("生成失败 + hybrid 遇 INDEX_MODEL_MISMATCH 且允许回退 → BM25-only，复合 reason 含两因", async () => {
    const llm = makeLlmStub(() => "");
    const embedding = makeEmbeddingStub({ model: "other-embed", queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await hydeSearch(
      QUESTION,
      kb,
      hydeOpts(deps, { topK: 2, allowBm25Fallback: true }),
    );
    expect(result.mode).toBe("hyde");
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(
      `${DEGRADATION_REASONS.HYDE_FALLBACK_TO_HYBRID}+${DEGRADATION_REASONS.INDEX_MODEL_MISMATCH_BM25_FALLBACK}`,
    );
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["hd_a", "hd_c"]);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
  });
});

describe("hydeSearch：HyDE 向量路 / BM25 路的失败与降级", () => {
  it("hyde dense 模型不兼容 + allowBm25Fallback=false → 抛 INDEX_MODEL_MISMATCH", async () => {
    const llm = makeLlmStub(() => HYPO_DOC);
    const embedding = makeEmbeddingStub({ model: "other-embed", queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const error = await rejectsWithCode(
      hydeSearch(QUESTION, kb, hydeOpts(deps, { topK: 2 })),
      "INDEX_MODEL_MISMATCH",
    );
    expect(error.message).toContain("重建索引");
    expect(embedding.queries).toEqual([]);
  });

  it("hyde dense 模型不兼容 + allowBm25Fallback=true → BM25-only，INDEX_MODEL_MISMATCH_BM25_FALLBACK", async () => {
    const llm = makeLlmStub(() => HYPO_DOC);
    const embedding = makeEmbeddingStub({ model: "other-embed", queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await hydeSearch(
      QUESTION,
      kb,
      hydeOpts(deps, { topK: 2, allowBm25Fallback: true }),
    );
    expect(result.mode).toBe("hyde");
    expect(result.queryUsed).toBe(QUESTION);
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(
      DEGRADATION_REASONS.INDEX_MODEL_MISMATCH_BM25_FALLBACK,
    );
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["hd_a", "hd_c"]);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2]);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
  });

  it("hyde dense 其他失败 + BM25 成功 → BM25-only，HYDE_DENSE_FAILED，source 保持 bm25", async () => {
    const llm = makeLlmStub(() => HYPO_DOC);
    const embedding = makeEmbeddingStub({
      queryError: new AppError("EMBEDDING_FAILED", "embedding 失败"),
    });
    const deps = makeDeps(undefined, { embedding, llm });
    const result = await hydeSearch(QUESTION, kb, hydeOpts(deps, { topK: 2 }));

    expect(result.mode).toBe("hyde");
    expect(result.queryUsed).toBe(QUESTION);
    expect(result.degraded).toBe(true);
    expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYDE_DENSE_FAILED);
    expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["hd_a", "hd_c"]);
    expect(result.hits.map((h) => h.rank)).toEqual([1, 2]);
    expect(result.hits.every((h) => h.source === "bm25")).toBe(true);
    expect(result.hits.every((h) => h.sourceRanks === undefined)).toBe(true);
    // 生成成功、假设文档已送给 embedding（随后才失败）。
    expect(llm.calls).toHaveLength(1);
    expect(embedding.queries).toEqual([HYPO_DOC]);
  });

  it("BM25 失败 + hyde dense 成功 → HyDE-Dense-only，HYDE_BM25_FAILED，source='hyde_dense'", async () => {
    const llm = makeLlmStub(() => HYPO_DOC);
    const embedding = makeEmbeddingStub({ queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    await withBrokenBm25(async () => {
      const result = await hydeSearch(QUESTION, kb, hydeOpts(deps, { topK: 2 }));
      expect(result.mode).toBe("hyde");
      expect(result.queryUsed).toBe(QUESTION);
      expect(result.degraded).toBe(true);
      expect(result.degradationReason).toBe(DEGRADATION_REASONS.HYDE_BM25_FAILED);
      // 假设文档 dense 原始顺序：hd_b 1.0 > hd_a 0.8 > hd_d 0.2 > hd_c 0.0 → 截 topK=2。
      expect(result.hits.map((h) => h.chunk.documentId)).toEqual(["hd_b", "hd_a"]);
      expect(result.hits.map((h) => h.rank)).toEqual([1, 2]);
      expect(result.hits.every((h) => h.source === "hyde_dense")).toBe(true);
      expect(result.hits.every((h) => h.sourceRanks === undefined)).toBe(true);
      expect(result.hits[0].score).toBeCloseTo(1, 5);
      expect(result.hits[1].score).toBeCloseTo(0.8, 4);
    });
  });

  it("两路都失败 → AppError(SEARCH_FAILED)，带 cause；不吞错误", async () => {
    const llm = makeLlmStub(() => HYPO_DOC);
    const embedding = makeEmbeddingStub({
      queryError: new AppError("EMBEDDING_FAILED", "embedding 失败"),
    });
    const deps = makeDeps(undefined, { embedding, llm });
    await withBrokenBm25(async () => {
      const error = await rejectsWithCode(
        hydeSearch(QUESTION, kb, hydeOpts(deps, { topK: 2 })),
        "SEARCH_FAILED",
      );
      expect(error.message).toContain("HyDE");
      expect((error as { cause?: unknown }).cause).toBeInstanceOf(AppError);
    });
  });

  it("两路都失败且 hyde dense 为 INDEX_MODEL_MISMATCH → 优先抛 INDEX_MODEL_MISMATCH", async () => {
    const llm = makeLlmStub(() => HYPO_DOC);
    const embedding = makeEmbeddingStub({ model: "other-embed", queryVector: [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding, llm });
    await withBrokenBm25(async () => {
      await rejectsWithCode(
        hydeSearch(QUESTION, kb, hydeOpts(deps, { topK: 2 })),
        "INDEX_MODEL_MISMATCH",
      );
      await rejectsWithCode(
        hydeSearch(QUESTION, kb, hydeOpts(deps, { topK: 2, allowBm25Fallback: true })),
        "INDEX_MODEL_MISMATCH",
      );
    });
  });
});
