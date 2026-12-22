import { getConfig, getModelStatus, type AppConfig } from "@/lib/config";
import type { ModelStatus } from "@/lib/domain/types";
import {
  createEmbeddingProvider,
  createLlmProvider,
} from "@/lib/providers";
import type { EmbeddingProvider, LlmProvider } from "@/lib/providers/types";
import { queryCacheFor } from "@/lib/retrieval/queryCache";

/** 检索/生成函数显式接收的依赖集合，便于单元测试注入 stub。 */
export interface RetrievalDeps {
  config: AppConfig;
  embedding: EmbeddingProvider | null;
  llm: LlmProvider | null;
  queryCache?: ReturnType<typeof queryCacheFor>;
}

export interface RuntimeContext extends RetrievalDeps {
  modelStatus: ModelStatus;
}

/**
 * 每次调用从当前 env 配置构造 provider；provider 本身无状态，构造开销可忽略。
 * 测试可通过 loadConfig 自行构造 deps，或在修改 env 后 resetConfigCache()。
 */
export function getRetrievalDeps(): RetrievalDeps {
  const config = getConfig();
  return {
    config,
    embedding: createEmbeddingProvider(config),
    llm: createLlmProvider(config),
  };
}

export function getRuntimeContext(knowledgeBaseId?: string): RuntimeContext {
  const deps = getRetrievalDeps();
  return {
    ...deps,
    ...(knowledgeBaseId ? { queryCache: queryCacheFor(deps.config, knowledgeBaseId) } : {}),
    modelStatus: getModelStatus(deps.config),
  };
}
