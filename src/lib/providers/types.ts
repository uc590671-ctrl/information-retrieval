import type { ChatMessage } from "@/lib/domain/types";

// 兼容：部分调用方/测试会从 provider 类型入口取 ChatMessage；仅做类型再导出，不改变原有契约。
export type { ChatMessage } from "@/lib/domain/types";

/**
 * Provider 抽象：OpenAI 兼容实现与 mock 演示实现都遵循同一接口。
 * 超时/有限重试/错误映射由 provider 内部负责；调用方拿到的是 AppError。
 */

export interface EmbeddingProvider {
  embedDocuments(texts: string[]): Promise<number[][]>;
  embedQuery(text: string): Promise<number[]>;
  modelId(): string;
  dimensions(): number | undefined;
  isMock(): boolean;
}

export type LlmTask = "rewrite" | "hyde" | "answer" | "repair" | "generic";

export interface LlmEvidenceContext {
  citationId: string;
  chunkId: string;
  filename: string;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  text: string;
}

/** 结构化任务上下文：真实 provider 忽略它（仅用 messages 构造请求），mock 直接使用它生成确定性演示输出。 */
export interface LlmTaskContext {
  task?: LlmTask;
  question?: string;
  history?: ChatMessage[];
  evidence?: LlmEvidenceContext[];
  invalidCitationIds?: string[];
  originalQuestion?: string;
}

export interface LlmCompletionOptions {
  temperature?: number;
  maxTokens?: number;
  timeoutMs?: number;
  /** 让 mock provider 能识别任务类型；真实 provider 可忽略。 */
  task?: LlmTask;
  context?: LlmTaskContext;
  /** 期望返回 JSON（用于 OpenAI 兼容的 response_format）。 */
  json?: boolean;
}

export interface LlmProvider {
  complete(messages: ChatMessage[], options?: LlmCompletionOptions): Promise<string>;
  modelId(): string;
  isMock(): boolean;
}
