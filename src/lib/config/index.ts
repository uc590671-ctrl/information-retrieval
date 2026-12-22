import path from "node:path";
import { SEARCH_LIMITS, type RetrievalModeLiteral } from "./limits";
import {
  AppError,
  ERROR_MESSAGES,
  type ErrorCode,
  type AppErrorInit,
} from "@/lib/domain/errors";
import type { ModelStatus, ProviderStatus } from "@/lib/domain/types";

export type EnvRecord = Record<string, string | undefined>;

export type ProviderKind = "openai-compatible" | "mock" | "none";

export interface EmbeddingConfig {
  provider: ProviderKind;
  configured: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  dimensions?: number;
  batchSize: number;
  concurrency: number;
  timeoutMs: number;
  maxRetries: number;
}

export interface LlmConfig {
  provider: ProviderKind;
  configured: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  maxOutputTokens: number;
  temperature: number;
}

export interface AppConfig {
  dataDir: string;
  uploadsDir: string;
  dbPath: string;
  maxUploadBytes: number;
  allowedExtensions: string[];
  chunk: {
    maxTokens: number;
    overlapTokens: number;
    tokenizerName: string;
  };
  retrieval: {
    defaultTopK: number;
    maxTopK: number;
    candidateK: number;
    cacheTtlSeconds: number;
    bm25K1: number;
    bm25B: number;
    rrfK: number;
    rrfWeightBm25: number;
    rrfWeightDense: number;
    minDenseScore: number | null;
    bm25StopwordsEnabled: boolean;
  };
  rewrite: {
    historyMessages: number;
    historyTokenBudget: number;
    maxOutputTokens: number;
    maxQueryChars: number;
  };
  rag: {
    evidenceTokenBudget: number;
    modeEvidenceTokenBudgets: Record<RetrievalModeLiteral, number>;
    hydeMaxOutputTokens: number;
    maxAnswerChars: number;
    maxCompletionTokens: number;
    temperature: number;
  };
  embedding: EmbeddingConfig;
  llm: LlmConfig;
  mock: {
    embeddingDimensions: number;
  };
  logging: {
    level: "debug" | "info" | "warn" | "error";
    tracesEnabled: boolean;
  };
  worker: {
    pollIntervalMs: number;
  };
  api: {
    jsonBodyMaxBytes: number;
    multipartOverheadBytes: number;
  };
  /** 加载期发现的提醒（非致命）。 */
  warnings: string[];
}

function readString(env: EnvRecord, ...names: string[]): string | undefined {
  for (const name of names) {
    const value = env[name];
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function configError(message: string): AppError {
  return new AppError("INVALID_CONFIG", `配置错误：${message}`, { httpStatus: 500 });
}

function readNumber(
  env: EnvRecord,
  name: string,
  fallback: number,
  opts: { min?: number; max?: number; integer?: boolean } = {},
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw configError(`${name} 必须是有限数字，当前为 "${raw}"`);
  }
  if (opts.integer && !Number.isInteger(value)) {
    throw configError(`${name} 必须是整数，当前为 "${raw}"`);
  }
  if (opts.min !== undefined && value < opts.min) {
    throw configError(`${name} 不能小于 ${opts.min}，当前为 ${value}`);
  }
  if (opts.max !== undefined && value > opts.max) {
    throw configError(`${name} 不能大于 ${opts.max}，当前为 ${value}`);
  }
  return value;
}

function readBool(env: EnvRecord, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw configError(`${name} 必须是 true/false 或 1/0，当前为 "${raw}"`);
}

function readProviderKind(env: EnvRecord, name: string): ProviderKind | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "mock") return "mock";
  if (normalized === "none" || normalized === "off" || normalized === "disabled") return "none";
  if (
    normalized === "openai-compatible" ||
    normalized === "openai_compatible" ||
    normalized === "openai" ||
    normalized === "compatible"
  ) {
    return "openai-compatible";
  }
  throw configError(`${name} 只能是 openai-compatible、mock 或 none，当前为 "${raw}"`);
}

interface ResolvedProvider {
  kind: ProviderKind;
  configured: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
}

