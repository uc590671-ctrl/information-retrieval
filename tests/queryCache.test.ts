import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/lib/config";
import { buildCitationObjects, compactEvidence, fitEvidenceToTokenBudget } from "@/lib/rag";
import { denseSearch, hydeSearch, prepareRetrievalQuery } from "@/lib/retrieval";
import { queryCacheFor } from "@/lib/retrieval/queryCache";
import { retireActiveVersions } from "@/lib/storage/versionRepo";
import {
  createTestKnowledgeBase, makeDeps, makeEmbeddingStub, makeLlmStub, seedDocument,
  setupRetrievalTestEnv, type RetrievalTestEnv,
} from "./retrievalFixtures";

describe("检索变换缓存", () => {
  let env: RetrievalTestEnv;
  beforeAll(() => { env = setupRetrievalTestEnv(); });
  afterAll(() => env.cleanup());

  it("并发合并，隔离知识库与配置，到期重算且可禁用", async () => {
    vi.useFakeTimers();
    try {
      const config = loadConfig({ RETRIEVAL_CACHE_TTL_SECONDS: "1" });
      const produce = vi.fn(async () => "假设性说明");
      const call = (id = "a", cfg = config) => queryCacheFor(cfg, id).run("hyde", ["问题"], produce);
      await Promise.all([call(), call(), call()]);
      await call();
      expect(produce).toHaveBeenCalledTimes(1);
      await call("b");
      await call("a", loadConfig({}));
      vi.advanceTimersByTime(1000);
      await call();
      expect(produce).toHaveBeenCalledTimes(4);
      const disabled = loadConfig({ RETRIEVAL_CACHE_TTL_SECONDS: "0" });
      await call("a", disabled);
      await call("a", disabled);
      expect(produce).toHaveBeenCalledTimes(6);
      expect(() => loadConfig({ RETRIEVAL_CACHE_TTL_SECONDS: "-1" })).toThrow();
    } finally {
      vi.useRealTimers();
    }
  });

  it("改写缓存区分完整历史，失败或丢失限定时重试", async () => {
    const config = loadConfig({});
    let attempts = 0;
    const llm = makeLlmStub(() => {
      attempts++;
      if (attempts === 1) throw new Error("timeout");
      return JSON.stringify({
        rewrittenQuery: attempts === 2 ? "价格" : "产品价格不超过 500 元吗？",
        shouldUseHistory: true,
      });
    });
    const ask = (answer: string) => prepareRetrievalQuery(
      "不超过 500 元吗？",
      [{ role: "user", content: "哪款产品？" }, { role: "assistant", content: answer }],
      { rewriteEnabled: true },
      { ...makeDeps(config, { llm }), queryCache: queryCacheFor(config, "kb") },
    );
    expect((await ask("A")).degraded).toBe(true);
    expect((await ask("A")).degraded).toBe(true);
    expect((await ask("A")).rewritten).toBe(true);
    expect((await ask("A")).rewritten).toBe(true);
    expect(attempts).toBe(3);
    await ask("B");
    expect(attempts).toBe(4);
  });

  it("HyDE 空库零调用，复用扩写与向量但重新读取最新索引和引用", async () => {
    const kb = createTestKnowledgeBase("cache");
    const llm = makeLlmStub(() => "假设性说明");
    const embedding = makeEmbeddingStub();
    const deps = makeDeps(undefined, { embedding, llm });
    const search = () => hydeSearch("产品", kb, {
      topK: 2, candidateK: 4,
      deps: { ...deps, queryCache: queryCacheFor(deps.config, kb) },
    });
    expect((await search()).hits).toEqual([]);
    expect(llm.calls).toHaveLength(0);
    const text = "产品使用指南与操作流程。".repeat(10);
    const prev = seedDocument(kb, { chunks: [{ text, vector: [1, 0, 0] }] });
    expect((await search()).hits[0].chunk.documentId).toBe(prev.documentId);
    retireActiveVersions(prev.documentId);
    const next = seedDocument(kb, { chunks: [
      { text, vector: [1, 0, 0] },
      { text: text + "\n新增条款。", vector: [0, 1, 0] },
    ] });
    const hits = (await search()).hits;
    expect(hits.map((h) => h.chunk.documentId)).toEqual([next.documentId, next.documentId]);
    expect(llm.calls).toHaveLength(1);
    expect(embedding.queries).toEqual(["假设性说明"]);
    const evidence = compactEvidence(fitEvidenceToTokenBudget(hits, 2000));
    const ids = [evidence[1].chunkId];
    expect(buildCitationObjects(ids, { knowledgeBaseId: kb, evidence })[0].quote).toBe("新增条款。");
    retireActiveVersions(next.documentId);
    expect(buildCitationObjects(ids, { knowledgeBaseId: kb, evidence })).toEqual([]);
    seedDocument(kb, {
      embeddingModel: "updated-model", chunks: [{ text, vector: [1, 0, 0] }],
    });
    await expect(search()).rejects.toMatchObject({ code: "INDEX_MODEL_MISMATCH" });
  });

  it("非法向量不复用，正常向量复用时仍按本次 topK 返回", async () => {
    const kb = createTestKnowledgeBase("vectors");
    seedDocument(kb, { chunks: [
      { text: "第一段", vector: [1, 0, 0] }, { text: "第二段", vector: [0, 1, 0] },
    ] });
    let attempts = 0;
    const embedding = makeEmbeddingStub({ queryVector: () => ++attempts === 1 ? [0, 0, 0] : [1, 0, 0] });
    const deps = makeDeps(undefined, { embedding });
    const search = (topK: number) => denseSearch("测试", kb, {
      topK, candidateK: 2, deps: { ...deps, queryCache: queryCacheFor(deps.config, kb) },
    });
    await expect(search(1)).rejects.toMatchObject({ code: "EMBEDDING_FAILED" });
    expect(await search(1)).toHaveLength(1);
    expect(await search(2)).toHaveLength(2);
    expect(attempts).toBe(2);
  });
});
