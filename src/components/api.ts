/**
 * 浏览器端 API 访问封装：
 * - 统一解析 `{ error: { code, message, retryable, requestId } }`
 * - 把网络错误 / 超时 / 中止 / 非法响应归一为 ApiErrorInfo
 * - 根据错误码给出可操作的中文提示（error.message 始终原样保留展示）
 */

import type { ErrorResponse } from "@/lib/api/contracts";

export type ApiErrorKind =
  | "http"
  | "network"
  | "timeout"
  | "invalid-response"
  | "aborted"
  | "client";

export interface ApiErrorInfo {
  /** 服务端错误码（如 MODEL_NOT_CONFIGURED）或客户端错误码（如 NETWORK_ERROR）。 */
  code: string;
  /** 直接展示给用户的消息：优先采用服务端 error.message。 */
  message: string;
  /** 当次请求的可重试性：优先采用服务端 error.retryable。 */
  retryable: boolean;
  requestId: string | null;
  status: number | null;
  kind: ApiErrorKind;
  /** 根据错误码生成的可操作提示（不替代 error.message）。 */
  hint: string | null;
}

export class ApiError extends Error {
  readonly info: ApiErrorInfo;

  constructor(info: ApiErrorInfo) {
    super(info.message);
    this.name = "ApiError";
    this.info = info;
  }
}

export const ERROR_HINTS: Record<string, string> = {
  MODEL_NOT_CONFIGURED:
    "请点击页面右上角「API 设置」：LLM 与 Embedding 分别填写 API Key、模型名和 Base URL，保存后立即生效。",
  INVALID_CONFIG:
    "请检查 .env 或「API 设置」中的配置取值是否合法（可参考 README），修正后重启应用。",
  INDEX_MODEL_MISMATCH:
    "当前 Embedding 模型与文档索引不一致。请对相关文档点击「重建索引」，或开启「模型不匹配时回退 BM25」后重试。",
  FILE_TOO_LARGE:
    "请压缩或拆分文件后重新上传；单个文件的大小上限见上传区说明。",
  UNSUPPORTED_FILE_TYPE:
    "仅支持 PDF、DOCX、TXT、MD、Markdown 文件，请转换格式后重新上传。",
  DOCUMENT_PARSE_FAILED:
    "请确认文件未损坏、未加密，可尝试重新导出后再上传。",
  NO_EXTRACTABLE_TEXT:
    "未提取到可搜索文本。扫描版 PDF 暂不支持 OCR，请改用含文本层的文件。",
  MODEL_TIMEOUT:
    "模型服务响应超时。可稍后重试；若持续超时，请检查模型服务负载与网络。",
  MODEL_RATE_LIMITED: "模型服务限流，请稍候片刻后重试。",
  MODEL_AUTH_FAILED:
    "模型服务鉴权失败，请检查「API 设置」中的 API Key、Base URL 与模型名，保存后重试。",
  EMBEDDING_FAILED:
    "Embedding 调用失败，可稍后重试；若持续失败，请检查 Embedding 服务配置与网络。",
  SEARCH_FAILED: "检索失败，请稍后重试；也可尝试切换检索模式。",
  INDEX_FAILED:
    "索引构建失败。失败的文档可点击「重试」；已完成文档重建失败时，请修复问题后再次点击「重建索引」。",
  ANSWER_GENERATION_FAILED:
    "回答生成失败，可点击重试；也可尝试切换检索模式后重新提问。",
  CITATION_VALIDATION_FAILED:
    "回答的引用校验未通过，系统已拒绝展示不可靠内容。请重试或换一种问法。",
  DOCUMENT_NOT_FOUND: "文档可能已被删除，请刷新文档列表后重试。",
  KNOWLEDGE_BASE_NOT_FOUND: "知识库可能已被删除，请重新选择或新建知识库。",
  CONVERSATION_NOT_FOUND: "会话可能已被删除，请新建会话后重新提问。",
  INVALID_REQUEST: "请检查输入内容与参数后重试。",
  CONFLICT: "操作与当前状态冲突，请刷新后重试。",
  INTERNAL_ERROR: "服务器内部错误，请稍后重试；若持续出现，请查看应用日志。",
  NETWORK_ERROR:
    "无法连接服务器。请确认应用仍在运行、网络正常，然后重试。",
  CLIENT_TIMEOUT: "请求超时。请检查模型服务与网络后重试。",
  INVALID_RESPONSE:
    "服务返回了无法解析的响应，请重试；若持续出现，请检查服务端日志。",
};

export function errorHintForCode(code: string | null | undefined): string | null {
  if (!code) return null;
  return ERROR_HINTS[code] ?? null;
}

function abortedInfo(): ApiErrorInfo {
  return {
    code: "ABORTED",
    message: "请求已取消。",
    retryable: false,
    requestId: null,
    status: null,
    kind: "aborted",
    hint: null,
  };
}

function timeoutInfo(): ApiErrorInfo {
  return {
    code: "CLIENT_TIMEOUT",
    message: "请求超时，服务器未在预期时间内响应。",
    retryable: true,
    requestId: null,
    status: null,
    kind: "timeout",
    hint: errorHintForCode("CLIENT_TIMEOUT"),
  };
}

function networkInfo(): ApiErrorInfo {
  return {
    code: "NETWORK_ERROR",
    message: "无法连接服务器，请检查网络连接后重试。",
    retryable: true,
    requestId: null,
    status: null,
    kind: "network",
    hint: errorHintForCode("NETWORK_ERROR"),
  };
}

