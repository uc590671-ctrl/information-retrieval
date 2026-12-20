/**
 * 稳定错误码、用户可读消息与 HTTP 状态映射。
 *
 * 约定：业务层失败统一抛出 AppError；API 层通过 errorEnvelope() 转换为
 * `{ error: { code, message, retryable, requestId } }`，不泄露堆栈、密钥或内部路径。
 */

export type ErrorCode =
  | "INVALID_REQUEST"
  | "FILE_TOO_LARGE"
  | "UNSUPPORTED_FILE_TYPE"
  | "DOCUMENT_PARSE_FAILED"
  | "NO_EXTRACTABLE_TEXT"
  | "DOCUMENT_NOT_FOUND"
  | "KNOWLEDGE_BASE_NOT_FOUND"
  | "CONVERSATION_NOT_FOUND"
  | "TRACE_NOT_FOUND"
  | "MODEL_NOT_CONFIGURED"
  | "MODEL_TIMEOUT"
  | "MODEL_RATE_LIMITED"
  | "MODEL_AUTH_FAILED"
  | "EMBEDDING_FAILED"
  | "INDEX_MODEL_MISMATCH"
  | "SEARCH_FAILED"
  | "INDEX_FAILED"
  | "ANSWER_GENERATION_FAILED"
  | "CITATION_VALIDATION_FAILED"
  | "INVALID_CONFIG"
  | "CONFLICT"
  | "INTERNAL_ERROR";

export const ERROR_HTTP_STATUS: Record<ErrorCode, number> = {
  INVALID_REQUEST: 400,
  FILE_TOO_LARGE: 413,
  UNSUPPORTED_FILE_TYPE: 415,
  DOCUMENT_PARSE_FAILED: 422,
  NO_EXTRACTABLE_TEXT: 422,
  DOCUMENT_NOT_FOUND: 404,
  KNOWLEDGE_BASE_NOT_FOUND: 404,
  CONVERSATION_NOT_FOUND: 404,
  TRACE_NOT_FOUND: 404,
  MODEL_NOT_CONFIGURED: 503,
  MODEL_TIMEOUT: 504,
  MODEL_RATE_LIMITED: 429,
  MODEL_AUTH_FAILED: 502,
  EMBEDDING_FAILED: 502,
  INDEX_MODEL_MISMATCH: 409,
  SEARCH_FAILED: 502,
  INDEX_FAILED: 500,
  ANSWER_GENERATION_FAILED: 502,
  CITATION_VALIDATION_FAILED: 502,
  INVALID_CONFIG: 500,
  CONFLICT: 409,
  INTERNAL_ERROR: 500,
};

/** 默认 retryable 语义；调用方可覆盖。 */
const DEFAULT_RETRYABLE: Partial<Record<ErrorCode, boolean>> = {
  MODEL_TIMEOUT: true,
  MODEL_RATE_LIMITED: true,
  EMBEDDING_FAILED: true,
  SEARCH_FAILED: false,
  INDEX_FAILED: false,
  ANSWER_GENERATION_FAILED: true,
  INTERNAL_ERROR: true,
};

export interface AppErrorInit {
  retryable?: boolean;
  httpStatus?: number;
  /** 仅进入脱敏日志，绝不直接返回给客户端。 */
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly httpStatus: number;
  readonly details?: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, init: AppErrorInit = {}) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.retryable = init.retryable ?? DEFAULT_RETRYABLE[code] ?? false;
    this.httpStatus = init.httpStatus ?? ERROR_HTTP_STATUS[code] ?? 500;
    this.details = init.details;
    if (init.cause !== undefined) {
      (this as { cause?: unknown }).cause = init.cause;
    }
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/** 将任意未知异常规整为 AppError（不把内部信息带入 message）。 */
export function toAppError(error: unknown): AppError {
  if (isAppError(error)) return error;
  return new AppError("INTERNAL_ERROR", "服务器内部错误，请稍后重试。", {
    details: {
      cause: error instanceof Error ? error.message : String(error),
    },
  });
}

export interface ErrorEnvelope {
  error: {
    code: ErrorCode;
    message: string;
    retryable: boolean;
    requestId: string;
  };
}

export function errorEnvelope(error: unknown, requestId: string): ErrorEnvelope {
  const appError = toAppError(error);
  return {
    error: {
      code: appError.code,
      message: appError.message,
      retryable: appError.retryable,
      requestId,
    },
  };
}

/** 构造错误时使用的便捷函数。 */
export function appError(
  code: ErrorCode,
  message: string,
  init?: AppErrorInit,
): AppError {
  return new AppError(code, message, init);
}

export const ERROR_MESSAGES = {
  modelNotConfigured: {
    llm: "尚未配置 LLM 服务。请点击页面右上角「API 设置」，填写 API Key、模型名和 Base URL。",
    embedding:
      "尚未配置 Embedding 服务。请点击页面右上角「API 设置」，填写 API Key、模型名和 Base URL。",
  },
} as const;
