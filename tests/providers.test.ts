/**
 * Provider 层单元测试（不访问外网）：
 * - 使用本地 node:http 临时服务器验证 OpenAI 兼容 chat / embeddings 的请求体、解析、错误映射、
 *   超时、有限重试与退化行为；
 * - 验证 mock embedding 的确定性/归一化/相似度，mock LLM 的 rewrite/hyde/answer/repair/generic；
 * - 验证工厂与构造参数校验。
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, type AppConfig } from "@/lib/config";
import { AppError } from "@/lib/domain/errors";
import type { ChatMessage } from "@/lib/domain/types";
import {
  MockEmbeddingProvider,
  MockLlmProvider,
  OpenAICompatibleEmbeddingProvider,
  OpenAICompatibleLlmProvider,
  createEmbeddingProvider,
  createLlmProvider,
} from "@/lib/providers";
import {
  computeRetryDelayMs,
  postJsonWithRetry,
  resolveHttpTransport,
} from "@/lib/providers/http";
import { cosineSimilarity } from "@/lib/retrieval/math";

// 测试期间压掉 info/warn 日志；结束后恢复，避免污染其他测试的 LOG_LEVEL。
const ORIGINAL_LOG_LEVEL = process.env.LOG_LEVEL;
process.env.LOG_LEVEL = "error";

const RETRY_ENV_KEYS = ["PROVIDER_RETRY_BASE_MS", "PROVIDER_RETRY_MAX_DELAY_MS"] as const;
const originalRetryEnv = new Map<string, string | undefined>(
  RETRY_ENV_KEYS.map((key) => [key, process.env[key]]),
);

function restoreRetryEnv(): void {
  for (const key of RETRY_ENV_KEYS) {
    const value = originalRetryEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

// ---------------------------------------------------------------------------
// 本地临时 HTTP 服务器
// ---------------------------------------------------------------------------

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: any;
  rawBody: string;
}

interface ServerReply {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
  /** 不写响应，等待客户端超时/取消。 */
  neverRespond?: boolean;
  delayMs?: number;
}

type HandlerReply = ServerReply | void;
type TestHandler = (req: RecordedRequest, index: number) => HandlerReply | Promise<HandlerReply>;

interface TestServer {
  baseUrl: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

const activeServers: TestServer[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function startServer(handler: TestHandler): Promise<TestServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = rawBody === "" ? undefined : JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
      const record: RecordedRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body,
        rawBody,
      };
      requests.push(record);

      let reply: HandlerReply;
      try {
        reply = await handler(record, requests.length - 1);
      } catch {
        if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "test_handler_error" } }));
        return;
      }
      if (!reply || reply.neverRespond) return;
      if (reply.delayMs) await sleep(reply.delayMs);
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(reply.status ?? 200, {
        "content-type": "application/json",
        ...(reply.headers ?? {}),
      });
      res.end(
        reply.rawBody !== undefined ? reply.rawBody : JSON.stringify(reply.body ?? {}),
      );
    })();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address() as AddressInfo;
  const testServer: TestServer = {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
  activeServers.push(testServer);
  return testServer;
}

async function disposeServer(testServer: TestServer): Promise<void> {
  const index = activeServers.indexOf(testServer);
  if (index >= 0) activeServers.splice(index, 1);
  await testServer.close();
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) await server.close().catch(() => undefined);
  }
  restoreRetryEnv();
});

// ---------------------------------------------------------------------------
// 配置与错误辅助
// ---------------------------------------------------------------------------

function mockConfig(env: Record<string, string | undefined> = {}): AppConfig {
  return loadConfig({
    LLM_PROVIDER: "mock",
    EMBEDDING_PROVIDER: "mock",
    ...env,
  });
}

interface ConfigOverrides {
  llm?: Partial<AppConfig["llm"]>;
  embedding?: Partial<AppConfig["embedding"]>;
}

