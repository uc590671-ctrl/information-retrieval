import { randomUUID } from "node:crypto";
import { chmod, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import type {
  ModelProviderSettingsDTO,
  ModelSettingsResponse,
  UpdateModelSettingsRequest,
} from "@/lib/api/contracts";
import {
  getConfig,
  getModelStatus,
  loadConfig,
  resetConfigCache,
  type AppConfig,
  type EnvRecord,
} from "@/lib/config";
import { AppError, isAppError } from "@/lib/domain/errors";

const PREFIXES = ["LLM", "EMBEDDING"] as const;
type ModelPrefix = (typeof PREFIXES)[number];
type ModelSuffix = "PROVIDER" | "BASE_URL" | "API_KEY" | "MODEL";

function envName(prefix: ModelPrefix, suffix: ModelSuffix): string {
  return `${prefix}_${suffix}`;
}

function firstNonEmpty(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
}

function displayLabel(prefix: ModelPrefix): string {
  return prefix === "LLM" ? "LLM" : "Embedding";
}

function providerSettings(
  prefix: ModelPrefix,
  config: AppConfig,
  env: EnvRecord,
): ModelProviderSettingsDTO {
  const providerConfig = prefix === "LLM" ? config.llm : config.embedding;
  const ownKey = firstNonEmpty(env[envName(prefix, "API_KEY")]);
  const fallbackKey = firstNonEmpty(env.OPENAI_API_KEY);
  const apiKeySource: ModelProviderSettingsDTO["apiKeySource"] = ownKey
    ? "provider"
    : fallbackKey
      ? "openai-fallback"
      : null;

  // mock 配置会被 loadConfig 归一成 mock://local；为了能继续编辑切换前的
  // Base URL，这里优先展示 .env 中保留的原始地址。
  const baseUrl =
    providerConfig.provider === "mock"
      ? (firstNonEmpty(
          env[envName(prefix, "BASE_URL")],
          env.OPENAI_BASE_URL,
        ) ?? "https://api.openai.com/v1")
      : providerConfig.baseUrl;

  return {
    provider: providerConfig.provider,
    configured: providerConfig.configured,
    baseUrl,
    model: providerConfig.model,
    hasApiKey: apiKeySource !== null,
    apiKeySource,
  };
}

/** 生成可回传给浏览器的配置视图；API Key 只返回“是否已保存”，绝不回显。 */
export function modelSettingsView(
  config: AppConfig = getConfig(),
  env: EnvRecord = process.env,
): ModelSettingsResponse {
  return {
    llm: providerSettings("LLM", config, env),
    embedding: providerSettings("EMBEDDING", config, env),
    tokenBudgets: {
      llmMaxOutputTokens: config.llm.maxOutputTokens,
      llmTemperature: config.llm.temperature,
      evidenceTokenBudget: config.rag.evidenceTokenBudget,
      modeEvidenceTokenBudgets: {
        bm25: config.rag.modeEvidenceTokenBudgets.bm25,
        dense: config.rag.modeEvidenceTokenBudgets.dense,
        hybrid: config.rag.modeEvidenceTokenBudgets.hybrid,
        hyde: config.rag.modeEvidenceTokenBudgets.hyde,
      },
      hydeMaxOutputTokens: config.rag.hydeMaxOutputTokens,
      rewriteHistoryMessages: config.rewrite.historyMessages,
      rewriteHistoryTokenBudget: config.rewrite.historyTokenBudget,
      rewriteMaxOutputTokens: config.rewrite.maxOutputTokens,
    },
    retrieval: {
      defaultTopK: config.retrieval.defaultTopK,
      candidateK: config.retrieval.candidateK,
      rrfK: config.retrieval.rrfK,
      rrfWeightBm25: config.retrieval.rrfWeightBm25,
      rrfWeightDense: config.retrieval.rrfWeightDense,
      bm25K1: config.retrieval.bm25K1,
      bm25B: config.retrieval.bm25B,
      bm25StopwordsEnabled: config.retrieval.bm25StopwordsEnabled,
    },
    models: getModelStatus(config),
  };
}

export function getModelSettings(): ModelSettingsResponse {
  return modelSettingsView(getConfig(), process.env);
}

/** 把字符串写成 .env 值。双引号可保留特殊字符；`$` 需转义以避开 dotenv-expand。 */
function formatEnvValue(value: string): string {
  if (value === "") return "";
  return JSON.stringify(value).replace(/\$/g, "\\$");
}

function formatEnvLine(key: string, value: string): string {
  return `${key}=${formatEnvValue(value)}`;
}

/**
 * 只更新指定键，保留其余行、注释与顺序；缺失的键追加到文件末尾。
 * 纯函数，便于单元测试。
 */
export function mergeEnvFileText(
  text: string,
  updates: Record<string, string>,
): string {
  const lines = text === "" ? [] : text.split(/\r?\n/);
  const seen = new Set<string>();
  const assignment = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/;

  for (let i = 0; i < lines.length; i += 1) {
    const match = assignment.exec(lines[i] ?? "");
    if (!match) continue;
    const key = match[1] ?? "";
    if (!Object.prototype.hasOwnProperty.call(updates, key)) continue;
    lines[i] = formatEnvLine(key, updates[key] ?? "");
    seen.add(key);
  }

  for (const [key, value] of Object.entries(updates)) {
    if (!seen.has(key)) lines.push(formatEnvLine(key, value));
  }

  // 统一成 LF 结尾，避免在末尾追加时黏到上一行。
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return `${lines.join("\n")}\n`;
}

export function modelSettingsEnvPath(): string {
  // 桌面版的工作目录是只读应用包，配置仍与原项目共用。
  return path.resolve(process.env.DOC_RAG_PROJECT_DIR || process.cwd(), ".env");
}

function validateRealProvider(
  prefix: ModelPrefix,
  input: UpdateModelSettingsRequest["llm"],
  nextEnv: EnvRecord,
): void {
  if (input.provider !== "openai-compatible") return;
  const label = displayLabel(prefix);
  if (!input.model) {
    throw new AppError("INVALID_REQUEST", `${label} 请填写模型名。`);
  }
  try {
    const url = new URL(input.baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("unsupported protocol");
    }
  } catch {
    throw new AppError("INVALID_REQUEST", `${label} 的 Base URL 必须是合法的 http(s) 地址。`);
  }
  if (!firstNonEmpty(nextEnv[envName(prefix, "API_KEY")], nextEnv.OPENAI_API_KEY)) {
    throw new AppError("INVALID_REQUEST", `${label} 还需要填写 API Key。`);
  }
}

function readEnvText(): Promise<string> {
  return readFile(modelSettingsEnvPath(), "utf8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new AppError("INTERNAL_ERROR", "无法读取项目 .env 文件，请检查文件权限。", {
      cause: error,
    });
  });
}

