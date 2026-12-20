import { getConfig } from "@/lib/config";
import { AppError } from "@/lib/domain/errors";
import { combineDegradationReasons } from "@/lib/domain/degradation";
import { queryHash } from "@/lib/domain/ids";
import type { ChatMessage, PreparedQuery, RetrievalResult, SearchHit } from "@/lib/domain/types";
import type {
  RewriteInfo,
  SearchHitDTO,
  SearchRequest,
  SearchResponse,
} from "@/lib/api/contracts";
import { getKnowledgeBase } from "@/lib/storage/knowledgeBaseRepo";
import { getConversation, listMessages } from "@/lib/storage/conversationRepo";
import { recordRetrievalTrace } from "@/lib/storage/traceRepo";
import { getRuntimeContext } from "@/lib/runtime";
import {
  prepareRetrievalQuery,
  retrieve,
  selectRecentHistory,
  validateSearchOptions,
} from "@/lib/retrieval";
import { filterAndDeduplicateHits } from "@/lib/rag";
import { logEvent, logTimedEvent } from "@/lib/observability/logger";

/** 读取某个会话（必须属于当前知识库）并选取最近历史消息（仅 status=ok）。 */
export function loadConversationHistory(
  conversationId: string,
  knowledgeBaseId: string,
  config = getConfig(),
): ChatMessage[] {
  const conversation = getConversation(conversationId);
  if (!conversation || conversation.knowledgeBaseId !== knowledgeBaseId) {
    throw new AppError("CONVERSATION_NOT_FOUND", "会话不存在或不属于当前知识库。", {
      retryable: false,
    });
  }
  const messages = listMessages(conversationId)
    .filter((message) => message.status === "ok")
    .map((message): ChatMessage => ({
      role: message.role,
      content: message.content,
    }));
  return selectRecentHistory(messages, {
    maxMessages: config.rewrite.historyMessages,
    tokenBudget: config.rewrite.historyTokenBudget,
  });
}

export function buildRewriteInfo(
  requested: boolean,
  originalQuery: string,
  prepared: PreparedQuery,
): RewriteInfo {
  return {
    requested,
    applied: prepared.rewritten,
    originalQuery,
    ...(prepared.degradationReason ? { reason: prepared.degradationReason } : {}),
  };
}

export function toSearchHitDTO(hit: SearchHit): SearchHitDTO {
  const dto: SearchHitDTO = {
    chunkId: hit.chunk.id,
    documentId: hit.chunk.documentId,
    filename: hit.filename,
    text: hit.chunk.text,
    score: hit.score,
    rank: hit.rank,
    source: hit.source,
  };
  if (hit.chunk.pageNumber !== undefined) dto.pageNumber = hit.chunk.pageNumber;
  if (hit.chunk.pageStart !== undefined) dto.pageStart = hit.chunk.pageStart;
  if (hit.chunk.pageEnd !== undefined) dto.pageEnd = hit.chunk.pageEnd;
  if (hit.sourceRanks) dto.sourceRanks = hit.sourceRanks;
  if (hit.sourceScores) dto.sourceScores = hit.sourceScores;
  return dto;
}

/**
 * Search API 服务：只做检索调试，不调用答案生成。
 * 流程：校验 -> 可选 rewrite -> retrieve(mode) -> 过滤去重 -> 截 topK -> 记录追踪。
 */
export async function searchKnowledgeBase(
  knowledgeBaseId: string,
  input: SearchRequest,
  ctx: { requestId: string },
): Promise<SearchResponse> {
  const startedAt = Date.now();
  const runtime = getRuntimeContext();
  const config = runtime.config;

  const kb = getKnowledgeBase(knowledgeBaseId);
  if (!kb) {
    throw new AppError("KNOWLEDGE_BASE_NOT_FOUND", "知识库不存在或已被删除。", {
      retryable: false,
    });
  }
  const query = input.query.trim();
  if (!query) {
    throw new AppError("INVALID_REQUEST", "检索问题不能为空。", { retryable: false });
  }

  const normalized = validateSearchOptions(
    {
      mode: input.mode,
      topK: input.topK,
      rewriteEnabled: input.rewriteEnabled,
      conversationId: input.conversationId,
      allowBm25Fallback: input.allowBm25Fallback,
    },
    config,
  );

  const deps = { config, embedding: runtime.embedding, llm: runtime.llm };
  const history = normalized.conversationId
    ? loadConversationHistory(normalized.conversationId, knowledgeBaseId, config)
    : [];

  const prepared = await prepareRetrievalQuery(
    query,
    history,
    {
      rewriteEnabled: normalized.rewriteEnabled,
      maxQueryChars: config.rewrite.maxQueryChars,
      maxHistoryMessages: config.rewrite.historyMessages,
      historyTokenBudget: config.rewrite.historyTokenBudget,
    },
    deps,
  );

  let result: RetrievalResult;
  try {
    result = await retrieve(prepared.queryUsed, knowledgeBaseId, {
      mode: normalized.mode,
      topK: normalized.topK,
      candidateK: normalized.candidateK,
      deps,
      allowBm25Fallback: normalized.allowBm25Fallback,
    });
  } catch (error) {
    logEvent(
      "search_failed",
      {
        requestId: ctx.requestId,
        knowledgeBaseId,
        mode: normalized.mode,
        errorCode: error instanceof AppError ? error.code : "INTERNAL_ERROR",
        durationMs: Date.now() - startedAt,
      },
      "warn",
    );
    throw error;
  }

  let degraded = result.degraded;
  let degradationReason = result.degradationReason;
  if (prepared.degraded) {
    degraded = true;
    degradationReason = combineDegradationReasons(
      prepared.degradationReason,
      degradationReason,
    );
  }

  const filtered = filterAndDeduplicateHits(result.hits, { knowledgeBaseId })
    .slice(0, normalized.topK)
    .map((hit, index) => ({ ...hit, rank: index + 1 }));

  const traceId = recordRetrievalTrace({
    requestId: ctx.requestId,
    mode: normalized.mode,
    originalQuery: query,
    queryUsed: prepared.queryUsed,
    hits: filtered,
    candidateK: normalized.candidateK,
    topK: normalized.topK,
    rrfK: config.retrieval.rrfK,
    rrfWeightBm25: config.retrieval.rrfWeightBm25,
    rrfWeightDense: config.retrieval.rrfWeightDense,
    llmModel: deps.llm?.modelId() ?? null,
    embeddingModel: deps.embedding?.modelId() ?? null,
    mockMode: runtime.modelStatus.mockMode,
    degraded,
    degradationReason,
    rerankStatus: "none",
  });

  const response: SearchResponse = {
    mode: normalized.mode,
    queryUsed: prepared.queryUsed,
    degraded,
    ...(degradationReason ? { degradationReason } : {}),
    hits: filtered.map(toSearchHitDTO),
    rewrite: buildRewriteInfo(normalized.rewriteEnabled, query, prepared),
    traceId: traceId ?? null,
    mockMode: runtime.modelStatus.mockMode,
  };

  logTimedEvent("search_completed", startedAt, {
    requestId: ctx.requestId,
    knowledgeBaseId,
    mode: normalized.mode,
    topK: normalized.topK,
    candidateK: normalized.candidateK,
    hitCount: filtered.length,
    degraded,
    degradationReason,
    rewriteApplied: prepared.rewritten,
    queryHash: queryHash(query),
    traceId,
  });
  return response;
}
