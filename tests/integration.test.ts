import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getConfig, resetConfigCache } from "@/lib/config";
import { resetDbForTests, closeDb, rows, asNumber } from "@/lib/storage/db";
import { createKnowledgeBase } from "@/lib/storage/knowledgeBaseRepo";
import {
  createDocumentJob,
  getDocumentStatus,
  listDocumentSummaries,
  requestRebuildDocumentIndex,
  retryFailedDocument,
} from "@/lib/services/documentService";
import { deleteDocument } from "@/lib/services/deletionService";
import { searchKnowledgeBase } from "@/lib/services/searchService";
import { answerQuestion } from "@/lib/services/chatService";
import {
  getConversationDetail,
  listConversationSummaries,
} from "@/lib/services/conversationService";
import { waitForIndexingIdle, stopWorkerForTests } from "@/lib/jobs/worker";
import { listActiveChunksForKb } from "@/lib/storage/chunkRepo";
import {
  getActiveVersion,
  listIndexVersions,
} from "@/lib/storage/versionRepo";
import { listMessages } from "@/lib/storage/conversationRepo";
import { listJobsForDocument } from "@/lib/storage/jobRepo";
import { getRetrievalTrace } from "@/lib/storage/traceRepo";
import { NO_EVIDENCE_ANSWER } from "@/lib/rag";
import { AppError } from "@/lib/domain/errors";

const ENV_KEYS = [
  "DATA_DIR",
  "MAX_UPLOAD_MB",
  "LLM_PROVIDER",
  "LLM_MODEL",
  "LLM_API_KEY",
  "EMBEDDING_PROVIDER",
  "EMBEDDING_MODEL",
  "EMBEDDING_API_KEY",
  "CHUNK_MAX_TOKENS",
  "CHUNK_OVERLAP_TOKENS",
  "WORKER_POLL_MS",
  "LOG_LEVEL",
  "RETRIEVAL_TRACES_ENABLED",
  "MOCK_EMBEDDING_DIMENSIONS",
  "RETRIEVAL_CANDIDATE_K",
  "RETRIEVAL_DEFAULT_TOP_K",
] as const;

const savedEnv: Record<string, string | undefined> = {};
let tempDir = "";

const DOC1 = `# 超导量子计算笔记

超导量子比特需要在接近绝对零度的极低温环境中运行，典型工作温度约为 20 毫开尔文（mK）。这一温度远低于液氦温度，需要稀释制冷机维持。

## 量子纠错

表面码是一种常见的量子纠错方案，通过多个物理量子比特编码一个逻辑量子比特。表面码的码距越大，纠错能力越强，但需要的物理量子比特数量也越多。

## 读取

超导量子比特的读取通常使用色散读取技术，通过测量谐振腔的响应来判断量子比特状态。读取保真度是衡量系统性能的重要指标。

## 应用

超导量子计算被视为实现大规模通用量子计算的候选路线之一。当前的主要挑战包括退相干、门保真度和扩展性。
`;

const DOC2 = `苹果公司于九月发布了新款手机，售价5999元。

这款手机搭载了新一代处理器，并配备高刷新率显示屏。苹果表示，新机的电池续航比上一代提升了两小时。

分析师认为，定价策略将影响新机的市场表现。
`;

const DOC3 = `重试测试：这里记录了一条需要重新建立向量索引的资料。检索关键词是火星基地与氧气循环系统。`;

function envSet(overrides: Record<string, string>) {
  for (const [key, value] of Object.entries(overrides)) {
    process.env[key] = value;
  }
  resetConfigCache();
}

function envUnset(key: string) {
  delete process.env[key];
  resetConfigCache();
}