async function writeModelSettings(
  input: UpdateModelSettingsRequest,
): Promise<ModelSettingsResponse> {
  const updates: Record<string, string> = {};
  for (const prefix of PREFIXES) {
    const part = prefix === "LLM" ? input.llm : input.embedding;
    updates[envName(prefix, "PROVIDER")] = part.provider;
    updates[envName(prefix, "BASE_URL")] = part.baseUrl;
    updates[envName(prefix, "MODEL")] = part.model;
    // apiKey 缺省/空串 = 保留 .env 里已有的密钥；界面不会回显它。
    if (part.apiKey !== undefined && part.apiKey !== "") {
      updates[envName(prefix, "API_KEY")] = part.apiKey;
    }
  }

  if (input.tokenBudgets) {
    const tb = input.tokenBudgets;
    updates.LLM_MAX_OUTPUT_TOKENS = String(tb.llmMaxOutputTokens);
    updates.LLM_TEMPERATURE = String(tb.llmTemperature);
    updates.EVIDENCE_TOKEN_BUDGET = String(tb.evidenceTokenBudget);
    updates.BM25_EVIDENCE_TOKEN_BUDGET = String(tb.modeEvidenceTokenBudgets.bm25);
    updates.DENSE_EVIDENCE_TOKEN_BUDGET = String(tb.modeEvidenceTokenBudgets.dense);
    updates.HYBRID_EVIDENCE_TOKEN_BUDGET = String(tb.modeEvidenceTokenBudgets.hybrid);
    updates.HYDE_EVIDENCE_TOKEN_BUDGET = String(tb.modeEvidenceTokenBudgets.hyde);
    updates.HYDE_MAX_OUTPUT_TOKENS = String(tb.hydeMaxOutputTokens);
    updates.REWRITE_HISTORY_MESSAGES = String(tb.rewriteHistoryMessages);
    updates.REWRITE_HISTORY_TOKEN_BUDGET = String(tb.rewriteHistoryTokenBudget);
    updates.REWRITE_MAX_OUTPUT_TOKENS = String(tb.rewriteMaxOutputTokens);
  }

  if (input.retrieval) {
    const rt = input.retrieval;
    updates.RETRIEVAL_DEFAULT_TOP_K = String(rt.defaultTopK);
    updates.RETRIEVAL_CANDIDATE_K = String(rt.candidateK);
    updates.RRF_K = String(rt.rrfK);
    updates.RRF_WEIGHT_BM25 = String(rt.rrfWeightBm25);
    updates.RRF_WEIGHT_DENSE = String(rt.rrfWeightDense);
    updates.BM25_K1 = String(rt.bm25K1);
    updates.BM25_B = String(rt.bm25B);
    updates.BM25_STOPWORDS_ENABLED = rt.bm25StopwordsEnabled ? "true" : "false";
  }

  const nextEnv: EnvRecord = { ...process.env, ...updates };
  validateRealProvider("LLM", input.llm, nextEnv);
  validateRealProvider("EMBEDDING", input.embedding, nextEnv);

  let nextConfig: AppConfig;
  try {
    nextConfig = loadConfig(nextEnv);
  } catch (error) {
    if (isAppError(error) && error.code === "INVALID_CONFIG") {
      throw new AppError("INVALID_REQUEST", error.message);
    }
    throw error;
  }

  if (input.llm.provider === "openai-compatible" && !nextConfig.llm.configured) {
    throw new AppError("INVALID_REQUEST", "LLM 配置未完成：请填写 API Key 与模型名。");
  }
  if (input.embedding.provider === "openai-compatible" && !nextConfig.embedding.configured) {
    throw new AppError("INVALID_REQUEST", "Embedding 配置未完成：请填写 API Key 与模型名。");
  }

  const envPath = modelSettingsEnvPath();
  const nextText = mergeEnvFileText(await readEnvText(), updates);
  const tempPath = path.join(
    path.dirname(envPath),
    `.env.doc-rag-${process.pid}-${randomUUID()}.tmp`,
  );
  try {
    await writeFile(tempPath, nextText, { encoding: "utf8", mode: 0o600 });
    await rename(tempPath, envPath);
    // .env 中包含密钥，只允许当前用户读写。
    await chmod(envPath, 0o600).catch(() => undefined);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw new AppError("INTERNAL_ERROR", "无法保存 .env 配置，请检查项目目录的写入权限。", {
      cause: error,
    });
  }

  // 让当前进程立即使用新配置（无需重启）。下次启动时 Next.js 会从 .env 重新读取。
  for (const [key, value] of Object.entries(updates)) {
    process.env[key] = value;
  }
  resetConfigCache();
  return modelSettingsView(getConfig(), process.env);
}

let settingsWriteQueue: Promise<unknown> = Promise.resolve();

/** 串行化并发保存，避免两次 .env 读改写互相覆盖。 */
export function saveModelSettings(
  input: UpdateModelSettingsRequest,
): Promise<ModelSettingsResponse> {
  const next = settingsWriteQueue
    .catch(() => undefined)
    .then(() => writeModelSettings(input));
  settingsWriteQueue = next.catch(() => undefined);
  return next;
}
