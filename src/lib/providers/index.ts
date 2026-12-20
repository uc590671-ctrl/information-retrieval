/**
 * Provider 层公共入口：
 * - 工厂：createEmbeddingProvider / createLlmProvider（未配置返回 null，不伪造可用 provider）；
 * - 实现：OpenAI 兼容（openai.ts）与确定性 mock 演示（mock.ts）；
 * - 批量 embedding：embedChunks（embedding.ts）。
 */
import type { AppConfig } from "@/lib/config";
import { AppError } from "@/lib/domain/errors";
import { MockEmbeddingProvider, MockLlmProvider } from "./mock";
import { OpenAICompatibleEmbeddingProvider, OpenAICompatibleLlmProvider } from "./openai";
import type { EmbeddingProvider, LlmProvider } from "./types";

export { embedChunks } from "./embedding";
export { OpenAICompatibleEmbeddingProvider, OpenAICompatibleLlmProvider } from "./openai";
export { MockEmbeddingProvider, MockLlmProvider } from "./mock";
export type {
  EmbeddingProvider,
  LlmCompletionOptions,
  LlmEvidenceContext,
  LlmProvider,
  LlmTask,
  LlmTaskContext,
} from "./types";

/**
 * 按 config.embedding.provider 构造 provider：
 * - configured=false 或 provider="none" → null（调用方应提示未配置，不得伪造结果）；
 * - mock → MockEmbeddingProvider；openai-compatible → OpenAICompatibleEmbeddingProvider；
 * - 其他未知类型 → 抛 AppError("INVALID_CONFIG")。
 */
export function createEmbeddingProvider(config: AppConfig): EmbeddingProvider | null {
  if (!config.embedding.configured) return null;
  const kind: string = config.embedding.provider;
  switch (kind) {
    case "none":
      return null;
    case "mock":
      return new MockEmbeddingProvider(config);
    case "openai-compatible":
      return new OpenAICompatibleEmbeddingProvider(config);
    default:
      throw new AppError("INVALID_CONFIG", `不支持的 Embedding provider 类型：${kind}`, {
        httpStatus: 500,
      });
  }
}

/**
 * 按 config.llm.provider 构造 provider：
 * - configured=false 或 provider="none" → null；
 * - mock → MockLlmProvider；openai-compatible → OpenAICompatibleLlmProvider；
 * - 其他未知类型 → 抛 AppError("INVALID_CONFIG")。
 */
export function createLlmProvider(config: AppConfig): LlmProvider | null {
  if (!config.llm.configured) return null;
  const kind: string = config.llm.provider;
  switch (kind) {
    case "none":
      return null;
    case "mock":
      return new MockLlmProvider(config);
    case "openai-compatible":
      return new OpenAICompatibleLlmProvider(config);
    default:
      throw new AppError("INVALID_CONFIG", `不支持的 LLM provider 类型：${kind}`, {
        httpStatus: 500,
      });
  }
}