beforeAll(async () => {
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "doc-rag-integration-"));
  process.env.DATA_DIR = tempDir;
  process.env.LLM_PROVIDER = "mock";
  process.env.EMBEDDING_PROVIDER = "mock";
  process.env.EMBEDDING_MODEL = "";
  process.env.LLM_MODEL = "";
  process.env.CHUNK_MAX_TOKENS = "120";
  process.env.CHUNK_OVERLAP_TOKENS = "20";
  process.env.WORKER_POLL_MS = "60";
  process.env.LOG_LEVEL = "error";
  process.env.RETRIEVAL_TRACES_ENABLED = "true";
  process.env.MOCK_EMBEDDING_DIMENSIONS = "256";
  process.env.RETRIEVAL_CANDIDATE_K = "20";
  process.env.RETRIEVAL_DEFAULT_TOP_K = "5";
  resetConfigCache();
  resetDbForTests();
  stopWorkerForTests();
});

afterAll(async () => {
  stopWorkerForTests();
  closeDb();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetConfigCache();
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // ignore
  }
});

describe("端到端服务流程（真实 SQLite + FTS5 + 精确向量扫描 + mock provider）", () => {
  let kbId = "";
  let doc1Id = "";
  let doc2Id = "";
  let firstConversationId = "";

  it("创建知识库、上传文档并异步索引到 completed", async () => {
    const kb = createKnowledgeBase({ name: "测试知识库" });
    kbId = kb.id;
    const r1 = await createDocumentJob(
      kbId,
      {
        filename: "qnotes.md",
        bytes: new TextEncoder().encode(DOC1),
      },
      { requestId: "req-test-upload-1" },
    );
    expect(r1.status).toBe("queued");
    expect(r1.deduplicated).toBe(false);
    doc1Id = r1.documentId;
    expect(listJobsForDocument(doc1Id)[0]?.requestId).toBe("req-test-upload-1");

    // 幂等：相同 Idempotency-Key 返回同一文档
    const dup = await createDocumentJob(kbId, {
      filename: "qnotes.md",
      bytes: new TextEncoder().encode(DOC1),
      idempotencyKey: "idem-key-1",
    });
    const dup2 = await createDocumentJob(kbId, {
      filename: "qnotes.md",
      bytes: new TextEncoder().encode(DOC1),
      idempotencyKey: "idem-key-1",
    });
    expect(dup2.documentId).toBe(dup.documentId);
    expect(dup2.deduplicated).toBe(true);

    // 内容重复（同知识库+同文件名+同内容哈希）-> 去重返回既有文档
    const dup3 = await createDocumentJob(kbId, {
      filename: "qnotes.md",
      bytes: new TextEncoder().encode(DOC1),
    });
    expect(dup3.deduplicated).toBe(true);
    expect(dup3.documentId).toBe(doc1Id);

    await waitForIndexingIdle(30000);
    const doc1 = getDocumentStatus(doc1Id);
    expect(doc1.status).toBe("completed");
    expect(doc1.error).toBeNull();
    expect(doc1.chunkCount).toBeGreaterThanOrEqual(2);
    expect(doc1.latestJob?.status).toBe("completed");

    const r2 = await createDocumentJob(kbId, {
      filename: "apple.txt",
      bytes: new TextEncoder().encode(DOC2),
    });
    doc2Id = r2.documentId;
    await waitForIndexingIdle(30000);
    const doc2 = getDocumentStatus(doc2Id);
    expect(doc2.status).toBe("completed");
    expect(doc2.chunkCount).toBeGreaterThan(0);

    const summaries = listDocumentSummaries(kbId);
    expect(summaries.map((d) => d.id)).toEqual(expect.arrayContaining([doc1Id, doc2Id]));
    expect(summaries.every((d) => d.status === "completed")).toBe(true);
  });

  it("chunk 不变量：token 上限、连续 chunkIndex、active 版本", () => {
    const config = getConfig();
    const chunks = listActiveChunksForKb(kbId).filter((c) => c.documentId === doc1Id);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.map((c) => c.chunkIndex)).toEqual(chunks.map((_, i) => i));
    for (const chunk of chunks) {
      expect(chunk.text.trim().length).toBeGreaterThan(0);
      expect(chunk.tokenCount).toBeLessThanOrEqual(config.chunk.maxTokens);
      expect(chunk.metadata.headingPath ?? []).toBeDefined();
    }
    const active = getActiveVersion(doc1Id);
    expect(active).toBeTruthy();
    expect(active!.state).toBe("active");
    expect(active!.embeddingModel).toBe("mock-hash-embedding-v1");
    expect(active!.embeddingDimensions).toBe(256);
  });

  it("BM25 检索命中中文内容并返回可追踪的 sourceRanks", async () => {
    const query = "超导量子比特 工作温度";
    const res = await searchKnowledgeBase(
      kbId,
      {
        query,
        mode: "bm25",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-bm25" },
    );
    expect(res.mode).toBe("bm25");
    expect(res.queryUsed).toBe(query);
    expect(res.degraded).toBe(false);
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.hits[0].documentId).toBe(doc1Id);
    expect(res.hits[0].source).toBe("bm25");
    expect(res.hits[0].text).toContain("超导");
    for (let i = 1; i < res.hits.length; i += 1) {
      expect(res.hits[i - 1].score).toBeGreaterThanOrEqual(res.hits[i].score);
    }
    expect(res.traceId).toBeTruthy();
    const trace = getRetrievalTrace(res.traceId!);
    expect(trace?.mode).toBe("bm25");
    expect(trace?.queryHash).toBeTruthy();
    expect(trace?.queryUsedHash).toBeTruthy();
    // 未开启 rewrite 时 queryUsed === 原始 query，两个哈希相同是预期行为。
    expect(trace?.queryHash).toBe(trace?.queryUsedHash);
    expect(Object.keys(trace?.sourceRanks ?? {}).length).toBeGreaterThan(0);
  });

  it("Dense 检索按 cosine 相似度降序命中正确文档", async () => {
    const res = await searchKnowledgeBase(
      kbId,
      {
        query: "超导量子比特的工作温度是多少？",
        mode: "dense",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-dense" },
    );
    expect(res.mode).toBe("dense");
    expect(res.degraded).toBe(false);
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.hits[0].documentId).toBe(doc1Id);
    expect(res.hits[0].source).toBe("dense");
    for (let i = 1; i < res.hits.length; i += 1) {
      expect(res.hits[i - 1].score).toBeGreaterThanOrEqual(res.hits[i].score);
    }
    expect(res.hits.every((h) => h.score <= 1 && h.score >= -1)).toBe(true);
  });

  it("Hybrid 使用 RRF 融合并保留 bm25/dense 来源归因", async () => {
    const res = await searchKnowledgeBase(
      kbId,
      {
        query: "超导量子比特的读取技术",
        mode: "hybrid",
        topK: 4,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-hybrid" },
    );
    expect(res.mode).toBe("hybrid");
    expect(res.degraded).toBe(false);
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.hits[0].documentId).toBe(doc1Id);
    expect(res.hits[0].source).toBe("hybrid");
    expect(res.hits[0].sourceRanks?.bm25).toBeGreaterThanOrEqual(1);
    expect(res.hits[0].sourceRanks?.dense).toBeGreaterThanOrEqual(1);
    expect(res.hits.map((h) => h.rank)).toEqual(res.hits.map((_, i) => i + 1));
    const trace = getRetrievalTrace(res.traceId!);
    const fusion = (trace?.sourceRanks as { fusion?: Array<Record<string, unknown>> })?.fusion;
    expect(Array.isArray(fusion)).toBe(true);
    expect(fusion!.some((item) => item.source === "hybrid")).toBe(true);
  });

  it("HyDE 固定流程：HyDE dense + 原 query BM25 + RRF，假设文档不进入 hits", async () => {
    const res = await searchKnowledgeBase(
      kbId,
      {
        query: "超导量子比特的读取技术",
        mode: "hyde",
        topK: 4,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-hyde" },
    );
    expect(res.mode).toBe("hyde");
    expect(res.degraded).toBe(false);
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.hits[0].source).toBe("hybrid");
    expect(res.hits[0].sourceRanks?.bm25).toBeGreaterThanOrEqual(1);
    expect(res.hits[0].sourceRanks?.hyde_dense).toBeGreaterThanOrEqual(1);
    expect(res.hits[0].sourceRanks?.dense).toBeUndefined();
    expect(res.queryUsed).toBe("超导量子比特的读取技术");
    // hits 的 text 全部来自真实 chunk
    const chunkIds = new Set(listActiveChunksForKb(kbId).map((c) => c.id));
    expect(res.hits.every((h) => chunkIds.has(h.chunkId))).toBe(true);
  });

  it("Chat：生成带引用的回答并持久化会话/消息/引用", async () => {
    const question = "超导量子比特通常在什么温度下运行？";
    const res = await answerQuestion(
      kbId,
      {
        question,
        mode: "hybrid",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-chat-1" },
    );
    firstConversationId = res.conversationId;
    expect(res.conversationId).toMatch(/^conv_/);
    expect(res.answer.length).toBeGreaterThan(0);
    expect(res.citations.length).toBeGreaterThan(0);
    expect(res.retrieval.mode).toBe("hybrid");
    expect(res.retrieval.hitCount).toBeGreaterThan(0);
    expect(res.mockMode).toBe(true);

    const activeChunks = listActiveChunksForKb(kbId);
    for (const citation of res.citations) {
      const chunk = activeChunks.find((c) => c.id === citation.chunkId);
      expect(chunk).toBeTruthy();
      expect(citation.filename).toBeTruthy();
      expect(citation.quote.length).toBeGreaterThan(0);
      const quoteBody = citation.quote.endsWith("…")
        ? citation.quote.slice(0, -1)
        : citation.quote;
      expect(chunk!.text).toContain(quoteBody);
    }
    expect(res.answer).toMatch(/\[C\d+\]/);

    const messages = listMessages(firstConversationId);
    expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(messages[0].content).toBe(question);
    expect(messages[1].content).toBe(res.answer);
    expect(messages[1].citations.length).toBe(res.citations.length);
    expect(messages[1].retrieval?.mode).toBe("hybrid");

    const detail = getConversationDetail(firstConversationId);
    expect(detail.conversation.title.length).toBeGreaterThan(0);
    expect(detail.messages.length).toBe(2);
    const list = listConversationSummaries(kbId);
    expect(list.conversations.some((c) => c.id === firstConversationId)).toBe(true);
  });

  it("Chat：带历史与 query rewrite 开关；无相关资料时明确回复证据不足", async () => {
    const followUp = await answerQuestion(
      kbId,
      {
        question: "它的读取通常使用什么技术？",
        conversationId: firstConversationId,
        mode: "hybrid",
        topK: 3,
        rewriteEnabled: true,
        allowBm25Fallback: false,
      },
      { requestId: "test-chat-2" },
    );
    expect(followUp.rewrite?.requested).toBe(true);
    expect(followUp.conversationId).toBe(firstConversationId);
    expect(listMessages(firstConversationId).length).toBe(4);

    // 无关问题：hybrid 检索仍可能返回低相关 dense hits；mock LLM 的相关性守卫应回退到固定证据不足答复
    const noEvidence = await answerQuestion(
      kbId,
      {
        question: "如何制作法式马卡龙？",
        mode: "hybrid",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-chat-noev" },
    );
    expect(noEvidence.answer).toBe(NO_EVIDENCE_ANSWER);
    expect(noEvidence.citations).toEqual([]);

    // BM25 无命中：直接固定回复，不调用 LLM
    const bm25NoHit = await answerQuestion(
      kbId,
      {
        question: "zzzzqqqq 不存在的词项 xxyy",
        mode: "bm25",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-chat-noev-bm25" },
    );
    expect(bm25NoHit.answer).toBe(NO_EVIDENCE_ANSWER);
    expect(bm25NoHit.citations).toEqual([]);
    expect(bm25NoHit.retrieval.hitCount).toBe(0);
  });

  it("删除文档后索引数据与检索结果彻底消失，且删除幂等", async () => {
    const before = listActiveChunksForKb(kbId).filter((c) => c.documentId === doc2Id);
    expect(before.length).toBeGreaterThan(0);
    const chunkIds = before.map((c) => c.id);

    const deleted = await deleteDocument(doc2Id);
    expect(deleted).toEqual({ documentId: doc2Id, deleted: true });
    expect(() => getDocumentStatus(doc2Id)).toThrowError(
      expect.objectContaining({ code: "DOCUMENT_NOT_FOUND" }),
    );
    const again = await deleteDocument(doc2Id);
    expect(again.deleted).toBe(false);

    const activeAfter = listActiveChunksForKb(kbId).filter((c) => c.documentId === doc2Id);
    expect(activeAfter.length).toBe(0);
    expect(
      asNumber(rows(`SELECT COUNT(*) AS c FROM vectors WHERE document_id = ?`, doc2Id)[0]?.c),
    ).toBe(0);
    expect(
      asNumber(rows(`SELECT COUNT(*) AS c FROM bm25_docs WHERE document_id = ?`, doc2Id)[0]?.c),
    ).toBe(0);
    expect(
      asNumber(
        rows(`SELECT COUNT(*) AS c FROM document_index_versions WHERE document_id = ?`, doc2Id)[0]
          ?.c,
      ),
    ).toBe(0);
    const placeholders = chunkIds.map(() => "?").join(",");
    const ftsLeft = asNumber(
      rows(
        `SELECT COUNT(*) AS c FROM chunk_fts WHERE chunk_id IN (${placeholders})`,
        ...chunkIds,
      )[0]?.c,
    );
    expect(ftsLeft).toBe(0);

    const search = await searchKnowledgeBase(
      kbId,
      {
        query: "苹果公司 新款手机 售价",
        mode: "bm25",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-after-delete" },
    );
    expect(search.hits.every((h) => h.documentId !== doc2Id)).toBe(true);
    expect(search.hits.length).toBe(0);
  });

  it("embedding 模型不匹配 -> INDEX_MODEL_MISMATCH；显式 allowBm25Fallback 才降级", async () => {
    envSet({ EMBEDDING_MODEL: "mock-other-model-v1" });
    let mismatch: unknown;
    try {
      await searchKnowledgeBase(
        kbId,
        {
          query: "超导量子比特的读取技术",
          mode: "dense",
          topK: 3,
          rewriteEnabled: false,
          allowBm25Fallback: false,
        },
        { requestId: "test-mismatch" },
      );
    } catch (error) {
      mismatch = error;
    }
    expect(mismatch).toBeInstanceOf(AppError);
    expect((mismatch as AppError).code).toBe("INDEX_MODEL_MISMATCH");

    const degraded = await searchKnowledgeBase(
      kbId,
      {
        query: "超导量子比特的读取技术",
        mode: "hybrid",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: true,
      },
      { requestId: "test-mismatch-fallback" },
    );
    expect(degraded.degraded).toBe(true);
    expect(degraded.degradationReason ?? "").toContain("INDEX_MODEL_MISMATCH_BM25_FALLBACK");
    expect(degraded.hits.length).toBeGreaterThan(0);
    expect(degraded.hits.every((h) => h.source === "bm25")).toBe(true);

    envUnset("EMBEDDING_MODEL");
    resetConfigCache();
  });

  it("重建索引：相同 manifest 返回 alreadyUpToDate；配置变化时切换新版本并清理旧版本", async () => {
    const same = requestRebuildDocumentIndex(doc1Id);
    expect(same.alreadyUpToDate).toBe(true);
    expect(same.queued).toBe(false);

    const oldVersion = getActiveVersion(doc1Id)!;
    const oldChunkCount = listActiveChunksForKb(kbId).filter(
      (c) => c.documentId === doc1Id,
    ).length;

    envSet({ CHUNK_MAX_TOKENS: "100", CHUNK_OVERLAP_TOKENS: "20" });
    const rebuild = requestRebuildDocumentIndex(doc1Id);
    expect(rebuild.queued).toBe(true);
    expect(rebuild.alreadyUpToDate).toBe(false);
    await waitForIndexingIdle(30000);

    const doc = getDocumentStatus(doc1Id);
    expect(doc.status).toBe("completed");
    expect(doc.error).toBeNull();
    const newVersion = getActiveVersion(doc1Id)!;
    expect(newVersion.id).not.toBe(oldVersion.id);
    expect(newVersion.manifest.manifestHash).not.toBe(oldVersion.manifest.manifestHash);

    const versions = listIndexVersions(doc1Id);
    expect(versions.filter((v) => v.state === "active").length).toBe(1);
    expect(versions.some((v) => v.id === oldVersion.id)).toBe(false);
    expect(versions.some((v) => v.state === "building" || v.state === "retired")).toBe(false);

    const newChunks = listActiveChunksForKb(kbId).filter((c) => c.documentId === doc1Id);
    expect(newChunks.every((c) => c.tokenCount <= 100)).toBe(true);
    expect(newChunks.length).toBeGreaterThanOrEqual(oldChunkCount);
    expect(
      asNumber(
        rows(
          `SELECT COUNT(*) AS c FROM chunks WHERE index_version_id = ?`,
          oldVersion.id,
        )[0]?.c,
      ),
    ).toBe(0);

    const res = await searchKnowledgeBase(
      kbId,
      {
        query: "超导量子比特的读取技术",
        mode: "bm25",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-after-reindex" },
    );
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.hits[0].documentId).toBe(doc1Id);

    envSet({ CHUNK_MAX_TOKENS: "120", CHUNK_OVERLAP_TOKENS: "20" });
  });

  it("索引失败（未配置 embedding）-> failed 状态；配置修复后 retry 成功", async () => {
    envSet({ EMBEDDING_PROVIDER: "none" });
    const upload = await createDocumentJob(kbId, {
      filename: "retry.txt",
      bytes: new TextEncoder().encode(DOC3),
    });
    await waitForIndexingIdle(30000);
    let failed = getDocumentStatus(upload.documentId);
    expect(failed.status).toBe("failed");
    expect(failed.error?.code).toBe("MODEL_NOT_CONFIGURED");
    expect(failed.chunkCount).toBe(0);

    envSet({ EMBEDDING_PROVIDER: "mock" });
    const retried = retryFailedDocument(upload.documentId);
    expect(retried.status).toBe("queued");
    await waitForIndexingIdle(30000);
    const done = getDocumentStatus(upload.documentId);
    expect(done.status).toBe("completed");
    expect(done.error).toBeNull();
    expect(done.chunkCount).toBeGreaterThan(0);

    const res = await searchKnowledgeBase(
      kbId,
      {
        query: "火星基地 氧气循环系统",
        mode: "bm25",
        topK: 3,
        rewriteEnabled: false,
        allowBm25Fallback: false,
      },
      { requestId: "test-after-retry" },
    );
    expect(res.hits.length).toBeGreaterThan(0);
    expect(res.hits[0].documentId).toBe(upload.documentId);
  });

  it("上传校验：不支持类型 / 伪装文件 / 空文件 / 无文本文件", async () => {
    await expect(
      createDocumentJob(kbId, {
        filename: "evil.exe",
        bytes: new Uint8Array([1, 2, 3, 4]),
      }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });

    let fakeError: unknown;
    try {
      await createDocumentJob(kbId, {
        filename: "fake.pdf",
        bytes: new TextEncoder().encode("this is not a pdf file"),
      });
    } catch (error) {
      fakeError = error;
    }
    expect(fakeError).toBeInstanceOf(AppError);
    expect(["UNSUPPORTED_FILE_TYPE", "DOCUMENT_PARSE_FAILED"]).toContain(
      (fakeError as AppError).code,
    );

    await expect(
      createDocumentJob(kbId, {
        filename: "empty.txt",
        bytes: new Uint8Array(),
      }),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });

    const blank = await createDocumentJob(kbId, {
      filename: "blank.txt",
      bytes: new TextEncoder().encode("   \n\n  \t  "),
    });
    await waitForIndexingIdle(30000);
    const blankDoc = getDocumentStatus(blank.documentId);
    expect(blankDoc.status).toBe("failed");
    expect(["NO_EXTRACTABLE_TEXT", "DOCUMENT_PARSE_FAILED"]).toContain(
      blankDoc.error?.code ?? "",
    );
    const deleted = await deleteDocument(blank.documentId);
    expect(deleted.deleted).toBe(true);
  });

  it("知识库/会话/文档不存在时返回稳定错误码", async () => {
    await expect(
      searchKnowledgeBase(
        "kb_missing",
        {
          query: "x",
          mode: "bm25",
          topK: 3,
          rewriteEnabled: false,
          allowBm25Fallback: false,
        },
        { requestId: "test-missing-kb" },
      ),
    ).rejects.toMatchObject({ code: "KNOWLEDGE_BASE_NOT_FOUND" });

    await expect(
      answerQuestion(
        kbId,
        {
          question: "测试会话归属",
          conversationId: "conv_missing",
          mode: "bm25",
          topK: 3,
          rewriteEnabled: false,
          allowBm25Fallback: false,
        },
        { requestId: "test-missing-conv" },
      ),
    ).rejects.toMatchObject({ code: "CONVERSATION_NOT_FOUND" });

    await expect(
      searchKnowledgeBase(
        kbId,
        {
          query: "x",
          mode: "bogus" as never,
          topK: 3,
          rewriteEnabled: false,
          allowBm25Fallback: false,
        },
        { requestId: "test-bad-mode" },
      ),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("并发上传：同内容/同 Idempotency-Key 只建一份档并复用，不抛 500", async () => {
    const raceBytes = new TextEncoder().encode(
      "并发上传去重测试文档：记录了一个唯一的主题词——星云飞船。",
    );
    const [first, second] = await Promise.all([
      createDocumentJob(kbId, { filename: "race.txt", bytes: raceBytes }),
      createDocumentJob(kbId, { filename: "race.txt", bytes: raceBytes }),
    ]);
    expect(first.documentId).toBe(second.documentId);
    expect([first, second].filter((r) => r.deduplicated === false).length).toBe(1);
    expect([first, second].filter((r) => r.deduplicated === true).length).toBe(1);
    await waitForIndexingIdle(30000);

    const idemBytes = new TextEncoder().encode(
      "幂等键并发测试文档：记录了一个唯一的主题词——脉冲星导航。",
    );
    const [third, fourth] = await Promise.all([
      createDocumentJob(kbId, {
        filename: "idem-race.txt",
        bytes: idemBytes,
        idempotencyKey: "concurrent-idem-key-1",
      }),
      createDocumentJob(kbId, {
        filename: "idem-race.txt",
        bytes: idemBytes,
        idempotencyKey: "concurrent-idem-key-1",
      }),
    ]);
    expect(third.documentId).toBe(fourth.documentId);
    expect([third, fourth].filter((r) => r.deduplicated === true).length).toBe(1);
    await waitForIndexingIdle(30000);

    const summaries = listDocumentSummaries(kbId);
    expect(summaries.filter((d) => d.filename === "race.txt").length).toBe(1);
    expect(summaries.filter((d) => d.filename === "idem-race.txt").length).toBe(1);
    expect(summaries.find((d) => d.id === first.documentId)?.status).toBe("completed");
    expect(summaries.find((d) => d.id === third.documentId)?.status).toBe("completed");
  });
});