function openAiConfig(
  server: TestServer,
  env: Record<string, string | undefined> = {},
  overrides: ConfigOverrides = {},
): AppConfig {
  const config = loadConfig({
    LLM_PROVIDER: "openai-compatible",
    LLM_API_KEY: "test-llm-secret-key",
    LLM_MODEL: "test-llm-model",
    LLM_BASE_URL: server.baseUrl,
    LLM_MAX_RETRIES: "0",
    EMBEDDING_PROVIDER: "openai-compatible",
    EMBEDDING_API_KEY: "test-embedding-secret-key",
    EMBEDDING_MODEL: "test-embedding-model",
    EMBEDDING_BASE_URL: server.baseUrl,
    EMBEDDING_MAX_RETRIES: "0",
    ...env,
  });
  return {
    ...config,
    llm: { ...config.llm, ...(overrides.llm ?? {}) },
    embedding: { ...config.embedding, ...(overrides.embedding ?? {}) },
  };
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

function captureThrow(fn: () => unknown): AppError {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error("预期函数抛出 AppError，但它没有抛错。");
}

const CHAT_MESSAGES: ChatMessage[] = [
  { role: "system", content: "你是一个测试助手。" },
  { role: "user", content: "你好" },
];

const chatSuccess = (content: string): ServerReply => ({
  body: { choices: [{ message: { role: "assistant", content } }] },
});

// ---------------------------------------------------------------------------
// OpenAI 兼容 LLM
// ---------------------------------------------------------------------------

describe("OpenAICompatibleLlmProvider", () => {
  it("向 /chat/completions 发送配置的请求体并原样返回 content（含 JSON 围栏）", async () => {
    const rawContent = '```json\n{"answer":"你好","citedChunkIds":[]}\n```';
    const server = await startServer(() => chatSuccess(rawContent));
    const config = openAiConfig(server, {
      LLM_TEMPERATURE: "0.3",
      LLM_MAX_OUTPUT_TOKENS: "512",
    });
    const provider = new OpenAICompatibleLlmProvider(config);

    const result = await provider.complete(CHAT_MESSAGES);

    expect(result).toBe(rawContent);
    expect(provider.modelId()).toBe("test-llm-model");
    expect(provider.isMock()).toBe(false);
    expect(server.requests).toHaveLength(1);
    const req = server.requests[0];
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/chat/completions");
    expect(String(req.headers["content-type"])).toContain("application/json");
    expect(req.headers.authorization).toBe("Bearer test-llm-secret-key");
    expect(req.body).toEqual({
      model: "test-llm-model",
      messages: CHAT_MESSAGES,
      temperature: 0.3,
      max_tokens: 512,
    });
    expect(req.body).not.toHaveProperty("response_format");
  });

  it("options.json 才带 response_format；temperature/maxTokens 可逐次覆盖", async () => {
    const server = await startServer(() => chatSuccess("{}"));
    const provider = new OpenAICompatibleLlmProvider(openAiConfig(server));

    await provider.complete(CHAT_MESSAGES, {
      json: true,
      temperature: 0.9,
      maxTokens: 64,
    });

    expect(server.requests).toHaveLength(1);
    const body = server.requests[0].body;
    expect(body.response_format).toEqual({ type: "json_object" });
    expect(body.temperature).toBe(0.9);
    expect(body.max_tokens).toBe(64);
    expect(body.model).toBe("test-llm-model");
    expect(body.messages).toEqual(CHAT_MESSAGES);
  });

  it("content 为空/缺失/choices 缺失视为 ANSWER_GENERATION_FAILED，且不重试", async () => {
    const server = await startServer((_req, index) => {
      if (index === 0) return chatSuccess("   ");
      if (index === 1) return { body: { choices: [] } };
      return { body: { choices: [{ message: { role: "assistant" } }] } };
    });
    const config = openAiConfig(server, { LLM_MAX_RETRIES: "2" });
    const provider = new OpenAICompatibleLlmProvider(config);

    for (let i = 0; i < 3; i += 1) {
      const err = await captureRejection(provider.complete(CHAT_MESSAGES));
      expect(err).toBeInstanceOf(AppError);
      expect(err.code).toBe("ANSWER_GENERATION_FAILED");
      expect(err.retryable).toBe(false);
    }
    expect(server.requests).toHaveLength(3);
  });

  it("429 后按指数退避 + 注入抖动重试并成功", async () => {
    const server = await startServer((_req, index) => {
      if (index < 2) return { status: 429, body: { error: { code: "rate_limit_exceeded" } } };
      return chatSuccess("恢复后的回答");
    });
    const config = openAiConfig(server, { LLM_MAX_RETRIES: "3" });
    const sleeps: number[] = [];
    const provider = new OpenAICompatibleLlmProvider(config, {
      retryOptions: {
        baseDelayMs: 100,
        maxDelayMs: 5000,
        random: () => 1,
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      },
    });

    const result = await provider.complete(CHAT_MESSAGES);

    expect(result).toBe("恢复后的回答");
    expect(server.requests).toHaveLength(3);
    expect(sleeps).toEqual([100, 200]);
  });

  it("退避计算：指数增长、封顶 5000ms、随机抖动落在 50%~100%", () => {
    expect(computeRetryDelayMs(1, 400, 5000, () => 1)).toBe(400);
    expect(computeRetryDelayMs(2, 400, 5000, () => 1)).toBe(800);
    expect(computeRetryDelayMs(3, 400, 5000, () => 1)).toBe(1600);
    expect(computeRetryDelayMs(10, 400, 5000, () => 1)).toBe(5000);
    expect(computeRetryDelayMs(1, 400, 5000, () => 0)).toBe(200);
    expect(computeRetryDelayMs(2, 400, 5000, () => 0.5)).toBe(600);
  });

  it("PROVIDER_RETRY_BASE_MS 环境变量可缩短真实重试等待（测试后恢复）", async () => {
    const server = await startServer((_req, index) => {
      if (index === 0) return { status: 429, body: {} };
      return chatSuccess("env-retry-ok");
    });
    process.env.PROVIDER_RETRY_BASE_MS = "2";
    try {
      const provider = new OpenAICompatibleLlmProvider(
        openAiConfig(server, { LLM_MAX_RETRIES: "1" }),
      );
      const startedAt = Date.now();
      const result = await provider.complete(CHAT_MESSAGES);
      expect(result).toBe("env-retry-ok");
      expect(server.requests).toHaveLength(2);
      // 默认 400ms 基数下这一步会明显更慢；env=2ms 后应在毫秒级完成。
      expect(Date.now() - startedAt).toBeLessThan(1000);
    } finally {
      restoreRetryEnv();
    }
  });

  it("401/403 不重试，映射 MODEL_AUTH_FAILED 且错误消息不含密钥/baseUrl/上游正文", async () => {
    for (const status of [401, 403]) {
      const server = await startServer(() => ({
        status,
        body: {
          error: {
            code: "invalid_api_key",
            message: "Incorrect API key provided: test-llm-secret-key upstream-secret-body",
          },
        },
      }));
      const provider = new OpenAICompatibleLlmProvider(
        openAiConfig(server, { LLM_MAX_RETRIES: "2" }),
      );

      const err = await captureRejection(provider.complete(CHAT_MESSAGES));

      expect(err.code).toBe("MODEL_AUTH_FAILED");
      expect(err.retryable).toBe(false);
      expect(server.requests).toHaveLength(1);
      expect(err.message).not.toContain("test-llm-secret-key");
      expect(err.message).not.toContain(server.baseUrl);
      expect(err.message).not.toContain("upstream-secret-body");
      expect(err.message).not.toContain("Incorrect API key");
      expect(err.details?.status).toBe(status);
      expect(err.details?.upstreamCode).toBe("invalid_api_key");
    }
  });

  it("5xx 重试到 maxRetries 用尽后抛可重试 ANSWER_GENERATION_FAILED", async () => {
    const server = await startServer(() => ({
      status: 500,
      body: { error: { code: "server_error", message: "upstream-secret-body" } },
    }));
    const sleeps: number[] = [];
    const provider = new OpenAICompatibleLlmProvider(
      openAiConfig(server, { LLM_MAX_RETRIES: "2" }),
      {
        retryOptions: {
          baseDelayMs: 10,
          maxDelayMs: 5000,
          random: () => 1,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      },
    );

    const err = await captureRejection(provider.complete(CHAT_MESSAGES));

    expect(err.code).toBe("ANSWER_GENERATION_FAILED");
    expect(err.retryable).toBe(true);
    expect(server.requests).toHaveLength(3);
    expect(sleeps).toEqual([10, 20]);
    expect(err.message).not.toContain("upstream-secret-body");
    expect(err.details?.status).toBe(500);
    expect(err.details?.upstreamCode).toBe("server_error");
  });

  it("429 用尽 → MODEL_RATE_LIMITED；其他 4xx → 非重试 ANSWER_GENERATION_FAILED", async () => {
    const limited = await startServer(() => ({ status: 429, body: {} }));
    const limitedProvider = new OpenAICompatibleLlmProvider(
      openAiConfig(limited, { LLM_MAX_RETRIES: "1" }),
      { retryOptions: { baseDelayMs: 0 } },
    );
    const limitedErr = await captureRejection(limitedProvider.complete(CHAT_MESSAGES));
    expect(limitedErr.code).toBe("MODEL_RATE_LIMITED");
    expect(limitedErr.retryable).toBe(true);
    expect(limited.requests).toHaveLength(2);

    const badRequest = await startServer(() => ({ status: 400, body: {} }));
    const badProvider = new OpenAICompatibleLlmProvider(
      openAiConfig(badRequest, { LLM_MAX_RETRIES: "2" }),
    );
    const badErr = await captureRejection(badProvider.complete(CHAT_MESSAGES));
    expect(badErr.code).toBe("ANSWER_GENERATION_FAILED");
    expect(badErr.retryable).toBe(false);
    expect(badRequest.requests).toHaveLength(1);
    expect(badErr.details?.status).toBe(400);
  });

  it("每次尝试独立超时：超时映射 MODEL_TIMEOUT（可重试）并按 maxRetries 重试", async () => {
    const server = await startServer(() => ({ neverRespond: true }));
    const config = openAiConfig(
      server,
      { LLM_MAX_RETRIES: "1" },
      { llm: { timeoutMs: 60 } },
    );
    const provider = new OpenAICompatibleLlmProvider(config, {
      retryOptions: { sleep: async () => undefined, random: () => 1, baseDelayMs: 0 },
    });

    const startedAt = Date.now();
    const err = await captureRejection(provider.complete(CHAT_MESSAGES));
    const elapsed = Date.now() - startedAt;

    expect(err.code).toBe("MODEL_TIMEOUT");
    expect(err.retryable).toBe(true);
    expect(err.details?.timeoutMs).toBe(60);
    expect(server.requests).toHaveLength(2);
    // 两次各 60ms 独立计时（而不是整体 60ms 后立刻失败），允许调度误差。
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(3000);
  });

  it("网络错误映射 MODEL_TIMEOUT（可重试），不泄露 baseUrl/key", async () => {
    const server = await startServer(() => ({ body: {} }));
    const config = openAiConfig(server);
    await disposeServer(server);

    const provider = new OpenAICompatibleLlmProvider(config);
    const err = await captureRejection(provider.complete(CHAT_MESSAGES));

    expect(err.code).toBe("MODEL_TIMEOUT");
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain(config.llm.baseUrl);
    expect(err.message).not.toContain("test-llm-secret-key");
    expect(err.details?.networkErrorCode).toBeTruthy();
  });

  it("构造时校验 baseUrl/model/apiKey，且允许 baseUrl 尾斜杠", async () => {
    const server = await startServer(() => chatSuccess("ok"));
    const base = openAiConfig(server);

    for (const mutation of [
      { baseUrl: "not a url" },
      { baseUrl: "ftp://example.com/v1" },
      { baseUrl: "" },
      { model: "   " },
      { apiKey: "" },
    ]) {
      const config = openAiConfig(server);
      config.llm = { ...config.llm, ...mutation };
      const err = captureThrow(() => new OpenAICompatibleLlmProvider(config));
      expect(err.code).toBe("INVALID_CONFIG");
    }
    expect(server.requests).toHaveLength(0);

    // 尾斜杠会被去掉，不产生双斜杠。
    const withSlash = await openAiConfig(server, {
      LLM_BASE_URL: `${server.baseUrl}/`,
    });
    const provider = new OpenAICompatibleLlmProvider(withSlash);
    await provider.complete(CHAT_MESSAGES);
    expect(server.requests[0].url).toBe("/v1/chat/completions");
    expect(base.llm.baseUrl).toBe(server.baseUrl);

    const embedding = openAiConfig(server);
    embedding.embedding = { ...embedding.embedding, baseUrl: "gopher://bad" };
    const embedErr = captureThrow(() => new OpenAICompatibleEmbeddingProvider(embedding));
    expect(embedErr.code).toBe("INVALID_CONFIG");
  });
});

// ---------------------------------------------------------------------------
// OpenAI 兼容 Embedding
// ---------------------------------------------------------------------------

describe("OpenAICompatibleEmbeddingProvider", () => {
  it("向 /embeddings 发送 model/input/dimensions，按 index 排序返回向量；embedQuery 走单条输入", async () => {
    const server = await startServer((req) => {
      const body = req.body as { input: string[] };
      if (body.input.length === 1) {
        return { body: { data: [{ index: 0, embedding: [0, 0, 1] }] } };
      }
      return {
        body: {
          data: [
            { index: 1, embedding: [0, 1, 0] },
            { index: 0, embedding: [1, 0, 0] },
          ],
        },
      };
    });
    const config = openAiConfig(server, { EMBEDDING_DIMENSIONS: "3" });
    const provider = new OpenAICompatibleEmbeddingProvider(config);

    expect(provider.modelId()).toBe("test-embedding-model");
    expect(provider.dimensions()).toBe(3);
    expect(provider.isMock()).toBe(false);

    const vectors = await provider.embedDocuments(["文本甲", "文本乙"]);

    expect(vectors).toEqual([
      [1, 0, 0],
      [0, 1, 0],
    ]);
    expect(server.requests).toHaveLength(1);
    const req = server.requests[0];
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/v1/embeddings");
    expect(String(req.headers["content-type"])).toContain("application/json");
    expect(req.headers.authorization).toBe("Bearer test-embedding-secret-key");
    expect(req.body).toEqual({
      model: "test-embedding-model",
      input: ["文本甲", "文本乙"],
      dimensions: 3,
    });

    const queryVector = await provider.embedQuery("问题");
    expect(queryVector).toEqual([0, 0, 1]);
    expect(server.requests).toHaveLength(2);
    expect(server.requests[1].body).toEqual({
      model: "test-embedding-model",
      input: ["问题"],
      dimensions: 3,
    });

    // 空输入不请求上游。
    expect(await provider.embedDocuments([])).toEqual([]);
    expect(server.requests).toHaveLength(2);
  });

  it("未配置 dimensions 时请求体不带 dimensions，dimensions() 返回 undefined", async () => {
    const server = await startServer(() => ({
      body: {
        data: [
          { index: 0, embedding: [1, 0] },
          { index: 1, embedding: [0, 1] },
        ],
      },
    }));
    const config = openAiConfig(server);
    const provider = new OpenAICompatibleEmbeddingProvider(config);

    expect(provider.dimensions()).toBeUndefined();
    const vectors = await provider.embedDocuments(["a", "b"]);
    expect(vectors).toEqual([
      [1, 0],
      [0, 1],
    ]);
    expect(server.requests[0].body).toEqual({
      model: "test-embedding-model",
      input: ["a", "b"],
    });
    expect(server.requests[0].body).not.toHaveProperty("dimensions");
  });

  it("embedding 429 重试后成功；5xx 用尽 → 可重试 EMBEDDING_FAILED", async () => {
    const retryServer = await startServer((_req, index) => {
      if (index === 0) return { status: 429, body: {} };
      return { body: { data: [{ index: 0, embedding: [1, 0] }] } };
    });
    const sleeps: number[] = [];
    const retryProvider = new OpenAICompatibleEmbeddingProvider(
      openAiConfig(retryServer, { EMBEDDING_MAX_RETRIES: "2" }),
      {
        retryOptions: {
          baseDelayMs: 20,
          random: () => 1,
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      },
    );

    expect(await retryProvider.embedDocuments(["a"])).toEqual([[1, 0]]);
    expect(retryServer.requests).toHaveLength(2);
    expect(sleeps).toEqual([20]);

    const failingServer = await startServer(() => ({
      status: 503,
      body: { error: { code: "service_unavailable" } },
    }));
    const failingProvider = new OpenAICompatibleEmbeddingProvider(
      openAiConfig(failingServer, { EMBEDDING_MAX_RETRIES: "1" }),
      { retryOptions: { baseDelayMs: 0 } },
    );
    const err = await captureRejection(failingProvider.embedDocuments(["a"]));
    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(true);
    expect(failingServer.requests).toHaveLength(2);
    expect(err.details?.status).toBe(503);
  });

  it("embedding 401 → MODEL_AUTH_FAILED，不重试", async () => {
    const server = await startServer(() => ({
      status: 401,
      body: { error: { code: "invalid_api_key", message: "secret body" } },
    }));
    const provider = new OpenAICompatibleEmbeddingProvider(
      openAiConfig(server, { EMBEDDING_MAX_RETRIES: "2" }),
    );

    const err = await captureRejection(provider.embedDocuments(["不应泄露的文本"]));

    expect(err.code).toBe("MODEL_AUTH_FAILED");
    expect(err.retryable).toBe(false);
    expect(server.requests).toHaveLength(1);
    expect(err.message).not.toContain("test-embedding-secret-key");
    expect(err.message).not.toContain("secret body");
    expect(err.details?.status).toBe(401);
  });

  it("返回数量与输入数量不一致 → EMBEDDING_FAILED（不重试、消息无正文）", async () => {
    const server = await startServer(() => ({
      body: { data: [{ index: 0, embedding: [1, 0] }] },
    }));
    const provider = new OpenAICompatibleEmbeddingProvider(
      openAiConfig(server, { EMBEDDING_MAX_RETRIES: "2", EMBEDDING_DIMENSIONS: "2" }),
    );

    const err = await captureRejection(
      provider.embedDocuments(["秘密文本甲", "秘密文本乙"]),
    );

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    expect(server.requests).toHaveLength(1);
    expect(err.message).toContain("1");
    expect(err.message).toContain("2");
    expect(err.message).not.toContain("秘密文本");
    expect(err.details?.reason).toBe("count_mismatch");
    expect(err.details?.expectedCount).toBe(2);
    expect(err.details?.receivedCount).toBe(1);
  });

  it("配置的 dimensions 不匹配 → EMBEDDING_FAILED", async () => {
    const server = await startServer(() => ({
      body: {
        data: [
          { index: 0, embedding: [1, 0] },
          { index: 1, embedding: [0, 1] },
        ],
      },
    }));
    const provider = new OpenAICompatibleEmbeddingProvider(
      openAiConfig(server, { EMBEDDING_DIMENSIONS: "3", EMBEDDING_MAX_RETRIES: "2" }),
    );

    const err = await captureRejection(provider.embedDocuments(["不应泄露", "的另一段"]));

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    expect(server.requests).toHaveLength(1);
    expect(err.message).toContain("维度");
    expect(err.message).toContain("3");
    expect(err.message).toContain("2");
    expect(err.message).not.toContain("不应泄露");
  });

  it("未配置 dimensions 时，同一次响应内向量维度不一致也会失败", async () => {
    const server = await startServer(() => ({
      body: {
        data: [
          { index: 0, embedding: [1, 0] },
          { index: 1, embedding: [1, 0, 0] },
        ],
      },
    }));
    const provider = new OpenAICompatibleEmbeddingProvider(
      openAiConfig(server, { EMBEDDING_MAX_RETRIES: "0" }),
    );

    const err = await captureRejection(provider.embedDocuments(["a", "b"]));

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(false);
    expect(err.message).toContain("维度");
    expect(server.requests).toHaveLength(1);
  });

  it("零向量 / 非有限值 / 非数组 embedding → EMBEDDING_FAILED", async () => {
    const cases: Array<{ name: string; embedding: unknown }> = [
      { name: "zero", embedding: [0, 0, 0] },
      { name: "non-finite", embedding: [1, null, 0] },
      { name: "non-array", embedding: "not-an-array" },
    ];
    for (const testCase of cases) {
      const server = await startServer(() => ({
        body: { data: [{ index: 0, embedding: testCase.embedding }] },
      }));
      const provider = new OpenAICompatibleEmbeddingProvider(
        openAiConfig(server, { EMBEDDING_DIMENSIONS: "3", EMBEDDING_MAX_RETRIES: "2" }),
      );
      const err = await captureRejection(provider.embedDocuments(["不应泄露的文本"]));
      expect(err.code, testCase.name).toBe("EMBEDDING_FAILED");
      expect(err.retryable, testCase.name).toBe(false);
      expect(server.requests, testCase.name).toHaveLength(1);
      expect(err.message, testCase.name).not.toContain("不应泄露的文本");
    }
  });

  it("重复 index → EMBEDDING_FAILED；完全无 index 时按返回顺序处理", async () => {
    const dupServer = await startServer(() => ({
      body: {
        data: [
          { index: 0, embedding: [1, 0] },
          { index: 0, embedding: [0, 1] },
        ],
      },
    }));
    const dupProvider = new OpenAICompatibleEmbeddingProvider(openAiConfig(dupServer));
    const dupErr = await captureRejection(dupProvider.embedDocuments(["a", "b"]));
    expect(dupErr.code).toBe("EMBEDDING_FAILED");
    expect(dupErr.message).toContain("index");

    const noIndexServer = await startServer(() => ({
      body: {
        data: [{ embedding: [1, 0] }, { embedding: [0, 1] }],
      },
    }));
    const noIndexProvider = new OpenAICompatibleEmbeddingProvider(
      openAiConfig(noIndexServer),
    );
    expect(await noIndexProvider.embedDocuments(["a", "b"])).toEqual([
      [1, 0],
      [0, 1],
    ]);
  });

  it("embedding 超时 → MODEL_TIMEOUT（可重试），每次尝试重新计时", async () => {
    const server = await startServer(() => ({ neverRespond: true }));
    const provider = new OpenAICompatibleEmbeddingProvider(
      openAiConfig(
        server,
        { EMBEDDING_MAX_RETRIES: "1" },
        { embedding: { timeoutMs: 60 } },
      ),
      { retryOptions: { sleep: async () => undefined, random: () => 1, baseDelayMs: 0 } },
    );

    const err = await captureRejection(provider.embedDocuments(["a"]));

    expect(err.code).toBe("MODEL_TIMEOUT");
    expect(err.retryable).toBe(true);
    expect(server.requests).toHaveLength(2);
  });

  it("embedding 网络错误 → 可重试 EMBEDDING_FAILED（不泄露 baseUrl/key）", async () => {
    const server = await startServer(() => ({ body: {} }));
    const config = openAiConfig(server);
    await disposeServer(server);

    const provider = new OpenAICompatibleEmbeddingProvider(config);
    const err = await captureRejection(provider.embedDocuments(["a"]));

    expect(err.code).toBe("EMBEDDING_FAILED");
    expect(err.retryable).toBe(true);
    expect(err.message).not.toContain(config.embedding.baseUrl);
    expect(err.message).not.toContain("test-embedding-secret-key");
    expect(err.details?.networkErrorCode).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// HTTP 传输层：外部 AbortSignal
// ---------------------------------------------------------------------------

describe("http transport（可选外部 AbortSignal）", () => {
  it("已取消/进行中取消的 signal 都映射 MODEL_TIMEOUT 且不继续重试", async () => {
    let fetchCalls = 0;
    const fakeFetch = ((_input: unknown, init?: RequestInit): Promise<Response> => {
      fetchCalls += 1;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch;

    const transport = resolveHttpTransport({
      fetchImpl: fakeFetch,
      retryOptions: { baseDelayMs: 1, sleep: async () => undefined, random: () => 0.5 },
    });
    const makeRequest = (signal: AbortSignal) => ({
      kind: "llm" as const,
      url: "http://127.0.0.1:9/v1/chat/completions",
      apiKey: "k",
      body: { model: "m", messages: [] },
      model: "m",
      timeoutMs: 5000,
      maxRetries: 2,
      signal,
    });

    const controller = new AbortController();
    const pending = postJsonWithRetry(makeRequest(controller.signal), transport);
    setTimeout(() => controller.abort(), 10);
    const abortedErr = await captureRejection(pending);
    expect(abortedErr.code).toBe("MODEL_TIMEOUT");
    expect(abortedErr.retryable).toBe(true);
    expect(fetchCalls).toBe(1);

    const preAborted = new AbortController();
    preAborted.abort();
    const preErr = await captureRejection(
      postJsonWithRetry(makeRequest(preAborted.signal), transport),
    );
    expect(preErr.code).toBe("MODEL_TIMEOUT");
    expect(fetchCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Mock embedding
// ---------------------------------------------------------------------------

describe("MockEmbeddingProvider", () => {
  it("确定性、L2 归一化、有限非零，且 embedQuery 与 embedDocuments 同算法", async () => {
    const config = mockConfig();
    const provider = new MockEmbeddingProvider(config);
    expect(provider.isMock()).toBe(true);
    expect(provider.modelId()).toBe(config.embedding.model);
    expect(provider.dimensions()).toBe(384);

    const text = "员工每年享有带薪年假，需提前申请。";
    const a = await provider.embedQuery(text);
    const b = await provider.embedQuery(text);
    const [fromDocs] = await provider.embedDocuments([text]);

    expect(a).toEqual(b);
    expect(a).toEqual(fromDocs);
    expect(a).toHaveLength(384);
    expect(a.every((value) => Number.isFinite(value))).toBe(true);
    const norm = Math.sqrt(a.reduce((sum, value) => sum + value * value, 0));
    expect(norm).toBeCloseTo(1, 10);
    expect(a.some((value) => value !== 0)).toBe(true);

    const other = await provider.embedQuery("服务器机房的温度应保持在二十摄氏度左右。");
    expect(other).not.toEqual(a);
    expect(other.every((value) => Number.isFinite(value))).toBe(true);
  });

  it("空文本/无词项文本回退到确定性非零基础向量", async () => {
    const provider = new MockEmbeddingProvider(mockConfig());
    const empty = await provider.embedQuery("");
    const again = await provider.embedQuery("");

    expect(empty).toEqual(again);
    expect(empty).toHaveLength(384);
    expect(empty.every((value) => Number.isFinite(value))).toBe(true);
    expect(empty.some((value) => value !== 0)).toBe(true);
    expect(
      Math.sqrt(empty.reduce((sum, value) => sum + value * value, 0)),
    ).toBeCloseTo(1, 10);

    const punctuation = await provider.embedQuery("……！！！");
    expect(punctuation).toHaveLength(384);
    expect(punctuation.some((value) => value !== 0)).toBe(true);
  });

  it("共享词项的文本余弦相似度显著高于无关文本", async () => {
    const provider = new MockEmbeddingProvider(mockConfig());
    const query = await provider.embedQuery("年假政策是什么？");
    const [relevant] = await provider.embedDocuments([
      "年假政策说明：员工每年享有带薪年假，需提前申请。",
    ]);
    const [unrelated] = await provider.embedDocuments([
      "服务器机房的温度应保持在二十摄氏度左右。",
    ]);

    const simRelevant = cosineSimilarity(query, relevant);
    const simUnrelated = cosineSimilarity(query, unrelated);

    expect(simRelevant).toBeGreaterThan(0.25);
    expect(simRelevant).toBeGreaterThan(simUnrelated + 0.15);
    expect(simUnrelated).toBeLessThan(0.25);
  });

  it("遵循配置的维度：MOCK_EMBEDDING_DIMENSIONS 与 EMBEDDING_DIMENSIONS 覆盖", async () => {
    const mockDimsConfig = mockConfig({ MOCK_EMBEDDING_DIMENSIONS: "24" });
    const mockDimsProvider = new MockEmbeddingProvider(mockDimsConfig);
    expect(mockDimsProvider.dimensions()).toBe(24);
    expect(await mockDimsProvider.embedQuery("测试")).toHaveLength(24);

    const overrideConfig = mockConfig({
      MOCK_EMBEDDING_DIMENSIONS: "24",
      EMBEDDING_DIMENSIONS: "12",
      EMBEDDING_MODEL: "mock-hash-embedding-v1",
    });
    const overrideProvider = new MockEmbeddingProvider(overrideConfig);
    expect(overrideProvider.dimensions()).toBe(12);
    expect(overrideProvider.modelId()).toBe("mock-hash-embedding-v1");
    expect(await overrideProvider.embedQuery("测试")).toHaveLength(12);
  });
});

// ---------------------------------------------------------------------------
// Mock LLM
// ---------------------------------------------------------------------------

const MOCK_EVIDENCE = [
  {
    citationId: "C1",
    chunkId: "chk_leave",
    filename: "leave.md",
    text: "年假政策说明：员工每年享有带薪年假，需提前申请。入职满一年后享受。",
  },
  {
    citationId: "C2",
    chunkId: "chk_expense",
    filename: "expense.md",
    text: "报销需要提供发票，年假期间也可以提交报销申请。",
  },
  {
    citationId: "C3",
    chunkId: "chk_server",
    filename: "server.md",
    text: "服务器机房的温度应保持在二十摄氏度左右。",
  },
];

function citationMarkers(answer: string): string[] {
  return [...answer.matchAll(/\[([^\]]+)\]/g)].map((match) => match[1]);
}

describe("MockLlmProvider", () => {
  it("rewrite：有历史时把上一轮 user 问题与当前问题拼接，shouldUseHistory=true", async () => {
    const provider = new MockLlmProvider(mockConfig());
    expect(provider.isMock()).toBe(true);
    expect(provider.modelId()).toBe(mockConfig().llm.model);

    const history: ChatMessage[] = [
      { role: "user", content: "  上一轮：SSD 硬盘的结构是什么？  " },
      { role: "assistant", content: "这是助手回答，不应参与拼接。" },
    ];
    const raw = await provider.complete([{ role: "system", content: "rewrite prompt" }], {
      task: "rewrite",
      json: true,
      context: { question: "它的读取通常使用什么技术？", history },
    });

    expect(JSON.parse(raw)).toEqual({
      rewrittenQuery: "上一轮：SSD 硬盘的结构是什么？ 它的读取通常使用什么技术？",
      shouldUseHistory: true,
    });
    expect(JSON.parse(raw).rewrittenQuery).not.toBe("它的读取通常使用什么技术？");

    // 重复调用结果一致（确定性）；空 messages 也仅依赖 context。
    const again = await provider.complete([], {
      task: "rewrite",
      context: { question: "它的读取通常使用什么技术？", history },
    });
    expect(again).toBe(raw);
  });

  it("rewrite：无历史或历史 user 与当前问题相同 → 原样返回，shouldUseHistory=false", async () => {
    const provider = new MockLlmProvider(mockConfig());

    const noHistory = await provider.complete([], {
      task: "rewrite",
      context: { question: "年假政策是什么？", history: [] },
    });
    expect(JSON.parse(noHistory)).toEqual({
      rewrittenQuery: "年假政策是什么？",
      shouldUseHistory: false,
    });

    const assistantOnly = await provider.complete([], {
      task: "rewrite",
      context: {
        question: "年假政策是什么？",
        history: [{ role: "assistant", content: "只有助手消息，不构成历史 user 问题。" }],
      },
    });
    expect(JSON.parse(assistantOnly)).toEqual({
      rewrittenQuery: "年假政策是什么？",
      shouldUseHistory: false,
    });

    const sameQuestion = await provider.complete([], {
      task: "rewrite",
      context: {
        question: "年假政策是什么？",
        history: [
          { role: "user", content: " 年假政策是什么？ " },
          { role: "assistant", content: "员工每年享有带薪年假。" },
        ],
      },
    });
    expect(JSON.parse(sameQuestion)).toEqual({
      rewrittenQuery: "年假政策是什么？",
      shouldUseHistory: false,
    });
  });

  it("rewrite：context.question 缺失时取最后一条 user message；context.history 优先于 messages 兜底", async () => {
    const provider = new MockLlmProvider(mockConfig());
    const messages: ChatMessage[] = [
      { role: "system", content: "system" },
      { role: "user", content: "这是历史问题" },
      { role: "assistant", content: "这是历史回答" },
      { role: "user", content: "最后一条用户消息" },
    ];

    // 未提供 context.history：从 messages 兜底解析历史 + 最后一条 user 作为当前问题。
    const fromMessages = await provider.complete(messages, { task: "rewrite" });
    expect(JSON.parse(fromMessages)).toEqual({
      rewrittenQuery: "这是历史问题 最后一条用户消息",
      shouldUseHistory: true,
    });

    // context.history 优先（即使 messages 里有不同的历史）。
    const withContextHistory = await provider.complete(messages, {
      task: "rewrite",
      context: {
        question: "最后一条用户消息",
        history: [{ role: "user", content: "来自 context 的上一轮问题" }],
      },
    });
    expect(JSON.parse(withContextHistory)).toEqual({
      rewrittenQuery: "来自 context 的上一轮问题 最后一条用户消息",
      shouldUseHistory: true,
    });

    // context.history 显式为空数组 → 不回退 messages。
    const explicitEmpty = await provider.complete(messages, {
      task: "rewrite",
      context: { question: "最后一条用户消息", history: [] },
    });
    expect(JSON.parse(explicitEmpty)).toEqual({
      rewrittenQuery: "最后一条用户消息",
      shouldUseHistory: false,
    });

    // task 也可来自 context.task；单条 user message 没有历史。
    const viaContextTask = await provider.complete([{ role: "user", content: "当前问题" }], {
      context: { task: "rewrite", question: "当前问题", history: [] },
    });
    expect(JSON.parse(viaContextTask)).toEqual({
      rewrittenQuery: "当前问题",
      shouldUseHistory: false,
    });
  });

  it("hyde：返回非空、≤2000 字符的假设性说明（含问题，不伪造具体数字）", async () => {
    const provider = new MockLlmProvider(mockConfig());
    const raw = await provider.complete([], {
      task: "hyde",
      context: { question: "年假政策是什么？" },
    });

    expect(typeof raw).toBe("string");
    expect(raw.length).toBeGreaterThan(0);
    expect(raw).toContain("年假政策是什么？");
    expect(Array.from(raw).length).toBeLessThanOrEqual(2000);
    expect(raw).not.toContain("[C1]");
    expect(await provider.complete([], { task: "hyde", context: { question: "年假政策是什么？" } })).toBe(raw);

    const longQuestion = "请说明".repeat(1000);
    const longRaw = await provider.complete([], {
      task: "hyde",
      context: { question: longQuestion },
    });
    expect(Array.from(longRaw).length).toBeLessThanOrEqual(2000);
    expect(longRaw.length).toBeGreaterThan(0);
  });

  it("answer：从 evidence 摘录并只引用 evidence 内的 citationId / chunkId", async () => {
    const provider = new MockLlmProvider(mockConfig());
    const raw = await provider.complete([{ role: "user", content: "问题 prompt" }], {
      task: "answer",
      json: true,
      context: { question: "年假政策是什么？", evidence: MOCK_EVIDENCE },
    });
    const parsed = JSON.parse(raw) as {
      answer: string;
      citedChunkIds: string[];
      citedCitationIds: string[];
    };

    expect(parsed.answer).toContain("[C1]");
    expect(parsed.citedChunkIds).toEqual(["chk_leave", "chk_expense"]);
    expect(parsed.citedCitationIds).toEqual(["C1", "C2"]);
    expect(parsed.answer).toContain("年假政策说明");
    // 相关性守卫把无关的 C3 过滤掉。
    expect(parsed.answer).not.toContain("[C3]");
    expect(parsed.answer).not.toContain("服务器机房");

    // 正文里出现的引用标记只能来自 evidence 内的合法 citationId。
    const validCitationIds = new Set(MOCK_EVIDENCE.map((item) => item.citationId));
    const validChunkIds = new Set(MOCK_EVIDENCE.map((item) => item.chunkId));
    expect(citationMarkers(parsed.answer).length).toBeGreaterThan(0);
    for (const marker of citationMarkers(parsed.answer)) {
      expect(validCitationIds.has(marker)).toBe(true);
    }
    for (const chunkId of parsed.citedChunkIds) {
      expect(validChunkIds.has(chunkId)).toBe(true);
    }

    // 重复调用确定。
    const again = await provider.complete([], {
      task: "answer",
      json: true,
      context: { question: "年假政策是什么？", evidence: MOCK_EVIDENCE },
    });
    expect(again).toBe(raw);
  });

  it("answer：无 evidence 或无相关 evidence 时返回固定的“未找到”JSON", async () => {
    const provider = new MockLlmProvider(mockConfig());
    const expected = { answer: "当前资料中未找到相关内容。", citedChunkIds: [] };

    const noEvidence = await provider.complete([], {
      task: "answer",
      context: { question: "年假政策是什么？" },
    });
    expect(JSON.parse(noEvidence)).toEqual(expected);

    // 相关性守卫：无关问题即使有 evidence 也不引用。
    const irrelevant = await provider.complete([], {
      task: "answer",
      context: { question: "如何做法式马卡龙", evidence: MOCK_EVIDENCE },
    });
    expect(JSON.parse(irrelevant)).toEqual(expected);

    const irrelevantRepair = await provider.complete([], {
      task: "repair",
      context: {
        question: "如何做法式马卡龙",
        evidence: MOCK_EVIDENCE,
        invalidCitationIds: ["C9"],
      },
    });
    expect(JSON.parse(irrelevantRepair)).toEqual(expected);
  });

  it("answer/repair：invalidCitationIds 中的项不会被引用，仍只从 evidence 的合法项中选取", async () => {
    const provider = new MockLlmProvider(mockConfig());

    const repairRaw = await provider.complete([], {
      task: "repair",
      json: true,
      context: {
        question: "年假政策是什么？",
        evidence: MOCK_EVIDENCE,
        invalidCitationIds: ["C2", "C9"],
      },
    });
    const parsed = JSON.parse(repairRaw) as {
      answer: string;
      citedChunkIds: string[];
      citedCitationIds: string[];
    };

    expect(parsed.citedCitationIds).toEqual(["C1"]);
    expect(parsed.citedChunkIds).toEqual(["chk_leave"]);
    expect(parsed.answer).toContain("[C1]");
    expect(parsed.answer).not.toContain("[C2]");
    expect(parsed.answer).not.toContain("[C9]");
    expect(parsed.answer).not.toContain("报销");

    // 即使 invalidCitationIds 为空，也只引用 evidence 中且与问题相关的项。
    const answerRaw = await provider.complete([], {
      task: "answer",
      context: { question: "年假政策是什么？", evidence: MOCK_EVIDENCE },
    });
    const answerParsed = JSON.parse(answerRaw) as { citedCitationIds: string[] };
    expect(answerParsed.citedCitationIds.every((id) => ["C1", "C2"].includes(id))).toBe(true);
  });

  it("evidence 原文中的 [Cx] 标记不会被带进回答，避免伪造引用", async () => {
    const provider = new MockLlmProvider(mockConfig());
    const raw = await provider.complete([], {
      task: "answer",
      context: {
        question: "年假政策是什么？",
        evidence: [
          {
            citationId: "C1",
            chunkId: "chk_leave",
            filename: "leave.md",
            text: "年假政策说明：员工每年享有带薪年假[ C9 ]，需提前申请。",
          },
        ],
      },
    });
    const parsed = JSON.parse(raw) as { answer: string; citedCitationIds: string[] };
    expect(parsed.citedCitationIds).toEqual(["C1"]);
    expect(citationMarkers(parsed.answer)).toEqual(["C1"]);
    expect(parsed.answer).not.toContain("[C9]");
    expect(parsed.answer).not.toContain("[ C9 ]");
  });

  it("generic：输出明确标注 mock；json 模式返回合法 JSON", async () => {
    const provider = new MockLlmProvider(mockConfig());
    const raw = await provider.complete([{ role: "user", content: "随便聊聊" }]);
    expect(raw).toContain("mock");
    expect(raw).toContain("（mock 演示输出）");

    const jsonRaw = await provider.complete([], { task: "generic", json: true });
    const parsed = JSON.parse(jsonRaw) as { answer: string; citedChunkIds: string[] };
    expect(parsed.answer).toContain("mock");
    expect(parsed.citedChunkIds).toEqual([]);

    const unknownTask = await provider.complete([], {
      task: "something-else" as never,
      json: true,
    });
    expect(JSON.parse(unknownTask)).toMatchObject({ citedChunkIds: [] });
  });
});

// ---------------------------------------------------------------------------
// 工厂
// ---------------------------------------------------------------------------

describe("provider 工厂", () => {
  it("mock 配置返回对应 Mock 实现，isMock() 为 true", () => {
    const config = mockConfig();
    const embedding = createEmbeddingProvider(config);
    const llm = createLlmProvider(config);

    expect(embedding).toBeInstanceOf(MockEmbeddingProvider);
    expect(embedding?.isMock()).toBe(true);
    expect(llm).toBeInstanceOf(MockLlmProvider);
    expect(llm?.isMock()).toBe(true);
  });

  it("未配置（configured=false 或 provider=none）返回 null", () => {
    const unconfigured = loadConfig({});
    expect(unconfigured.embedding.configured).toBe(false);
    expect(unconfigured.llm.configured).toBe(false);
    expect(createEmbeddingProvider(unconfigured)).toBeNull();
    expect(createLlmProvider(unconfigured)).toBeNull();

    const config = mockConfig();
    config.embedding = { ...config.embedding, configured: false };
    config.llm = { ...config.llm, configured: false };
    expect(createEmbeddingProvider(config)).toBeNull();
    expect(createLlmProvider(config)).toBeNull();

    const noneConfig = mockConfig();
    noneConfig.embedding = { ...noneConfig.embedding, provider: "none" };
    noneConfig.llm = { ...noneConfig.llm, provider: "none" };
    expect(createEmbeddingProvider(noneConfig)).toBeNull();
    expect(createLlmProvider(noneConfig)).toBeNull();
  });

  it("openai-compatible 配置返回 OpenAICompatible 实现", async () => {
    const server = await startServer(() => ({ body: {} }));
    const config = openAiConfig(server);

    expect(createEmbeddingProvider(config)).toBeInstanceOf(OpenAICompatibleEmbeddingProvider);
    expect(createLlmProvider(config)).toBeInstanceOf(OpenAICompatibleLlmProvider);
  });

  it("未知 provider 类型抛 INVALID_CONFIG", () => {
    const embeddingConfig = mockConfig();
    embeddingConfig.embedding = {
      ...embeddingConfig.embedding,
      provider: "mystery" as never,
    };
    const embeddingErr = captureThrow(() => createEmbeddingProvider(embeddingConfig));
    expect(embeddingErr.code).toBe("INVALID_CONFIG");

    const llmConfig = mockConfig();
    llmConfig.llm = { ...llmConfig.llm, provider: "mystery" as never };
    const llmErr = captureThrow(() => createLlmProvider(llmConfig));
    expect(llmErr.code).toBe("INVALID_CONFIG");
  });
});

// 恢复全局 LOG_LEVEL（本文件使用独立 fork，不影响其他测试文件）。
afterEach(() => {
  process.env.LOG_LEVEL = "error";
});

process.on("exit", () => {
  if (ORIGINAL_LOG_LEVEL === undefined) delete process.env.LOG_LEVEL;
  else process.env.LOG_LEVEL = ORIGINAL_LOG_LEVEL;
  restoreRetryEnv();
});
