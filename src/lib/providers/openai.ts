/**
 * OpenAI 兼容的 LLM / Embedding provider。
 *
 * - LLM: POST {baseUrl}/chat/completions，原样返回 choices[0].message.content（不解析 ```json 围栏）。
 * - Embedding: POST {baseUrl}/embeddings，按 index 排序并校验数量、维度、有限值与非零。
 * - 超时、有限重试、错误映射、脱敏日志全部集中在 http.ts；这里只负责请求体构造与响应校验。
 */
import type { AppConfig } from "@/lib/config";
import { AppError, isAppError } from "@/lib/domain/errors";
import type { ChatMessage } from "@/lib/domain/types";
import { validateEmbedding } from "@/lib/retrieval/math";
import {
  postJsonWithRetry,
  resolveHttpTransport,
  type HttpTransport,
  type ProviderHttpOptions,
} from "./http";
import type {
  EmbeddingProvider,
  LlmCompletionOptions,
  LlmProvider,
} from "./types";

const DEFAULT_LLM_TIMEOUT_MS = 60_000;
const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidConfig(message: string): AppError {
  return new AppError("INVALID_CONFIG", message, { httpStatus: 500 });
}

/** 校验并返回去掉尾部斜杠的 baseUrl；错误消息中不出现完整 URL。 */
function normalizeBaseUrl(rawBaseUrl: string, label: string): string {
  const trimmed = typeof rawBaseUrl === "string" ? rawBaseUrl.trim() : "";
  if (trimmed === "") {
    throw invalidConfig(`${label} 服务地址未配置：请将 baseUrl 设置为 http(s) URL。`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalidConfig(
      `${label} 服务地址无效：必须是 http:// 或 https:// 开头的 URL。`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalidConfig(
      `${label} 服务地址协议不受支持：仅支持 http:// 或 https://。`,
    );
  }
  if (parsed.hostname === "") {
    throw invalidConfig(`${label} 服务地址无效：缺少主机名。`);
  }
  return trimmed.replace(/\/+$/, "");
}

function requireNonEmpty(value: string, message: string): void {
  if (typeof value !== "string" || value.trim() === "") throw invalidConfig(message);
}

function resolvePositiveTimeout(
  primary: number | undefined,
  fallback: number,
  hardDefault: number,
): number {
  for (const candidate of [primary, fallback]) {
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate > 0) {
      return Math.floor(candidate);
    }
  }
  return hardDefault;
}

/**
 * 解析 chat/completions 响应。空 content、缺失 choices、非字符串 content 都视为错误；
 * 不做 trim——JSON 围栏（```json ... ```）原样返回，由上层解析器处理。
 */
function parseChatContent(data: unknown): string {
  const choices = isRecord(data) ? data.choices : undefined;
  if (!Array.isArray(choices) || choices.length === 0) {
    throw new AppError("ANSWER_GENERATION_FAILED", "LLM 服务返回的响应缺少 choices。", {
      retryable: false,
      details: { endpoint: "llm", reason: "missing_choices" },
    });
  }
  const first = choices[0];
  const message = isRecord(first) ? first.message : undefined;
  const content = isRecord(message) ? message.content : undefined;
  if (typeof content !== "string" || content.trim().length === 0) {
    throw new AppError("ANSWER_GENERATION_FAILED", "LLM 服务返回了空内容。", {
      retryable: false,
      details: { endpoint: "llm", reason: "empty_content" },
    });
  }
  return content;
}

function invalidEmbeddingResponse(
  message: string,
  details: Record<string, unknown> = {},
): AppError {
  return new AppError("EMBEDDING_FAILED", message, {
    // 2xx 响应但数量/维度/数值不合法：属于 provider 契约异常，不做无效重试。
    retryable: false,
    details: { endpoint: "embedding", ...details },
  });
}

/**
 * 校验 embedding 响应：数量与输入一致、按 index 排序、每个向量有限非零、维度一致。
 * 任何问题抛 AppError("EMBEDDING_FAILED")；消息只含数量/维度等元数据，不含输入文本。
 */
export function parseEmbeddingResponse(
  data: unknown,
  expectedCount: number,
  expectedDimensions?: number,
): number[][] {
  if (!isRecord(data)) {
    throw invalidEmbeddingResponse("Embedding 服务返回的响应格式无效。", {
      reason: "invalid_response",
    });
  }
  const rawData = data.data;
  if (!Array.isArray(rawData)) {
    throw invalidEmbeddingResponse("Embedding 服务返回的响应缺少 data 数组。", {
      reason: "invalid_response",
    });
  }
  if (rawData.length !== expectedCount) {
    throw invalidEmbeddingResponse(
      `Embedding 服务返回了 ${rawData.length} 条向量，期望 ${expectedCount} 条。`,
      { reason: "count_mismatch", expectedCount, receivedCount: rawData.length },
    );
  }

  // 按 index 排序。若所有条目都没有 index（部分兼容实现），按返回顺序处理；
  // 只有一部分有 index 则视为契约异常，避免静默错配向量与输入。
  const entries = rawData.map((item, position) => ({
    item,
    position,
    hasIndex: isRecord(item) && item.index !== undefined,
    index: isRecord(item) ? item.index : undefined,
  }));
  const anyHasIndex = entries.some((entry) => entry.hasIndex);

  let ordered: unknown[];
  if (anyHasIndex) {
    for (const entry of entries) {
      if (
        typeof entry.index !== "number" ||
        !Number.isInteger(entry.index) ||
        entry.index < 0 ||
        entry.index >= rawData.length
      ) {
        throw invalidEmbeddingResponse("Embedding 服务返回的 index 缺失或无效。", {
          reason: "invalid_index",
          position: entry.position,
        });
      }
    }
    const seen = new Set<number>();
    for (const entry of entries) {
      const index = entry.index as number;
      if (seen.has(index)) {
        throw invalidEmbeddingResponse("Embedding 服务返回了重复的 index。", {
          reason: "duplicate_index",
          index,
        });
      }
      seen.add(index);
    }
    ordered = [...entries]
      .sort((a, b) => (a.index as number) - (b.index as number))
      .map((entry) => entry.item);
  } else {
    ordered = rawData;
  }

  let inferredDims = expectedDimensions;
  const vectors: number[][] = [];
  for (let i = 0; i < ordered.length; i += 1) {
    const item = ordered[i];
    const rawVector = isRecord(item) ? item.embedding : undefined;
    if (!Array.isArray(rawVector)) {
      throw invalidEmbeddingResponse(
        `Embedding 服务返回的第 ${i + 1} 条 embedding 不是数值数组。`,
        { reason: "invalid_vector", vectorIndex: i },
      );
    }
    try {
      const validated =
        inferredDims === undefined
          ? validateEmbedding(rawVector)
          : validateEmbedding(rawVector, inferredDims);
      if (inferredDims === undefined) inferredDims = validated.length;
      vectors.push(validated);
    } catch (error) {
      const reason = isAppError(error) ? error.message : "向量校验失败。";
      throw invalidEmbeddingResponse(
        `Embedding 服务返回的第 ${i + 1} 条向量校验失败：${reason}`,
        { reason: "invalid_vector", vectorIndex: i },
      );
    }
  }
  return vectors;
}

/** OpenAI 兼容 Chat Completions provider。 */
export class OpenAICompatibleLlmProvider implements LlmProvider {
  private readonly config: AppConfig;
  private readonly endpoint: string;
  private readonly transport: HttpTransport;

  constructor(config: AppConfig, httpOptions: ProviderHttpOptions = {}) {
    this.config = config;
    const baseUrl = normalizeBaseUrl(config.llm.baseUrl, "LLM");
    requireNonEmpty(
      config.llm.apiKey,
      "LLM API 密钥未配置：请在页面右上角「API 设置」填写 API Key。",
    );
    requireNonEmpty(
      config.llm.model,
      "LLM 模型名称未配置：请在页面右上角「API 设置」填写模型名。",
    );
    this.endpoint = `${baseUrl}/chat/completions`;
    this.transport = resolveHttpTransport(httpOptions);
  }

  modelId(): string {
    return this.config.llm.model;
  }

  isMock(): boolean {
    return false;
  }

  async complete(
    messages: ChatMessage[],
    options: LlmCompletionOptions = {},
  ): Promise<string> {
    const body: Record<string, unknown> = {
      model: this.config.llm.model,
      messages: messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
      temperature: options.temperature ?? this.config.llm.temperature,
      max_tokens: options.maxTokens ?? this.config.llm.maxOutputTokens,
    };
    if (options.json) {
      body.response_format = { type: "json_object" };
    }

    const { data } = await postJsonWithRetry(
      {
        kind: "llm",
        url: this.endpoint,
        apiKey: this.config.llm.apiKey,
        body,
        model: this.config.llm.model,
        timeoutMs: resolvePositiveTimeout(
          options.timeoutMs,
          this.config.llm.timeoutMs,
          DEFAULT_LLM_TIMEOUT_MS,
        ),
        maxRetries: this.config.llm.maxRetries,
      },
      this.transport,
    );
    return parseChatContent(data);
  }
}

/** OpenAI 兼容 Embeddings provider。 */
export class OpenAICompatibleEmbeddingProvider implements EmbeddingProvider {
  private readonly config: AppConfig;
  private readonly endpoint: string;
  private readonly transport: HttpTransport;

  constructor(config: AppConfig, httpOptions: ProviderHttpOptions = {}) {
    this.config = config;
    const baseUrl = normalizeBaseUrl(config.embedding.baseUrl, "Embedding");
    requireNonEmpty(
      config.embedding.apiKey,
      "Embedding API 密钥未配置：请在页面右上角「API 设置」填写 API Key。",
    );
    requireNonEmpty(
      config.embedding.model,
      "Embedding 模型名称未配置：请在页面右上角「API 设置」填写模型名。",
    );
    this.endpoint = `${baseUrl}/embeddings`;
    this.transport = resolveHttpTransport(httpOptions);
  }

  modelId(): string {
    return this.config.embedding.model;
  }

  dimensions(): number | undefined {
    return this.config.embedding.dimensions;
  }

  isMock(): boolean {
    return false;
  }

  async embedDocuments(texts: string[]): Promise<number[][]> {
    if (!Array.isArray(texts)) {
      throw new AppError("INVALID_REQUEST", "embedDocuments 需要字符串数组。", {
        retryable: false,
      });
    }
    if (texts.length === 0) return [];

    const body: Record<string, unknown> = {
      model: this.config.embedding.model,
      input: texts,
    };
    if (this.config.embedding.dimensions !== undefined) {
      body.dimensions = this.config.embedding.dimensions;
    }

    const { data } = await postJsonWithRetry(
      {
        kind: "embedding",
        url: this.endpoint,
        apiKey: this.config.embedding.apiKey,
        body,
        model: this.config.embedding.model,
        timeoutMs: resolvePositiveTimeout(
          undefined,
          this.config.embedding.timeoutMs,
          DEFAULT_EMBEDDING_TIMEOUT_MS,
        ),
        maxRetries: this.config.embedding.maxRetries,
      },
      this.transport,
    );
    return parseEmbeddingResponse(
      data,
      texts.length,
      this.config.embedding.dimensions,
    );
  }

  async embedQuery(text: string): Promise<number[]> {
    const vectors = await this.embedDocuments([text]);
    return vectors[0];
  }
}
