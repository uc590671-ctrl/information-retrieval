import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bm25Search } from "@/lib/retrieval/bm25";
import { upsertBm25Documents } from "@/lib/storage/bm25Store";
import {
  createTestKnowledgeBase,
  makeDeps,
  seedDocument,
  setupRetrievalTestEnv,
  type RetrievalTestEnv,
  type SeededDocument,
} from "./retrievalFixtures";

let env: RetrievalTestEnv;

beforeAll(() => {
  env = setupRetrievalTestEnv();
});

afterAll(() => {
  env.cleanup();
});

function opts(overrides: { topK?: number; candidateK?: number } = {}) {
  return {
    deps: makeDeps(),
    topK: overrides.topK ?? 5,
    candidateK: overrides.candidateK ?? 20,
  };
}

describe("BM25 手算样例（Okapi BM25 + 知识库语料统计）", () => {
  let kb: string;
  let mathDocs: { a: SeededDocument; b: SeededDocument; c: SeededDocument };

  beforeAll(() => {
    kb = createTestKnowledgeBase("bm25-math");
    mathDocs = {
      a: seedDocument(kb, {
        documentId: "m_a",
        filename: "a.md",
        chunks: [
          { text: "alpha beta beta gamma" }, // 4 tokens: alpha1, beta2, gamma1
          { text: "alpha delta" }, // 2 tokens: alpha1, delta1
        ],
      }),
      b: seedDocument(kb, {
        documentId: "m_b",
        filename: "b.md",
        chunks: [{ text: "beta gamma delta" }], // 3 tokens: beta1, gamma1, delta1
      }),
      c: seedDocument(kb, {
        documentId: "m_c",
        filename: "c.md",
        chunks: [{ text: "epsilon zeta" }], // 2 tokens
      }),
    };
  });

  // 独立于被测实现的手算公式（N=4，avgdl=(4+2+3+2)/4=2.75，k1=1.2，b=0.75）
  function expectedScore(tf: number, docLen: number, df: number): number {
    const N = 4;
    const avgdl = 11 / 4;
    const k1 = 1.2;
    const b = 0.75;
    const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
    return (idf * (tf * (k1 + 1))) / (tf + k1 * (1 - b + b * (docLen / avgdl)));
  }

  it("query 'alpha beta'：按公式计算 A0 > A1 > B0，且 rank/source/filename 正确", async () => {
    const hits = await bm25Search("alpha beta", kb, opts());

    // df(alpha)=2 (m_a#0,m_a#1), df(beta)=2 (m_a#0,m_b#0), N=4
    const expectedA0 = expectedScore(1, 4, 2) + expectedScore(2, 4, 2);
    const expectedA1 = expectedScore(1, 2, 2);
    const expectedB0 = expectedScore(1, 3, 2);

    // 手算数值核对（独立计算）：
    // IDF = ln(1 + (4-2+0.5)/(2+0.5)) = ln(2)
    expect(Math.log(2)).toBeCloseTo(0.6931471805599453, 12);
    expect(expectedA0).toBeCloseTo(1.429511499858144, 12);
    expect(expectedA1).toBeCloseTo(0.7801935706767756, 12);
    expect(expectedB0).toBeCloseTo(0.6682932975916603, 12);

    expect(hits.map((h) => h.chunk.documentId)).toEqual(["m_a", "m_a", "m_b"]);
    expect(hits.map((h) => h.chunk.chunkIndex)).toEqual([0, 1, 0]);
    expect(hits.map((h) => h.rank)).toEqual([1, 2, 3]);
    expect(hits.every((h) => h.source === "bm25")).toBe(true);
    expect(hits.map((h) => h.filename)).toEqual(["a.md", "a.md", "b.md"]);
    expect(hits.map((h) => h.chunk.text)).toEqual([
      "alpha beta beta gamma",
      "alpha delta",
      "beta gamma delta",
    ]);

    expect(hits[0].score).toBeCloseTo(expectedA0, 12);
    expect(hits[1].score).toBeCloseTo(expectedA1, 12);
    expect(hits[2].score).toBeCloseTo(expectedB0, 12);
    expect(hits.every((h) => h.score > 0)).toBe(true);
    // 完全不匹配的 m_c 不出现，也不能凭空加入。
    expect(hits.some((h) => h.chunk.documentId === "m_c")).toBe(false);
    expect(hits).toHaveLength(3);
    // 返回真实 chunk（带 KB/版本等字段），文件名来自 documents 表。
    expect(hits[0].chunk.knowledgeBaseId).toBe(kb);
    expect(hits[0].chunk.indexVersionId).toBe(mathDocs.a.indexVersionId);
    expect(hits[0].chunk.text).toBe("alpha beta beta gamma");
  });

  it("查询词项去重、不乘 qtf：'alpha alpha beta' 与 'alpha beta' 结果完全相同", async () => {
    const base = await bm25Search("alpha beta", kb, opts());
    const repeated = await bm25Search("alpha alpha beta", kb, opts());
    expect(repeated.map((h) => h.chunk.id)).toEqual(base.map((h) => h.chunk.id));
    expect(repeated.map((h) => h.score)).toEqual(base.map((h) => h.score));
  });

  it("k1/b 来自 config：BM25_K1=2、BM25_B=0.5 时按新参数计算", async () => {
    const config = env.setEnv({ BM25_K1: "2", BM25_B: "0.5" });
    try {
      const N = 4;
      const avgdl = 11 / 4;
      const k1 = 2;
      const b = 0.5;
      const idf = Math.log(1 + (N - 2 + 0.5) / (2 + 0.5));
      const s = (tf: number, docLen: number) =>
        (idf * (tf * (k1 + 1))) / (tf + k1 * (1 - b + b * (docLen / avgdl)));
      const hits = await bm25Search("alpha beta", kb, {
        deps: makeDeps(config),
        topK: 5,
        candidateK: 20,
      });
      expect(hits[0].score).toBeCloseTo(s(1, 4) + s(2, 4), 12);
      expect(hits[1].score).toBeCloseTo(s(1, 2), 12);
      expect(hits[2].score).toBeCloseTo(s(1, 3), 12);
    } finally {
      env.setEnv({ BM25_K1: "1.2", BM25_B: "0.75" });
    }
  });

  it("topK 生效并重排 rank；candidateK 为单路预取上限", async () => {
    const top2 = await bm25Search("alpha beta", kb, opts({ topK: 2 }));
    expect(top2).toHaveLength(2);
    expect(top2.map((h) => h.rank)).toEqual([1, 2]);
    expect(top2.map((h) => h.chunk.documentId)).toEqual(["m_a", "m_a"]);

    const pool1 = await bm25Search("alpha beta", kb, opts({ topK: 5, candidateK: 1 }));
    expect(pool1).toHaveLength(1);
    expect(pool1[0].chunk.documentId).toBe("m_a");
  });
});

