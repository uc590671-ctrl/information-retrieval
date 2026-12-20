/**
 * embedChunks 单元测试：
 * - 分批 / 并发上限 / 输入顺序与 chunkIndex 保持；
 * - 数量、批内维度、跨批维度、配置维度、有限性与非零校验；
 * - 批过大类错误自动对半拆批并恢复顺序；单条仍失败则抛；非 AppError 包装；AppError code 保留；
 * - 与 MockEmbeddingProvider 的端到端集成。
 */
import { afterAll, describe, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "@/lib/config";
import { AppError } from "@/lib/domain/errors";
import type { ChunkDraft } from "@/lib/domain/types";
import { embedChunks } from "@/lib/providers";
import { MockEmbeddingProvider } from "@/lib/providers/mock";
import type { EmbeddingProvider } from "@/lib/providers/types";
import { cosineSimilarity } from "@/lib/retrieval/math";

const ORIGINAL_LOG_LEVEL = process.env.LOG_LEVEL;
process.env.LOG_LEVEL = "error";

afterAll(() => {
  if (ORIGINAL_LOG_LEVEL === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = ORIGINAL_LOG_LEVEL;
});

// ---------------------------------------------------------------------------
// 测试辅助
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function captureRejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error("预期 Promise 以 AppError 拒绝，但它成功了。");
}

function deterministicVector(text: string, dims = 2): number[] {
  let base = 0;
  for (const ch of text) base += ch.codePointAt(0) ?? 1;
  return Array.from({ length: dims }, (_, i) => ((base + i * 7) % 89) + 1);
}

type StubEmbedDocuments = (texts: string[], callIndex: number) => Promise<number[][]>;

interface StubOptions {
  embedDocuments?: StubEmbedDocuments;
  embedQuery?: (text: string) => Promise<number[]>;
  dimensions?: () => number | undefined;
  modelId?: () => string;
  isMock?: () => boolean;
}

interface StubProvider extends EmbeddingProvider {
  calls: string[][];
}

/** 可控的 EmbeddingProvider 测试替身；记录每次 embedDocuments 的输入文本。 */
function makeStub(options: StubOptions = {}): StubProvider {
  const calls: string[][] = [];
  let callIndex = 0;
  const provider: StubProvider = {
    calls,
    async embedDocuments(texts: string[]): Promise<number[][]> {
      const index = callIndex;
      callIndex += 1;
      calls.push([...texts]);
      if (options.embedDocuments) return options.embedDocuments(texts, index);
      return texts.map((text) => deterministicVector(text));
    },
    async embedQuery(text: string): Promise<number[]> {
      if (options.embedQuery) return options.embedQuery(text);
      const vectors = await provider.embedDocuments([text]);
      return vectors[0];
    },
    modelId: options.modelId ?? (() => "stub-embedding"),
    dimensions: options.dimensions ?? (() => undefined),
    isMock: options.isMock ?? (() => true),
  };
  return provider;
}

function makeChunks(texts: string[], indices?: number[]): ChunkDraft[] {
  return texts.map((text, i) => ({
    chunkIndex: indices ? indices[i] : i,
    text,
    tokenCount: Math.max(1, text.length),
    metadata: {},
  }));
}

interface ChunkConfigOptions {
  batchSize?: number;
  concurrency?: number;
  dimensions?: number;
}

/** 以 mock 配置为底，只调整 embedChunks 关心的 batchSize/concurrency/dimensions。 */
function makeConfig(options: ChunkConfigOptions = {}): AppConfig {
  const config = loadConfig({ LLM_PROVIDER: "mock", EMBEDDING_PROVIDER: "mock" });
  return {
    ...config,
    embedding: {
      ...config.embedding,
      batchSize: options.batchSize ?? 2,
      concurrency: options.concurrency ?? 1,
      dimensions: options.dimensions,
    },
  };
}

// ---------------------------------------------------------------------------
// 基本行为
// ---------------------------------------------------------------------------

describe("embedChunks 基本行为", () => {
  it("空 chunks 返回 []，不调用 provider", async () => {
    const provider = makeStub();
    const out = await embedChunks([], provider, makeConfig({ batchSize: 2, concurrency: 2 }));
    expect(out).toEqual([]);
    expect(provider.calls).toHaveLength(0);
  });

  it("按 config.embedding.batchSize 分批，结果与输入等长、顺序对应并保留 chunkIndex/text", async () => {
    const texts = ["c-0", "c-1", "c-2", "c-3", "c-4", "c-5", "c-6"];
    // 故意使用非 0 起始的 chunkIndex，验证是复制而非按位置重排。
    const indices = [10, 11, 12, 13, 14, 15, 16];
    const chunks = makeChunks(texts, indices);
    const provider = makeStub();

    const out = await embedChunks(
      chunks,
      provider,
      makeConfig({ batchSize: 3, concurrency: 1 }),
    );

    expect(provider.calls.map((call) => call.length)).toEqual([3, 3, 1]);
    expect(provider.calls.flat()).toEqual(texts);
    expect(out).toHaveLength(chunks.length);
    out.forEach((item, i) => {
      expect(item).toEqual({
        chunkIndex: indices[i],
        text: texts[i],
        vector: deterministicVector(texts[i]),
      });
    });
  });

  it("并发不超过 config.embedding.concurrency，且完成顺序不影响结果顺序", async () => {
    const texts = ["batch-0", "batch-1", "batch-2", "batch-3", "batch-4", "batch-5"];
    const chunks = makeChunks(texts);
    let active = 0;
    let maxActive = 0;

    const provider = makeStub({
      embedDocuments: async (batch) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        // 第一批故意最慢，让后一批先完成，验证结果仍按输入顺序落位。
        const head = Number(batch[0].split("-")[1]);
        await sleep(head === 0 ? 40 : 8);
        active -= 1;
        return batch.map((text) => deterministicVector(text));
      },
    });

    const out = await embedChunks(
      chunks,
      provider,
      makeConfig({ batchSize: 2, concurrency: 2 }),
    );

    expect(provider.calls).toHaveLength(3);
    expect(provider.calls.map((call) => call.length)).toEqual([2, 2, 2]);
    expect(maxActive).toBe(2);
    expect(out.map((item) => item.text)).toEqual(texts);
    expect(out.map((item) => item.chunkIndex)).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

// ---------------------------------------------------------------------------
// 校验失败（数量 / 维度 / 有限 / 非零）
// ---------------------------------------------------------------------------

describe("embedChunks 返回校验", () => {
  it("返回数量与批大小不一致 → EMBEDDING_FAILED，消息含批号/首个 chunkIndex 且不含正文", async () => {
    const chunks = makeChunks(["正文-0", "正文-1", "正文-2", "正文-3"]);
    const provider = makeStub({
      embedDocuments: async (texts, callIndex) => {
        if (callIndex === 1) return [deterministicVector(texts[0])]; // 第二批少返回一条
        return texts.map((text) => deterministicVector(text));
      },
    });

    const err = await captureRejection(
      embedChunks(chunks, provider, makeConfig({ batchSize: 2, concurrency: 1 })),
    );

    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("批 #2");
    expect(err.message).toContain("首个 chunkIndex=2");
    expect(err.message).toContain("1 条");
    expect(err.message).toContain("2 条");
    expect(err.message).not.toContain("正文");
    expect(err.details?.batchIndex).toBe(1);
    expect(err.details?.firstChunkIndex).toBe(2);
    expect(err.details?.batchNo).toBe("2");
    expect(err.details?.reason).toBe("count_mismatch");
    expect(provider.calls).toHaveLength(2); // 失败后不再领取后续批次
  });

  it("同一批内向量维度不一致 → EMBEDDING_FAILED（消息含批号、无正文）", async () => {
    const provider = makeStub({
      embedDocuments: async (texts) =>
        texts.map((_, i) => (i === 0 ? [1, 0] : [0, 1, 0])),
    });

    const err = await captureRejection(
      embedChunks(
        makeChunks(["正文甲", "正文乙"]),
        provider,
        makeConfig({ batchSize: 2, concurrency: 1 }),
      ),
    );

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("批 #1");
    expect(err.message).toContain("维度");
    expect(err.message).toContain("第 1 条");
    expect(err.message).toContain("第 2 条");
    expect(err.message).not.toContain("正文");
    expect(err.details?.reason).toBe("dimension_mismatch_within_batch");
    expect(provider.calls).toHaveLength(1);
  });

  it("跨批维度不一致 → EMBEDDING_FAILED（消息含批号、无正文）", async () => {
    const provider = makeStub({
      embedDocuments: async (texts) =>
        texts.map((text) => (text === "正文-0" ? [1, 0] : [0, 1, 0])),
    });

    const err = await captureRejection(
      embedChunks(
        makeChunks(["正文-0", "正文-1"]),
        provider,
        makeConfig({ batchSize: 1, concurrency: 1 }),
      ),
    );

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("批 #2");
    expect(err.message).toContain("维度");
    expect(err.message).not.toContain("正文");
    expect(err.details?.batchIndex).toBe(1);
    expect(err.details?.firstChunkIndex).toBe(1);
    expect(err.details?.reason).toBe("dimension_mismatch");
    expect(provider.calls.map((call) => call.length)).toEqual([1, 1]);
  });

  it("config.embedding.dimensions 指定时强制校验每个向量维度", async () => {
    const provider = makeStub({
      embedDocuments: async (texts) => texts.map(() => [1, 0]),
    });

    const err = await captureRejection(
      embedChunks(
        makeChunks(["正文甲"]),
        provider,
        makeConfig({ batchSize: 2, concurrency: 1, dimensions: 3 }),
      ),
    );

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("批 #1");
    expect(err.message).toContain("维度");
    expect(err.message).toContain("3");
    expect(err.message).toContain("2");
    expect(err.message).not.toContain("正文");
    expect(err.details?.reason).toBe("dimension_mismatch");
  });

  it("provider.dimensions() 声明的维度也会被强制校验", async () => {
    const provider = makeStub({
      dimensions: () => 4,
      embedDocuments: async (texts) => texts.map(() => [1, 0, 0]),
    });

    const err = await captureRejection(
      embedChunks(
        makeChunks(["正文甲"]),
        provider,
        makeConfig({ batchSize: 1, concurrency: 1 }),
      ),
    );

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.message).toContain("4");
    expect(err.message).toContain("3");
    expect(err.message).toContain("批 #1");
    expect(provider.calls).toHaveLength(1);
  });

  it("零向量 / NaN 向量 → EMBEDDING_FAILED，且不泄露正文", async () => {
    const cases: Array<{ name: string; vectors: number[][] }> = [
      { name: "zero", vectors: [[0, 0], [1, 0]] },
      { name: "nan", vectors: [[1, 0], [Number.NaN, 1]] },
    ];
    for (const testCase of cases) {
      const provider = makeStub({
        embedDocuments: async (texts) => texts.map((_, i) => testCase.vectors[i]),
      });
      const err = await captureRejection(
        embedChunks(
          makeChunks(["正文甲", "正文乙"]),
          provider,
          makeConfig({ batchSize: 2, concurrency: 1 }),
        ),
      );
      expect(err.code, testCase.name).toBe("EMBEDDING_FAILED");
      expect(err.retryable, testCase.name).toBe(false);
      expect(err.message, testCase.name).toContain("批 #1");
      expect(err.message, testCase.name).not.toContain("正文");
      expect(provider.calls, testCase.name).toHaveLength(1);
    }
  });
});

// ---------------------------------------------------------------------------
// 批过大自动拆批 / 错误传播
// ---------------------------------------------------------------------------

describe("embedChunks 自动拆批与错误传播", () => {
  it("details.status=413 的批过大错误：对半拆批直到成功，并按输入顺序还原结果", async () => {
    const chunks = makeChunks(["a-0", "a-1", "a-2", "a-3"]);
    const provider = makeStub({
      embedDocuments: async (texts) => {
        if (texts.length > 1) {
          throw new AppError("EMBEDDING_FAILED", "batch too large", {
            retryable: false,
            details: { status: 413 },
          });
        }
        return texts.map((text) => deterministicVector(text));
      },
    });

    const out = await embedChunks(
      chunks,
      provider,
      makeConfig({ batchSize: 4, concurrency: 1 }),
    );

    expect(provider.calls.map((call) => call.length)).toEqual([4, 2, 1, 1, 2, 1, 1]);
    expect(out.map((item) => item.text)).toEqual(["a-0", "a-1", "a-2", "a-3"]);
    expect(out.map((item) => item.chunkIndex)).toEqual([0, 1, 2, 3]);
    out.forEach((item, i) => {
      expect(item.vector).toEqual(deterministicVector(chunks[i].text));
    });
  });

  it("details.status=400 或错误消息提示批过大（无 status）也会拆批", async () => {
    const cases: Array<{ name: string; error: () => AppError }> = [
      {
        name: "status 400",
        error: () =>
          new AppError("EMBEDDING_FAILED", "Bad Request", {
            retryable: false,
            details: { status: 400 },
          }),
      },
      {
        name: "message hint",
        error: () =>
          new AppError("EMBEDDING_FAILED", "too many inputs for this embedding model", {
            retryable: false,
          }),
      },
    ];
    for (const testCase of cases) {
      const provider = makeStub({
        embedDocuments: async (texts) => {
          if (texts.length > 1) throw testCase.error();
          return texts.map((text) => deterministicVector(text));
        },
      });
      const out = await embedChunks(
        makeChunks(["b-0", "b-1"]),
        provider,
        makeConfig({ batchSize: 2, concurrency: 1 }),
      );
      expect(provider.calls.map((call) => call.length), testCase.name).toEqual([2, 1, 1]);
      expect(out.map((item) => item.text), testCase.name).toEqual(["b-0", "b-1"]);
    }
  });

  it("拆到单条仍失败则抛错：保留 code，消息/detials 含子批号与首个 chunkIndex", async () => {
    const provider = makeStub({
      embedDocuments: async () => {
        throw new AppError("EMBEDDING_FAILED", "input too long", {
          retryable: false,
          details: { status: 413 },
        });
      },
    });

    const err = await captureRejection(
      embedChunks(
        makeChunks(["x-0", "x-1"]),
        provider,
        makeConfig({ batchSize: 2, concurrency: 1 }),
      ),
    );

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    // 顶层 [2] → 左半 [1] 单条失败后立即抛出，不再尝试右半。
    expect(provider.calls.map((call) => call.length)).toEqual([2, 1]);
    expect(err.message).toContain("批 #1.1");
    expect(err.message).toContain("首个 chunkIndex=0");
    expect(err.message).toContain("input too long");
    expect(err.details?.batchIndex).toBe(0);
    expect(err.details?.batchNo).toBe("1.1");
    expect(err.details?.firstChunkIndex).toBe(0);
    expect(err.details?.status).toBe(413);
  });

  it("非批过大类 AppError 不拆批、embedChunks 自身不重试，且保留原 code/retryable", async () => {
    const rateLimited = makeStub({
      embedDocuments: async () => {
        throw new AppError("MODEL_RATE_LIMITED", "rate limited", {
          retryable: true,
          details: { status: 429 },
        });
      },
    });
    const rateErr = await captureRejection(
      embedChunks(
        makeChunks(["y-0", "y-1"]),
        rateLimited,
        makeConfig({ batchSize: 2, concurrency: 1 }),
      ),
    );
    expect(rateErr.code).toBe("MODEL_RATE_LIMITED");
    expect(rateErr.retryable).toBe(true);
    expect(rateLimited.calls.map((call) => call.length)).toEqual([2]);
    expect(rateErr.message).toContain("批 #1");
    expect(rateErr.details?.batchIndex).toBe(0);
    expect(rateErr.details?.firstChunkIndex).toBe(0);
    expect(rateErr.details?.status).toBe(429);

    const serverError = makeStub({
      embedDocuments: async () => {
        throw new AppError("EMBEDDING_FAILED", "server error", {
          retryable: true,
          details: { status: 500 },
        });
      },
    });
    const serverErr = await captureRejection(
      embedChunks(
        makeChunks(["z-0", "z-1"]),
        serverError,
        makeConfig({ batchSize: 2, concurrency: 1 }),
      ),
    );
    expect(serverErr.code).toBe("EMBEDDING_FAILED");
    expect(serverErr.retryable).toBe(true);
    expect(serverError.calls.map((call) => call.length)).toEqual([2]); // 5xx 不拆批
    expect(serverErr.details?.status).toBe(500);
  });

  it("provider 抛非 AppError 时包为 EMBEDDING_FAILED（消息含批号，不含原始异常文本）", async () => {
    const provider = makeStub({
      embedDocuments: async () => {
        throw new Error("boom: secret chunk body");
      },
    });

    const err = await captureRejection(
      embedChunks(
        makeChunks(["敏感正文甲"]),
        provider,
        makeConfig({ batchSize: 2, concurrency: 1 }),
      ),
    );

    expect(err).toBeInstanceOf(AppError);
    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("批 #1");
    expect(err.message).toContain("首个 chunkIndex=0");
    expect(err.message).not.toContain("boom");
    expect(err.message).not.toContain("敏感正文甲");
    expect(err.details?.batchIndex).toBe(0);
    expect(err.details?.firstChunkIndex).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// 与 MockEmbeddingProvider 的集成
// ---------------------------------------------------------------------------

describe("embedChunks × MockEmbeddingProvider 集成", () => {
  it("按配置批量/并发完成，返回 16 维归一化向量且保留 chunk 对应关系", async () => {
    const config = loadConfig({
      LLM_PROVIDER: "mock",
      EMBEDDING_PROVIDER: "mock",
      MOCK_EMBEDDING_DIMENSIONS: "16",
      EMBEDDING_BATCH_SIZE: "2",
      EMBEDDING_CONCURRENCY: "2",
    });
    const provider = new MockEmbeddingProvider(config);
    expect(provider.dimensions()).toBe(16);

    const texts = [
      "年假政策说明：员工每年享有带薪年假，需提前申请。",
      "服务器机房的温度应保持在二十摄氏度左右。",
      "报销需要提供发票。",
      "公司食堂午餐时间为十二点。",
      "年假期间也可以提交报销申请。",
    ];
    const chunks = makeChunks(texts);
    const out = await embedChunks(chunks, provider, config);

    expect(out).toHaveLength(texts.length);
    out.forEach((item, i) => {
      expect(item.chunkIndex).toBe(i);
      expect(item.text).toBe(texts[i]);
      expect(item.vector).toHaveLength(16);
      expect(item.vector.every((value) => Number.isFinite(value))).toBe(true);
      expect(item.vector.some((value) => value !== 0)).toBe(true);
      const norm = Math.sqrt(item.vector.reduce((sum, value) => sum + value * value, 0));
      expect(norm).toBeCloseTo(1, 10);
    });

    const query = await provider.embedQuery("年假政策是什么？");
    const simRelevant = cosineSimilarity(query, out[0].vector);
    const simUnrelated = cosineSimilarity(query, out[1].vector);
    expect(simRelevant).toBeGreaterThan(simUnrelated);
    expect(simRelevant).toBeGreaterThan(0.2);
  });
});
