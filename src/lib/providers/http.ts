/**
 * OpenAI 兼容 provider 的共享 HTTP 传输层。
 *
 * 约定：
 * - 每次尝试都新建 AbortController + setTimeout，重试时重新计时；
 * - 只对 AppError.retryable 的错误做有限次指数退避 + 随机抖动；
 * - HTTP 状态 / 超时 / 网络错误统一映射为稳定的 AppError（message 只含可读中文提示，
 *   不包含 apiKey、完整 baseUrl 或上游响应正文）；
 * - 日志只记录 provider / model / attempt / status / duration 等元数据，不记录
 *   prompt、文档正文、响应内容或请求头。
 */
import { AppError, isAppError } from "@/lib/domain/errors";
import { logEvent } from "@/lib/observability/logger";
import { ensureSystemCaCertificates } from "./systemCa";

export type ProviderEndpointKind = "llm" | "embedding";

/** 测试/调用方可注入的重试行为（均可选，不改变公共必需签名）。 */
export interface RetryOptions {
  /** 基础退避毫秒；缺省读 PROVIDER_RETRY_BASE_MS 环境变量，再缺省 400ms。 */
  baseDelayMs?: number;
  /** 退避上限；缺省读 PROVIDER_RETRY_MAX_DELAY_MS 环境变量，再缺省 5000ms。 */
  maxDelayMs?: number;
  /** 仅测试使用：替代真实 setTimeout。 */
  sleep?: (ms: number) => Promise<void>;
  /** 仅测试使用：替代 Math.random，返回值应在 [0, 1]。 */
  random?: () => number;
}

export interface ProviderHttpOptions {
  /** 仅测试使用：注入 fetch 实现（默认使用全局 fetch）。 */
  fetchImpl?: typeof fetch;
  /** 仅测试使用：注入重试基础延迟/随机数/sleep。 */
  retryOptions?: RetryOptions;
}

export interface ResolvedRetryOptions {
  baseDelayMs: number;
  maxDelayMs: number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
}

export interface HttpTransport {
  fetchImpl: typeof fetch;
  retry: ResolvedRetryOptions;
}

export interface HttpJsonRequest {
  kind: ProviderEndpointKind;
  url: string;
  apiKey: string;
  body: unknown;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  /** 可选的外部取消信号；每次尝试都会共用它（只读监听）。 */
  signal?: AbortSignal;
}

export const DEFAULT_RETRY_BASE_MS = 400;
export const DEFAULT_RETRY_MAX_DELAY_MS = 5000;
export const PROVIDER_RETRY_BASE_ENV = "PROVIDER_RETRY_BASE_MS";
export const PROVIDER_RETRY_MAX_DELAY_ENV = "PROVIDER_RETRY_MAX_DELAY_MS";

const DEFAULT_LLM_TIMEOUT_MS = 60_000;
const DEFAULT_EMBEDDING_TIMEOUT_MS = 30_000;
/** 防御性上限：即使配置被绕过校验，也不会产生无限重试。 */
const MAX_ATTEMPTS_HARD_CAP = 16;

function readEnvNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return parsed;
}

export function resolveRetryBaseDelayMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
    return override;
  }
  const fromEnv = readEnvNumber(PROVIDER_RETRY_BASE_ENV);
  if (fromEnv !== undefined) return Math.min(fromEnv, DEFAULT_RETRY_MAX_DELAY_MS);
  return DEFAULT_RETRY_BASE_MS;
}

export function resolveRetryMaxDelayMs(override?: number): number {
  if (typeof override === "number" && Number.isFinite(override) && override >= 0) {
    return override;
  }
  const fromEnv = readEnvNumber(PROVIDER_RETRY_MAX_DELAY_ENV);
  if (fromEnv !== undefined) return fromEnv;
  return DEFAULT_RETRY_MAX_DELAY_MS;
}

/**
 * 第 attempt 次失败后的等待时间（attempt 从 1 开始）：
 *   min(cap, base * 2^(attempt-1)) * (0.5 + 0.5 * random)
 * 即指数退避 + 50%~100% 的随机抖动，避免大量客户端同时重试。
 */