describe("BM25 中文分词命中、tie-break 与过滤", () => {
  let zhKb: string;

  beforeAll(() => {
    zhKb = createTestKnowledgeBase("bm25-zh");
    seedDocument(zhKb, {
      documentId: "zh_a",
      filename: "zh-a.md",
      chunks: [{ text: "检索增强生成系统使用向量检索" }],
    });
    seedDocument(zhKb, {
      documentId: "zh_b",
      filename: "zh-b.md",
      chunks: [{ text: "BM25 关键词检索与向量检索的区别" }],
    });
    seedDocument(zhKb, {
      documentId: "zh_c",
      filename: "zh-c.md",
      chunks: [{ text: "苹果公司的 iPhone 16 Pro 发布时间" }],
    });
    seedDocument(zhKb, {
      documentId: "zh_d",
      filename: "zh-d.md",
      chunks: [{ text: "关键词检索使用 BM25 算法" }],
    });
  });

  it("中文经 Intl.Segmenter 分词后可命中：'向量检索' 命中含两词的 chunk，而非空格整串匹配", async () => {
    const hits = await bm25Search("向量检索", zhKb, opts());
    // 命中「向量」「检索」的 zh_a、zh_b；只含「检索」的 zh_d 得分较低；无关的 zh_c 不出现。
    expect(hits.map((h) => h.chunk.documentId)).toEqual(["zh_a", "zh_b", "zh_d"]);
    expect(hits.map((h) => h.rank)).toEqual([1, 2, 3]);
    expect(hits[0].score).toBeCloseTo(hits[1].score, 12); // 同 tf、同 docLen → 平分
    expect(hits[0].score).toBeGreaterThan(hits[2].score);
    expect(hits.some((h) => h.chunk.text.includes("iPhone"))).toBe(false);
  });

  it("停用词：默认启用时查询 '的' 被完全过滤，返回 []", async () => {
    const hits = await bm25Search("的", zhKb, opts());
    expect(hits).toEqual([]);
  });

  it("大小写统一：'BM25' 与 'bm25' 命中相同", async () => {
    const upper = await bm25Search("BM25", zhKb, opts());
    const lower = await bm25Search("bm25", zhKb, opts());
    expect(upper.length).toBeGreaterThan(0);
    expect(lower.map((h) => h.chunk.id)).toEqual(upper.map((h) => h.chunk.id));
  });

  it("tie-break：同分按 documentId 升序、chunkIndex 升序", async () => {
    const kb = createTestKnowledgeBase("bm25-tie");
    seedDocument(kb, {
      documentId: "tie_a",
      chunks: [{ text: "tiebreak" }, { text: "tiebreak" }],
    });
    seedDocument(kb, {
      documentId: "tie_b",
      chunks: [{ text: "tiebreak" }],
    });
    seedDocument(kb, {
      documentId: "tie_c",
      chunks: [{ text: "tiebreak" }],
    });

    const all = await bm25Search("tiebreak", kb, opts());
    expect(all.map((h) => `${h.chunk.documentId}#${h.chunk.chunkIndex}`)).toEqual([
      "tie_a#0",
      "tie_a#1",
      "tie_b#0",
      "tie_c#0",
    ]);
    expect(all.every((h) => h.score === all[0].score)).toBe(true);

    const top2 = await bm25Search("tiebreak", kb, opts({ topK: 2 }));
    expect(top2.map((h) => `${h.chunk.documentId}#${h.chunk.chunkIndex}`)).toEqual([
      "tie_a#0",
      "tie_a#1",
    ]);
    expect(top2.map((h) => h.rank)).toEqual([1, 2]);

    const capped = await bm25Search("tiebreak", kb, opts({ topK: 5, candidateK: 2 }));
    expect(capped).toHaveLength(2);
    expect(capped.map((h) => h.chunk.documentId)).toEqual(["tie_a", "tie_a"]);
  });

  it("只返回文档 completed 且索引版本 active 的 chunk（deleting/failed/retired/building 全部排除）", async () => {
    const kb = createTestKnowledgeBase("bm25-filter");
    const text = "filtertoken 唯一";
    seedDocument(kb, { documentId: "f_ok", chunks: [{ text }] });
    seedDocument(kb, { documentId: "f_deleting", status: "deleting", chunks: [{ text }] });
    seedDocument(kb, { documentId: "f_failed", status: "failed", chunks: [{ text }] });
    seedDocument(kb, {
      documentId: "f_retired",
      versionState: "retired",
      chunks: [{ text }],
    });
    seedDocument(kb, {
      documentId: "f_building",
      versionState: "building",
      chunks: [{ text }],
    });
    // 另一个知识库的同名 chunk 也不能串库。
    const otherKb = createTestKnowledgeBase("bm25-other");
    seedDocument(otherKb, { documentId: "f_other", chunks: [{ text }] });

    const hits = await bm25Search("filtertoken", kb, opts());
    expect(hits.map((h) => h.chunk.documentId)).toEqual(["f_ok"]);
    expect(hits[0].filename).toBe("f_ok.md");

    const otherHits = await bm25Search("filtertoken", otherKb, opts());
    expect(otherHits.map((h) => h.chunk.documentId)).toEqual(["f_other"]);
  });

  it("空 query / 纯空白 / 无词项 / 无命中 返回 []，不抛错", async () => {
    await expect(bm25Search("", zhKb, opts())).resolves.toEqual([]);
    await expect(bm25Search("   \t\n  ", zhKb, opts())).resolves.toEqual([]);
    await expect(bm25Search("zzzzqqq", zhKb, opts())).resolves.toEqual([]);
    // 空 query 直接返回，不访问数据库/配置。
    await expect(
      bm25Search("", "kb_that_does_not_exist", {
        deps: makeDeps(),
        topK: 5,
        candidateK: 20,
      }),
    ).resolves.toEqual([]);
  });

  it("停用词可配置：BM25_STOPWORDS_ENABLED=false 重建后 'the' 可被检索", async () => {
    const kb = createTestKnowledgeBase("bm25-stop");
    const seeded = seedDocument(kb, { chunks: [{ text: "the quick brown fox" }] });

    // 默认 stopwords=true：索引与查询都过滤 the。
    expect(await bm25Search("the", kb, opts())).toEqual([]);

    const config = env.setEnv({ BM25_STOPWORDS_ENABLED: "false" });
    try {
      upsertBm25Documents(seeded.chunks, { stopwords: false });
      const hits = await bm25Search("the", kb, {
        deps: makeDeps(config),
        topK: 5,
        candidateK: 20,
      });
      expect(hits.map((h) => h.chunk.documentId)).toEqual([seeded.documentId]);
      expect(hits[0].chunk.text).toBe("the quick brown fox");
    } finally {
      env.setEnv({ BM25_STOPWORDS_ENABLED: "true" });
    }
  });
});
