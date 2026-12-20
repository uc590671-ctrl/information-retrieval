import { randomUUID } from "node:crypto";

/**
 * 结构化日志：单行 JSON 输出到 stdout/stderr。
 * 只记录 requestId、阶段、耗时、状态、内部 ID、检索模式、候选数量、降级原因。
 * 禁止记录 API key、完整 prompt、完整上传正文或完整聊天历史。
 */

type LogLevel = "debug" | "info" | "warn" | "error";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

/** 敏感字段名黑名单：即使调用方误传也会被替换为 [redacted]。 */
const SENSITIVE_KEY_PATTERN =
  /(api[_-]?key|authorization|secret|password|token|prompt|fulltext|full_text|content|question|query(?!Hash)|documentText|chunkText)/i;

function currentLevel(): LogLevel {
  const raw = (process.env.LOG_LEVEL ?? "info").toLowerCase();
  if (raw === "debug" || raw === "info" || raw === "warn" || raw === "error") return raw;
  return "info";
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[truncated]";
  if (value === null || value === undefined) return value;
  if (typeof value === "string") {
    return value.length > 300 ? `${value.slice(0, 300)}…` : value;
  }
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) {
    return value.slice(0, 30).map((v) => sanitize(v, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        out[key] = "[redacted]";
      } else {
        out[key] = sanitize(val, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

export function newRequestId(): string {
  return `req_${randomUUID().replace(/-/g, "")}`;
}

export function logEvent(
  event: string,
  fields: Record<string, unknown> = {},
  level: LogLevel = "info",
): void {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[currentLevel()]) return;
  const payload = {
    ts: new Date().toISOString(),
    level,
    event,
    ...(sanitize(fields) as Record<string, unknown>),
  };
  const line = JSON.stringify(payload);
  if (level === "error" || level === "warn") {
    console.error(line);
  } else {
    console.log(line);
  }
}

/** 记录一次操作耗时（毫秒）。 */
export function logTimedEvent(
  event: string,
  startedAt: number,
  fields: Record<string, unknown> = {},
  level: LogLevel = "info",
): void {
  logEvent(event, { ...fields, durationMs: Date.now() - startedAt }, level);
}

export function safeErrorSummary(error: unknown): { name: string; message: string } {
  if (error instanceof Error) {
    return { name: error.name, message: error.message.slice(0, 300) };
  }
  return { name: "UnknownError", message: String(error).slice(0, 300) };
}