function resolveProvider(
  env: EnvRecord,
  prefix: "LLM" | "EMBEDDING",
): ResolvedProvider {
  const explicitKind = readProviderKind(env, `${prefix}_PROVIDER`);
  const fallbackBaseUrl =
    prefix === "LLM"
      ? readString(env, "LLM_BASE_URL", "OPENAI_BASE_URL") ?? "https://api.openai.com/v1"
      : readString(env, "EMBEDDING_BASE_URL", "OPENAI_BASE_URL") ?? "https://api.openai.com/v1";
  const apiKey =
    prefix === "LLM"
      ? readString(env, "LLM_API_KEY", "OPENAI_API_KEY") ?? ""
      : readString(env, "EMBEDDING_API_KEY", "OPENAI_API_KEY") ?? "";
  const model =
    prefix === "LLM"
      ? readString(env, "LLM_MODEL") ?? ""
      : readString(env, "EMBEDDING_MODEL") ?? "";

  const kind: ProviderKind =
    explicitKind ?? (apiKey !== "" && model !== "" ? "openai-compatible" : "none");

  if (kind === "mock") {
    return {
      kind,
      configured: true,
      baseUrl: "mock://local",
      apiKey: "",
      model:
        model ||
        (prefix === "EMBEDDING" ? "mock-hash-embedding-v1" : "mock-demo-llm-v1"),
    };
  }
  // 非 mock 的 endpoint 必须是合法 http(s) URL（尽早暴露配置错误，而不是等到调用 provider）。
  let baseUrl: string;
  try {
    const parsed = new URL(fallbackBaseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
    baseUrl = fallbackBaseUrl.replace(/\/+$/, "");
  } catch {
    throw configError(
      `${prefix}_BASE_URL 必须是合法的 http(s) URL（可用 ${prefix}_BASE_URL 或 OPENAI_BASE_URL 设置）。`,
    );
  }

  if (kind === "none") {
    return { kind, configured: false, baseUrl, apiKey, model };
  }
  // openai-compatible：必须同时有 key 与模型名，否则视为未配置（不返回伪造结果）。
  const configured = apiKey !== "" && model !== "";
  return { kind, configured, baseUrl, apiKey, model };
}

/**
 * 读取并校验环境变量。集中定义默认值和范围；迁移自默认值优先。
 * 非法配置直接抛 AppError("INVALID_CONFIG")，不会静默使用半截参数。
 */
export function loadConfig(env: EnvRecord = process.env): AppConfig {
  const warnings: string[] = [];

  const cwd = process.cwd();
  const rawDataDir = readString(env, "DATA_DIR") ?? "data";
  const dataDir = path.isAbsolute(rawDataDir)
    ? rawDataDir
    : path.resolve(/* turbopackIgnore: true */ cwd, rawDataDir);
  const uploadsDir = path.join(dataDir, "uploads");
  const dbPath = path.join(dataDir, "app.db");

  const maxUploadMb = readNumber(env, "MAX_UPLOAD_MB", 20, {
    min: 1,
    max: 200,
  });
  const maxUploadBytes = Math.min(
    Math.round(maxUploadMb * 1024 * 1024),
    SEARCH_LIMITS.upload.maxBytesLimit,
  );

  const maxTokens = readNumber(
    env,
    "CHUNK_MAX_TOKENS",
    SEARCH_LIMITS.chunk.maxTokensDefault,
    { min: SEARCH_LIMITS.chunk.maxTokensMin, max: SEARCH_LIMITS.chunk.maxTokensMax, integer: true },
  );
  const overlapTokens = readNumber(
    env,
    "CHUNK_OVERLAP_TOKENS",
    SEARCH_LIMITS.chunk.overlapTokensDefault,
    { min: 0, max: maxTokens - 1, integer: true },
  );
  if (overlapTokens > Math.floor(maxTokens * SEARCH_LIMITS.chunk.overlapMaxRatio)) {
    throw configError(
      `CHUNK_OVERLAP_TOKENS (${overlapTokens}) 过大：必须严格小于 CHUNK_MAX_TOKENS (${maxTokens}) 且不超过其一半。`,
    );
  }

  const defaultTopK = readNumber(
    env,
    "RETRIEVAL_DEFAULT_TOP_K",
    SEARCH_LIMITS.topK.default,
    { min: SEARCH_LIMITS.topK.min, max: SEARCH_LIMITS.topK.max, integer: true },
  );
  const maxTopK = readNumber(
    env,
    "RETRIEVAL_MAX_TOP_K",
    SEARCH_LIMITS.topK.max,
    { min: defaultTopK, max: SEARCH_LIMITS.topK.max, integer: true },
  );
  const candidateK = readNumber(
    env,
    "RETRIEVAL_CANDIDATE_K",
    SEARCH_LIMITS.candidateK.default,
    { min: SEARCH_LIMITS.candidateK.min, max: SEARCH_LIMITS.candidateK.max, integer: true },
  );
  if (candidateK < maxTopK && env.RETRIEVAL_CANDIDATE_K !== undefined) {
    // 仅在用户显式设置时严格检查，避免旧默认 maxTopK 改动导致不可启动。
    warnings.push(
      `RETRIEVAL_CANDIDATE_K (${candidateK}) 小于 RETRIEVAL_MAX_TOP_K (${maxTopK})；超过候选数的 topK 请求会被裁剪到候选数。`,
    );
  }
  const bm25K1 = readNumber(env, "BM25_K1", SEARCH_LIMITS.bm25.k1Default, {
    min: SEARCH_LIMITS.bm25.k1Min,
    max: SEARCH_LIMITS.bm25.k1Max,
  });
  const bm25B = readNumber(env, "BM25_B", SEARCH_LIMITS.bm25.bDefault, {
    min: SEARCH_LIMITS.bm25.bMin,
    max: SEARCH_LIMITS.bm25.bMax,
  });
  const rrfK = readNumber(env, "RRF_K", SEARCH_LIMITS.rrfK.default, {
    min: SEARCH_LIMITS.rrfK.min,
    max: SEARCH_LIMITS.rrfK.max,
    integer: true,
  });
  const rrfWeightBm25 = readNumber(
    env,
    "RRF_WEIGHT_BM25",
    SEARCH_LIMITS.rrfWeight.default,
    { min: SEARCH_LIMITS.rrfWeight.min, max: SEARCH_LIMITS.rrfWeight.max },
  );
  const rrfWeightDense = readNumber(
    env,
    "RRF_WEIGHT_DENSE",
    SEARCH_LIMITS.rrfWeight.default,
    { min: SEARCH_LIMITS.rrfWeight.min, max: SEARCH_LIMITS.rrfWeight.max },
  );
  if (rrfWeightBm25 === 0 && rrfWeightDense === 0) {
    throw configError("RRF_WEIGHT_BM25 与 RRF_WEIGHT_DENSE 不能同时为 0");
  }

  const minDenseRaw = env.MIN_DENSE_SCORE;
  let minDenseScore: number | null = null;
  if (minDenseRaw !== undefined && minDenseRaw.trim() !== "") {
    const parsed = Number(minDenseRaw);
    if (!Number.isFinite(parsed) || parsed < -1 || parsed > 1) {
      throw configError(`MIN_DENSE_SCORE 必须在 [-1, 1] 内（cosine 阈值），当前为 "${minDenseRaw}"`);
    }
    minDenseScore = parsed;
  }

  const historyMessages = readNumber(
    env,
    "REWRITE_HISTORY_MESSAGES",
    SEARCH_LIMITS.rewriteHistoryMessages.default,
    { min: 0, max: SEARCH_LIMITS.rewriteHistoryMessages.max, integer: true },
  );
  const historyTokenBudget = readNumber(
    env,
    "REWRITE_HISTORY_TOKEN_BUDGET",
    SEARCH_LIMITS.rewriteHistoryTokenBudget.default,
    { min: SEARCH_LIMITS.rewriteHistoryTokenBudget.min, max: SEARCH_LIMITS.rewriteHistoryTokenBudget.max, integer: true },
  );
  const evidenceTokenBudget = readNumber(
    env,
    "EVIDENCE_TOKEN_BUDGET",
    SEARCH_LIMITS.evidenceTokenBudget.default,
    { min: SEARCH_LIMITS.evidenceTokenBudget.min, max: SEARCH_LIMITS.evidenceTokenBudget.max, integer: true },
  );
  const modeEvidenceTokenBudgets: Record<RetrievalModeLiteral, number> = {
    bm25: readNumber(
      env,
      "BM25_EVIDENCE_TOKEN_BUDGET",
      evidenceTokenBudget,
      { min: SEARCH_LIMITS.evidenceTokenBudget.min, max: SEARCH_LIMITS.evidenceTokenBudget.max, integer: true },
    ),
    dense: readNumber(
      env,
      "DENSE_EVIDENCE_TOKEN_BUDGET",
      evidenceTokenBudget,
      { min: SEARCH_LIMITS.evidenceTokenBudget.min, max: SEARCH_LIMITS.evidenceTokenBudget.max, integer: true },
    ),
    hybrid: readNumber(
      env,
      "HYBRID_EVIDENCE_TOKEN_BUDGET",
      evidenceTokenBudget,
      { min: SEARCH_LIMITS.evidenceTokenBudget.min, max: SEARCH_LIMITS.evidenceTokenBudget.max, integer: true },
    ),
    hyde: readNumber(
      env,
      "HYDE_EVIDENCE_TOKEN_BUDGET",
      evidenceTokenBudget,
      { min: SEARCH_LIMITS.evidenceTokenBudget.min, max: SEARCH_LIMITS.evidenceTokenBudget.max, integer: true },
    ),
  };
  const hydeMaxOutputTokens = readNumber(
    env,
    "HYDE_MAX_OUTPUT_TOKENS",
    SEARCH_LIMITS.hydeMaxOutputTokens.default,
    { min: SEARCH_LIMITS.hydeMaxOutputTokens.min, max: SEARCH_LIMITS.hydeMaxOutputTokens.max, integer: true },
  );
  const rewriteMaxOutputTokens = readNumber(
    env,
    "REWRITE_MAX_OUTPUT_TOKENS",
    SEARCH_LIMITS.rewriteMaxOutputTokens.default,
    { min: SEARCH_LIMITS.rewriteMaxOutputTokens.min, max: SEARCH_LIMITS.rewriteMaxOutputTokens.max, integer: true },
  );

  const embeddingResolved = resolveProvider(env, "EMBEDDING");
  const llmResolved = resolveProvider(env, "LLM");

  if (embeddingResolved.kind === "openai-compatible" && !embeddingResolved.configured) {
    warnings.push("Embedding 服务未配置：需要同时设置 EMBEDDING_API_KEY 与 EMBEDDING_MODEL。");
  }
  if (llmResolved.kind === "openai-compatible" && !llmResolved.configured) {
    warnings.push("LLM 服务未配置：需要同时设置 LLM_API_KEY 与 LLM_MODEL。");
  }

  const mockDims = readNumber(env, "MOCK_EMBEDDING_DIMENSIONS", 384, {
    min: 8,
    max: 4096,
    integer: true,
  });
  const embeddingDimsRaw = env.EMBEDDING_DIMENSIONS;
  let embeddingDimensions: number | undefined;
  if (embeddingDimsRaw !== undefined && embeddingDimsRaw.trim() !== "") {
    embeddingDimensions = readNumber(env, "EMBEDDING_DIMENSIONS", 0, {
      min: 1,
      max: 8192,
      integer: true,
    });
  }

  const embedding: EmbeddingConfig = {
    provider: embeddingResolved.configured ? embeddingResolved.kind : "none",
    configured: embeddingResolved.configured,
    baseUrl: embeddingResolved.baseUrl,
    apiKey: embeddingResolved.apiKey,
    model: embeddingResolved.model || (embeddingResolved.kind === "mock" ? "mock-hash-embedding-v1" : ""),
    dimensions:
      embeddingResolved.kind === "mock"
        ? embeddingDimensions ?? mockDims
        : embeddingDimensions,
    batchSize: readNumber(
      env,
      "EMBEDDING_BATCH_SIZE",
      SEARCH_LIMITS.embedding.batchSizeDefault,
      { min: SEARCH_LIMITS.embedding.batchSizeMin, max: SEARCH_LIMITS.embedding.batchSizeMax, integer: true },
    ),
    concurrency: readNumber(env, "EMBEDDING_CONCURRENCY", SEARCH_LIMITS.embedding.concurrencyDefault, {
      min: 1,
      max: SEARCH_LIMITS.embedding.concurrencyMax,
      integer: true,
    }),
    timeoutMs: readNumber(env, "EMBEDDING_TIMEOUT_MS", 30000, { min: 1000, max: 600000, integer: true }),
    maxRetries: readNumber(env, "EMBEDDING_MAX_RETRIES", 3, { min: 0, max: 8, integer: true }),
  };

  const llm: LlmConfig = {
    provider: llmResolved.configured ? llmResolved.kind : "none",
    configured: llmResolved.configured,
    baseUrl: llmResolved.baseUrl,
    apiKey: llmResolved.apiKey,
    model: llmResolved.model || (llmResolved.kind === "mock" ? "mock-demo-llm-v1" : ""),
    timeoutMs: readNumber(env, "LLM_TIMEOUT_MS", 60000, { min: 1000, max: 600000, integer: true }),
    maxRetries: readNumber(env, "LLM_MAX_RETRIES", 2, { min: 0, max: 8, integer: true }),
    maxOutputTokens: readNumber(env, "LLM_MAX_OUTPUT_TOKENS", 1200, { min: 128, max: 8000, integer: true }),
    temperature: readNumber(env, "LLM_TEMPERATURE", 0.1, { min: 0, max: 2 }),
  };

  const logLevelRaw = (readString(env, "LOG_LEVEL") ?? "info").toLowerCase();
  if (!["debug", "info", "warn", "error"].includes(logLevelRaw)) {
    throw configError(`LOG_LEVEL 只能是 debug/info/warn/error，当前为 "${logLevelRaw}"`);
  }

  const config: AppConfig = {
    dataDir,
    uploadsDir,
    dbPath,
    maxUploadBytes,
    allowedExtensions: [...SEARCH_LIMITS.upload.allowedExtensions],
    chunk: {
      maxTokens,
      overlapTokens,
      tokenizerName: "gpt-o200k",
    },
    retrieval: {
      defaultTopK,
      maxTopK,
      candidateK,
      cacheTtlSeconds: readNumber(env, "RETRIEVAL_CACHE_TTL_SECONDS", 180, {
        min: 0, max: 3600, integer: true,
      }),
      bm25K1,
      bm25B,
      rrfK,
      rrfWeightBm25,
      rrfWeightDense,
      minDenseScore,
      bm25StopwordsEnabled: readBool(env, "BM25_STOPWORDS_ENABLED", true),
    },
    rewrite: {
      historyMessages,
      historyTokenBudget,
      maxOutputTokens: rewriteMaxOutputTokens,
      maxQueryChars: SEARCH_LIMITS.queryMaxChars,
    },
    rag: {
      evidenceTokenBudget,
      modeEvidenceTokenBudgets,
      hydeMaxOutputTokens,
      maxAnswerChars: SEARCH_LIMITS.maxAnswerChars,
      maxCompletionTokens: llm.maxOutputTokens,
      temperature: llm.temperature,
    },
    embedding,
    llm,
    mock: { embeddingDimensions: mockDims },
    logging: {
      level: logLevelRaw as AppConfig["logging"]["level"],
      tracesEnabled: readBool(env, "RETRIEVAL_TRACES_ENABLED", true),
    },
    worker: {
      pollIntervalMs: readNumber(env, "WORKER_POLL_MS", 800, {
        min: 50,
        max: 60000,
        integer: true,
      }),
    },
    api: {
      jsonBodyMaxBytes: SEARCH_LIMITS.jsonBodyMaxBytes,
      multipartOverheadBytes: SEARCH_LIMITS.multipartOverheadBytes,
    },
    warnings,
  };

  return config;
}

declare global {
  // eslint-disable-next-line no-var
  var __docRagConfig: AppConfig | undefined;
  // eslint-disable-next-line no-var
  var __docRagConfigEnvFingerprint: string | undefined;
}

function envFingerprint(env: EnvRecord): string {
  return [
    env.DATA_DIR,
    env.OPENAI_API_KEY,
    env.OPENAI_BASE_URL,
    env.LLM_PROVIDER,
    env.LLM_API_KEY,
    env.LLM_MODEL,
    env.LLM_BASE_URL,
    env.LLM_MAX_OUTPUT_TOKENS,
    env.LLM_TEMPERATURE,
    env.EMBEDDING_PROVIDER,
    env.EMBEDDING_API_KEY,
    env.EMBEDDING_MODEL,
    env.EMBEDDING_BASE_URL,
    env.EMBEDDING_DIMENSIONS,
    env.MOCK_EMBEDDING_DIMENSIONS,
    env.RETRIEVAL_CACHE_TTL_SECONDS,
    env.CHUNK_MAX_TOKENS,
    env.CHUNK_OVERLAP_TOKENS,
    env.EVIDENCE_TOKEN_BUDGET,
    env.BM25_EVIDENCE_TOKEN_BUDGET,
    env.DENSE_EVIDENCE_TOKEN_BUDGET,
    env.HYBRID_EVIDENCE_TOKEN_BUDGET,
    env.HYDE_EVIDENCE_TOKEN_BUDGET,
    env.HYDE_MAX_OUTPUT_TOKENS,
    env.REWRITE_HISTORY_MESSAGES,
    env.REWRITE_HISTORY_TOKEN_BUDGET,
    env.REWRITE_MAX_OUTPUT_TOKENS,
    env.RETRIEVAL_DEFAULT_TOP_K,
    env.RETRIEVAL_CANDIDATE_K,
    env.RRF_K,
    env.RRF_WEIGHT_BM25,
    env.RRF_WEIGHT_DENSE,
    env.BM25_K1,
    env.BM25_B,
    env.BM25_STOPWORDS_ENABLED,
  ]
    .map((value) => value ?? "")
    .join("\u0000");
}

/** 进程级缓存配置；测试可在修改 env 后调用 resetConfigCache()。 */
export function getConfig(): AppConfig {
  const fingerprint = envFingerprint(process.env);
  if (
    globalThis.__docRagConfig &&
    globalThis.__docRagConfigEnvFingerprint === fingerprint
  ) {
    return globalThis.__docRagConfig;
  }
  const config = loadConfig(process.env);
  globalThis.__docRagConfig = config;
  globalThis.__docRagConfigEnvFingerprint = fingerprint;
  return config;
}

export function resetConfigCache(): void {
  globalThis.__docRagConfig = undefined;
  globalThis.__docRagConfigEnvFingerprint = undefined;
}

export function getModelStatus(config: AppConfig = getConfig()): ModelStatus {
  const toStatus = (
    p:
      | {
          provider: ProviderKind;
          configured: boolean;
          model: string;
        }
      | EmbeddingConfig
      | LlmConfig,
  ): ProviderStatus => ({
    provider: p.configured ? p.provider : "none",
    model: p.model || null,
    configured: p.configured,
    mock: p.configured && p.provider === "mock",
  });

  const llm = toStatus(config.llm);
  const embedding = toStatus(config.embedding);
  const warnings: string[] = [];
  if (config.llm.provider === "none") {
    warnings.push(ERROR_MESSAGES.modelNotConfigured.llm);
  }
  if (config.embedding.provider === "none") {
    warnings.push(ERROR_MESSAGES.modelNotConfigured.embedding);
  }
  if (llm.mock && embedding.mock) {
    warnings.push(
      "当前 LLM 与 Embedding 均使用 mock 占位实现：回答与向量由确定性占位生成，仅用于离线演示与流程验证，不代表真实模型能力。",
    );
  } else if (llm.mock) {
    warnings.push(
      "当前 LLM 使用 mock 占位实现：回答由确定性占位生成，不代表真实模型能力。",
    );
  } else if (embedding.mock) {
    warnings.push(
      "当前 Embedding 使用 mock 占位实现：向量由确定性哈希生成，不代表真实语义；Dense/Hybrid/HyDE 检索结果仅用于流程验证。",
    );
  }
  return { llm, embedding, mockMode: llm.mock || embedding.mock, warnings };
}
