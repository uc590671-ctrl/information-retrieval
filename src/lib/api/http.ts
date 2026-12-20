import { NextResponse, type NextRequest } from "next/server";
import type { ZodType } from "zod";
import { getConfig } from "@/lib/config";
import {
  AppError,
  errorEnvelope,
  toAppError,
} from "@/lib/domain/errors";
import { newRequestId, logEvent } from "@/lib/observability/logger";
import { idParamSchema } from "./contracts";

export interface RouteRunContext {
  requestId: string;
  startedAt: number;
}

function attachRequestId(response: NextResponse, requestId: string): NextResponse {
  response.headers.set("x-request-id", requestId);
  response.headers.set("cache-control", "no-store");
  return response;
}

/** 统一 route handler 包装：requestId、错误映射、脱敏日志、安全错误 envelope。 */
export async function runRoute(
  request: NextRequest,
  handler: (ctx: RouteRunContext) => Promise<NextResponse>,
): Promise<NextResponse> {
  const requestId = newRequestId();
  const startedAt = Date.now();
  try {
    const response = await handler({ requestId, startedAt });
    return attachRequestId(response, requestId);
  } catch (error) {
    const appError = toAppError(error);
    logEvent(
      "api_request_failed",
      {
        requestId,
        method: request.method,
        path: request.nextUrl.pathname,
        errorCode: appError.code,
        httpStatus: appError.httpStatus,
        retryable: appError.retryable,
        durationMs: Date.now() - startedAt,
        details: appError.details,
        cause:
          appError.cause instanceof Error
            ? appError.cause.message.slice(0, 300)
            : undefined,
      },
      appError.httpStatus >= 500 ? "error" : "warn",
    );
    const response = NextResponse.json(errorEnvelope(appError, requestId), {
      status: appError.httpStatus,
    });
    return attachRequestId(response, requestId);
  }
}

export function jsonResponse<T>(body: T, status = 200): NextResponse {
  return NextResponse.json(body, { status });
}

export function invalidRequest(message: string): AppError {
  return new AppError("INVALID_REQUEST", message, { retryable: false });
}

function formatZodIssues(error: {
  issues: Array<{ path: PropertyKey[]; message: string }>;
}): string {
  const parts = error.issues.slice(0, 5).map((issue) => {
    const path = issue.path.map(String).join(".");
    return path ? `${path}: ${issue.message}` : issue.message;
  });
  return parts.join("；") || "请求参数不合法。";
}

export interface ParseJsonOptions {
  /** 允许空 body 当作 {}（例如创建会话）。 */
  allowEmpty?: boolean;
}

/** 解析并校验 JSON body；限制请求体大小；错误不泄露内部信息。 */
export async function parseJsonBody<T>(
  request: NextRequest,
  schema: ZodType<T>,
  options: ParseJsonOptions = {},
): Promise<T> {
  const maxBytes = getConfig().api.jsonBodyMaxBytes;
  const contentLength = request.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new AppError("INVALID_REQUEST", "请求体过大。", {
      httpStatus: 413,
      retryable: false,
    });
  }
  let text: string;
  try {
    text = await request.text();
  } catch {
    throw invalidRequest("无法读取请求体。");
  }
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new AppError("INVALID_REQUEST", "请求体过大。", {
      httpStatus: 413,
      retryable: false,
    });
  }
  if (text.trim() === "") {
    if (options.allowEmpty) {
      text = "{}";
    } else {
      throw invalidRequest("请求体不能为空，需要 JSON 对象。");
    }
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw invalidRequest("请求体不是合法 JSON。");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw invalidRequest(formatZodIssues(parsed.error));
  }
  return parsed.data;
}

/** 校验路径参数 ID（只允许安全字符、限制长度）。 */
export function parseIdParam(raw: string, label = "ID"): string {
  const parsed = idParamSchema.safeParse(raw);
  if (!parsed.success) {
    throw invalidRequest(`${label} 参数格式非法。`);
  }
  return parsed.data;
}

/** 从 Next 16 的动态路由 context 中解析 params。 */
export async function resolveRouteParams<T extends Record<string, string>>(
  context: { params: Promise<T> } | { params: T },
): Promise<T> {
  const params = await context.params;
  return params;
}

/** 上传 multipart 的 content-length 粗校验（不信任客户端 MIME，仅用于提前拒绝超大请求）。 */
export function assertMultipartSizeAllowed(request: NextRequest): void {
  const config = getConfig();
  const contentLength = request.headers.get("content-length");
  if (
    contentLength &&
    Number(contentLength) > config.maxUploadBytes + config.api.multipartOverheadBytes
  ) {
    const limitMb = (config.maxUploadBytes / (1024 * 1024)).toFixed(1);
    throw new AppError(
      "FILE_TOO_LARGE",
      `上传请求过大，单个文件上限为 ${limitMb} MiB。`,
      { retryable: false },
    );
  }
}