export function computeRetryDelayMs(
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
  random: () => number,
): number {
  const safeAttempt = Math.max(1, Math.floor(attempt));
  const exponential = baseDelayMs * 2 ** (safeAttempt - 1);
  const capped = Math.min(Math.max(0, maxDelayMs), exponential);
  let r = 0.5;
  try {
    const sample = random();
    if (Number.isFinite(sample)) r = Math.min(1, Math.max(0, sample));
  } catch {
    r = 0.5;
  }
  return Math.max(0, Math.round(capped * (0.5 + 0.5 * r)));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function resolveHttpTransport(options: ProviderHttpOptions = {}): HttpTransport {
  // 仅真实 fetch 需要；测试注入的 fetchImpl 不受影响。
  if (!options.fetchImpl) ensureSystemCaCertificates();
  const globalFetch = typeof globalThis.fetch === "function" ? globalThis.fetch : undefined;
  const fetchImpl = options.fetchImpl ?? globalFetch;
  if (!fetchImpl) {
    throw new AppError(
      "INVALID_CONFIG",
      "当前运行环境不支持 fetch，无法调用外部模型服务。",
      { httpStatus: 500 },
    );
  }
  const retryOptions = options.retryOptions ?? {};
  return {
    fetchImpl,
    retry: {
      baseDelayMs: resolveRetryBaseDelayMs(retryOptions.baseDelayMs),
      maxDelayMs: resolveRetryMaxDelayMs(retryOptions.maxDelayMs),
      sleep: retryOptions.sleep ?? defaultSleep,
      random: retryOptions.random ?? Math.random,
    },
  };
}

function serviceLabel(kind: ProviderEndpointKind): string {
  return kind === "llm" ? "LLM" : "Embedding";
}

function resolveTimeoutMs(timeoutMs: number, kind: ProviderEndpointKind): number {
  if (typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    return Math.floor(timeoutMs);
  }
  return kind === "llm" ? DEFAULT_LLM_TIMEOUT_MS : DEFAULT_EMBEDDING_TIMEOUT_MS;
}

function timeoutFailure(kind: ProviderEndpointKind, timeoutMs: number): AppError {
  return new AppError(
    "MODEL_TIMEOUT",
    `${serviceLabel(kind)} 服务请求超时（超过 ${timeoutMs}ms），请稍后重试。`,
    { retryable: true, details: { endpoint: kind, timeoutMs } },
  );
}

function abortedFailure(kind: ProviderEndpointKind): AppError {
  return new AppError("MODEL_TIMEOUT", `${serviceLabel(kind)} 请求已取消。`, {
    retryable: true,
    details: { endpoint: kind, abortedByCaller: true },
  });
}

function networkFailure(kind: ProviderEndpointKind, error: unknown): AppError {
  const details: Record<string, unknown> = {
    endpoint: kind,
    networkErrorCode: extractNetworkErrorCode(error),
  };
  if (kind === "llm") {
    return new AppError(
      "MODEL_TIMEOUT",
      "无法连接 LLM 服务或连接中断，请检查网络后重试。",
      { retryable: true, details },
    );
  }
  return new AppError(
    "EMBEDDING_FAILED",
    "无法连接 Embedding 服务或连接中断，请检查网络后重试。",
    { retryable: true, details },
  );
}

function invalidResponseFailure(
  kind: ProviderEndpointKind,
  reason: "empty" | "invalid_json",
  status: number,
): AppError {
  const label = serviceLabel(kind);
  const message =
    reason === "empty"
      ? `${label} 服务返回了空响应，请稍后重试。`
      : `${label} 服务返回的响应不是合法 JSON。`;
  return new AppError(
    kind === "llm" ? "ANSWER_GENERATION_FAILED" : "EMBEDDING_FAILED",
    message,
    {
      // 2xx 但响应体不合法属于 provider 契约异常，不做无效重试（避免放大成本）。
      retryable: false,
      details: { endpoint: kind, status, reason },
    },
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value
    .trim()
    .replace(/[^A-Za-z0-9_.:-]/g, "")
    .slice(0, 64);
  return cleaned.length > 0 ? cleaned : undefined;
}

/** 只从上游错误 JSON 中提取短的错误码/类型，绝不把上游正文写入 message 或 details。 */
function extractUpstreamCode(text: string): string | undefined {
  if (!text) return undefined;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return undefined;
    const err = parsed.error;
    const candidates: unknown[] = [
      isRecord(err) ? err.code : undefined,
      isRecord(err) ? err.type : undefined,
      parsed.code,
    ];
    for (const candidate of candidates) {
      const code = sanitizeCode(candidate);
      if (code) return code;
    }
  } catch {
    // 上游错误体不是 JSON（如网关 HTML）时直接忽略，不解析正文。
  }
  return undefined;
}

function extractNetworkErrorCode(error: unknown): string {
  if (isRecord(error)) {
    const direct = sanitizeCode(error.code);
    if (direct) return direct;
    const cause = error.cause;
    if (isRecord(cause)) {
      const causeCode = sanitizeCode(cause.code);
      if (causeCode) return causeCode;
    }
    const name = sanitizeCode(error.name);
    if (name) return name;
  }
  return "network_error";
}

/**
 * HTTP 状态 → AppError：
 * - 401/403 → MODEL_AUTH_FAILED（不可重试）
 * - 429 → MODEL_RATE_LIMITED（可重试）
 * - 5xx → LLM: ANSWER_GENERATION_FAILED / embedding: EMBEDDING_FAILED（可重试）
 * - 其他 4xx → 同服务端错误码但不可重试
 */
export function mapHttpStatusFailure(
  kind: ProviderEndpointKind,
  status: number,
  upstreamCode?: string,
): AppError {
  const label = serviceLabel(kind);
  const details: Record<string, unknown> = { endpoint: kind, status };
  if (upstreamCode) details.upstreamCode = upstreamCode;

  if (status === 401 || status === 403) {
    return new AppError(
      "MODEL_AUTH_FAILED",
      `${label} 服务鉴权失败（HTTP ${status}），请检查 API 密钥配置与模型访问权限。`,
      { retryable: false, details },
    );
  }
  if (status === 429) {
    return new AppError(
      "MODEL_RATE_LIMITED",
      `${label} 服务请求过于频繁（HTTP 429），请稍后重试。`,
      { retryable: true, details },
    );
  }
  if (status >= 500 && status <= 599) {
    if (kind === "llm") {
      return new AppError(
        "ANSWER_GENERATION_FAILED",
        `LLM 服务暂时不可用（HTTP ${status}），请稍后重试。`,
        { retryable: true, details },
      );
    }
    return new AppError(
      "EMBEDDING_FAILED",
      `Embedding 服务暂时不可用（HTTP ${status}），请稍后重试。`,
      { retryable: true, details },
    );
  }
  if (status >= 400 && status <= 499) {
    if (kind === "llm") {
      return new AppError(
        "ANSWER_GENERATION_FAILED",
        `LLM 请求被拒绝（HTTP ${status}），请检查模型名称与请求参数。`,
        { retryable: false, details },
      );
    }
    return new AppError(
      "EMBEDDING_FAILED",
      `Embedding 请求被拒绝（HTTP ${status}），请检查模型名称与输入长度。`,
      { retryable: false, details },
    );
  }
  return new AppError(
    kind === "llm" ? "ANSWER_GENERATION_FAILED" : "EMBEDDING_FAILED",
    `${label} 服务返回了未预期的 HTTP 状态（${status}），请稍后重试。`,
    { retryable: false, details },
  );
}

type AttemptResult =
  | { ok: true; status: number; data: unknown }
  | { ok: false; status: number | null; error: AppError };

/** 单次尝试：独立超时计时器；不会抛异常，统一返回 AttemptResult。 */
async function performAttempt(
  request: HttpJsonRequest,
  fetchImpl: typeof fetch,
): Promise<AttemptResult> {
  const timeoutMs = resolveTimeoutMs(request.timeoutMs, request.kind);
  const controller = new AbortController();
  let timedOut = false;
  let abortedByCaller = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const externalSignal = request.signal;
  const onExternalAbort = (): void => {
    abortedByCaller = true;
    controller.abort();
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      abortedByCaller = true;
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  try {
    const response = await fetchImpl(request.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${request.apiKey}`,
      },
      body: JSON.stringify(request.body),
      signal: controller.signal,
    });

    // 读 body 同样受本次尝试的超时保护（timer 到 finally 才清理）。
    const text = await response.text();

    if (!response.ok) {
      const upstreamCode = extractUpstreamCode(text);
      return {
        ok: false,
        status: response.status,
        error: mapHttpStatusFailure(request.kind, response.status, upstreamCode),
      };
    }

    if (text.trim() === "") {
      return {
        ok: false,
        status: response.status,
        error: invalidResponseFailure(request.kind, "empty", response.status),
      };
    }

    try {
      const data: unknown = JSON.parse(text);
      return { ok: true, status: response.status, data };
    } catch {
      return {
        ok: false,
        status: response.status,
        error: invalidResponseFailure(request.kind, "invalid_json", response.status),
      };
    }
  } catch (error) {
    if (isAppError(error)) return { ok: false, status: null, error };
    if (timedOut) return { ok: false, status: null, error: timeoutFailure(request.kind, timeoutMs) };
    if (abortedByCaller || externalSignal?.aborted) {
      return { ok: false, status: null, error: abortedFailure(request.kind) };
    }
    return { ok: false, status: null, error: networkFailure(request.kind, error) };
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
  }
}

function resolveMaxAttempts(maxRetries: number): number {
  const retries =
    typeof maxRetries === "number" && Number.isFinite(maxRetries)
      ? Math.max(0, Math.floor(maxRetries))
      : 0;
  return Math.min(MAX_ATTEMPTS_HARD_CAP, retries + 1);
}

/**
 * 发送 JSON POST，并按需做有限次重试。
 * 成功时返回 { data, status }；最终失败时抛出 AppError。
 */
export async function postJsonWithRetry(
  request: HttpJsonRequest,
  transport: HttpTransport,
): Promise<{ data: unknown; status: number }> {
  const maxAttempts = resolveMaxAttempts(request.maxRetries);
  const eventName = `provider.${request.kind}.request`;
  const totalStartedAt = Date.now();
  let lastError: AppError | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (request.signal?.aborted) {
      const aborted = abortedFailure(request.kind);
      logEvent(
        eventName,
        {
          provider: "openai-compatible",
          kind: request.kind,
          model: request.model,
          attempt,
          maxAttempts,
          status: null,
          durationMs: 0,
          outcome: "failed",
          errorCode: aborted.code,
        },
        "error",
      );
      throw aborted;
    }

    const attemptStartedAt = Date.now();
    const result = await performAttempt(request, transport.fetchImpl);
    const durationMs = Date.now() - attemptStartedAt;

    if (result.ok) {
      logEvent(
        eventName,
        {
          provider: "openai-compatible",
          kind: request.kind,
          model: request.model,
          attempt,
          maxAttempts,
          status: result.status,
          durationMs,
          totalDurationMs: Date.now() - totalStartedAt,
          outcome: "success",
        },
        "info",
      );
      return { data: result.data, status: result.status };
    }

    lastError = result.error;
    const canRetry = result.error.retryable && attempt < maxAttempts && !request.signal?.aborted;
    const delayMs = canRetry
      ? computeRetryDelayMs(
          attempt,
          transport.retry.baseDelayMs,
          transport.retry.maxDelayMs,
          transport.retry.random,
        )
      : undefined;

    logEvent(
      eventName,
      {
        provider: "openai-compatible",
        kind: request.kind,
        model: request.model,
        attempt,
        maxAttempts,
        status: result.status,
        durationMs,
        totalDurationMs: Date.now() - totalStartedAt,
        outcome: canRetry ? "retry" : "failed",
        errorCode: result.error.code,
        retryable: result.error.retryable,
        ...(delayMs !== undefined ? { delayMs } : {}),
      },
      canRetry ? "warn" : "error",
    );

    if (!canRetry) throw result.error;
    if (delayMs !== undefined && delayMs > 0) await transport.retry.sleep(delayMs);
  }

  throw lastError ?? new AppError("INTERNAL_ERROR", "模型请求未执行。", { httpStatus: 500 });
}