/** 客户端本地校验失败（未发出请求）时构造同构的错误信息。 */
export function clientErrorInfo(
  code: string,
  message: string,
  options: { retryable?: boolean; hint?: string | null } = {},
): ApiErrorInfo {
  return {
    code,
    message,
    retryable: options.retryable ?? false,
    requestId: null,
    status: null,
    kind: "client",
    hint: options.hint !== undefined ? options.hint : errorHintForCode(code),
  };
}

export function isAbortedError(error: unknown): boolean {
  if (error instanceof ApiError) return error.info.kind === "aborted";
  return (
    typeof DOMException !== "undefined" &&
    error instanceof DOMException &&
    error.name === "AbortError"
  );
}

/** 把任意 catch 到的错误变成可展示的 ApiErrorInfo（不抛出）。 */
export function toApiErrorInfo(error: unknown): ApiErrorInfo {
  if (error instanceof ApiError) return error.info;
  if (isAbortedError(error)) return abortedInfo();
  if (error instanceof Error && error.name === "TimeoutError") return timeoutInfo();
  return {
    code: "UNKNOWN_ERROR",
    message: "发生未知错误，请稍后重试。",
    retryable: true,
    requestId: null,
    status: null,
    kind: "client",
    hint: "请刷新页面或稍后重试。",
  };
}

function isErrorEnvelope(value: unknown): value is ErrorResponse {
  if (!value || typeof value !== "object") return false;
  const error = (value as { error?: unknown }).error;
  if (!error || typeof error !== "object") return false;
  const candidate = error as Record<string, unknown>;
  return typeof candidate.code === "string" && typeof candidate.message === "string";
}

export interface ApiFetchOptions extends Omit<RequestInit, "signal"> {
  /** 客户端超时（毫秒）。默认 30s；聊天请求应显式放宽。 */
  timeoutMs?: number;
  signal?: AbortSignal | null;
}

const DEFAULT_TIMEOUT_MS = 30_000;

function statusFallbackMessage(status: number): string {
  if (status === 404) return "请求的资源不存在。";
  if (status === 409) return "操作与当前状态冲突，请刷新后重试。";
  if (status === 413) return "请求内容过大，已被服务器拒绝。";
  if (status === 415) return "不支持的内容类型。";
  if (status === 429) return "请求过于频繁，请稍后重试。";
  if (status >= 500) return `服务器错误（HTTP ${status}），请稍后重试。`;
  return `请求失败（HTTP ${status}）。`;
}

/**
 * 发起 JSON（或 multipart）请求。成功时返回解析后的响应体；
 * 失败统一 throw ApiError，调用方用 toApiErrorInfo / isAbortedError 处理。
 */
export async function apiFetch<T>(
  url: string,
  options: ApiFetchOptions = {},
): Promise<T> {
  const { timeoutMs = DEFAULT_TIMEOUT_MS, signal, headers, ...rest } = options;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, Math.max(1_000, timeoutMs));

  const onExternalAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) {
      clearTimeout(timer);
      throw new ApiError(abortedInfo());
    }
    signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let response: Response;
  let raw = "";
  try {
    const finalHeaders = new Headers(headers);
    if (!finalHeaders.has("Accept")) finalHeaders.set("Accept", "application/json");
    response = await fetch(url, {
      ...rest,
      headers: finalHeaders,
      cache: "no-store",
      signal: controller.signal,
    });
    raw = await response.text();
  } catch {
    if (signal?.aborted && !timedOut) {
      throw new ApiError(abortedInfo());
    }
    if (timedOut) {
      throw new ApiError(timeoutInfo());
    }
    throw new ApiError(networkInfo());
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onExternalAbort);
  }

  let payload: unknown = null;
  let parseFailed = false;
  if (raw.trim() !== "") {
    try {
      payload = JSON.parse(raw);
    } catch {
      parseFailed = true;
    }
  }

  if (!response.ok) {
    const envelope = isErrorEnvelope(payload) ? payload.error : null;
    const code = envelope?.code ?? `HTTP_${response.status}`;
    const message = envelope?.message ?? statusFallbackMessage(response.status);
    const retryable =
      typeof envelope?.retryable === "boolean"
        ? envelope.retryable
        : response.status >= 500 || response.status === 429;
    const requestId =
      envelope?.requestId ?? response.headers.get("x-request-id") ?? null;
    throw new ApiError({
      code,
      message,
      retryable,
      requestId,
      status: response.status,
      kind: "http",
      hint: errorHintForCode(code),
    });
  }

  if (raw.trim() === "") return undefined as T;
  if (parseFailed) {
    throw new ApiError({
      code: "INVALID_RESPONSE",
      message: `服务返回了无法解析的响应（HTTP ${response.status}）。`,
      retryable: true,
      requestId: response.headers.get("x-request-id"),
      status: response.status,
      kind: "invalid-response",
      hint: errorHintForCode("INVALID_RESPONSE"),
    });
  }
  return payload as T;
}

/** 为每个上传任务生成一次性的幂等键（重试沿用同一个）。 */
export function createUuid(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    // 非安全上下文等情况下降到手工生成。
  }
  const template = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx";
  let result = "";
  for (let i = 0; i < template.length; i += 1) {
    const ch = template[i];
    if (ch === "x") result += Math.floor(Math.random() * 16).toString(16);
    else if (ch === "y") result += (8 + Math.floor(Math.random() * 4)).toString(16);
    else result += ch;
  }
  return result;
}

/** 轻量 uid（仅用于前端列表 key，不参与服务端识别）。 */
export function createLocalId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
