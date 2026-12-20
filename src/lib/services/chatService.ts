import { getConfig } from "@/lib/config";
import { AppError, toAppError } from "@/lib/domain/errors";
import { combineDegradationReasons } from "@/lib/domain/degradation";
import { queryHash } from "@/lib/domain/ids";
import type {
  ChatMessage,
  Citation,
  MessageRetrievalMeta,
  SearchHit,
} from "@/lib/domain/types";
import type { ChatRequest, ChatResponse } from "@/lib/api/contracts";
import { getKnowledgeBase } from "@/lib/storage/knowledgeBaseRepo";
import {
  appendMessage,
  createConversation,
  getConversation,
  listMessages,
  updateConversationTitle,
} from "@/lib/storage/conversationRepo";
import { recordRetrievalTrace } from "@/lib/storage/traceRepo";
import { getActiveChunksWithFilenamesByIds } from "@/lib/storage/chunkRepo";
import { getRuntimeContext } from "@/lib/runtime";
import {
  prepareRetrievalQuery,
  retrieve,
  selectRecentHistory,
  validateSearchOptions,
} from "@/lib/retrieval";
import {
  buildCitationObjects,
  filterAndDeduplicateHits,
  fitEvidenceToTokenBudget,
  generateGroundedAnswer,
  NO_EVIDENCE_ANSWER,
} from "@/lib/rag";
import { ensureWorker } from "@/lib/jobs/worker";
import { logEvent, logTimedEvent } from "@/lib/observability/logger";
import { buildRewriteInfo } from "./searchService";

function titleFromQuestion(question: string): string {
  const compact = question.replace(/\s+/g, " ").trim();
  const chars = Array.from(compact);
  if (chars.length <= 40) return compact || "新会话";
  return `${chars.slice(0, 40).join("")}…`;
}

/**
 * 聊天（完整 RAG）编排：
 * 校验 KB/会话 -> 读取并选择历史 -> 保存 user message -> 可选 rewrite -> 检索 ->
 * 过滤去重 -> token 预算证据 -> 受约束生成 -> 引用校验（仅真实 chunk） ->
 * 同事务保存 assistant 消息/引用/检索元数据 -> 返回回答与引用。
 *
 * 失败时：保留已保存的 user message，并追加一条 status='failed' 的 assistant 占位
 * （content 为空、含安全错误码/消息），绝不保存半截答案。
 */
export async function answerQuestion(
  knowledgeBaseId: string,
  request: ChatRequest,
  ctx: { requestId: string },
): Promise<ChatResponse> {
  const startedAt = Date.now();
  const runtime = getRuntimeContext();
  const config = runtime.config;
  ensureWorker();

  const kb = getKnowledgeBase(knowledgeBaseId);
  if (!kb) {
    throw new AppError("KNOWLEDGE_BASE_NOT_FOUND", "知识库不存在或已被删除。", {
      retryable: false,
    });
  }
  const question = request.question.trim();
  if (!question) {
    throw new AppError("INVALID_REQUEST", "问题不能为空。", { retryable: false });
  }
  const normalized = validateSearchOptions(
    {
      mode: request.mode,
      topK: request.topK,
      rewriteEnabled: request.rewriteEnabled,
      conversationId: request.conversationId,
      allowBm25Fallback: request.allowBm25Fallback,
    },
    config,
  );

  // 1) 会话归属校验 / 自动创建。
  let conversation = request.conversationId
    ? getConversation(request.conversationId)
    : undefined;
  if (request.conversationId) {
    if (!conversation || conversation.knowledgeBaseId !== knowledgeBaseId) {
      throw new AppError("CONVERSATION_NOT_FOUND", "会话不存在或不属于当前知识库。", {
        retryable: false,
      });
    }
  } else {
    conversation = createConversation(knowledgeBaseId, titleFromQuestion(question));
  }

  // 2) 先读历史（仅本请求开始前的 ok 消息），再保存当前 user message。
  const priorMessages = listMessages(conversation.id);
  if (
    priorMessages.length === 0 &&
    conversation.title === "新会话" &&
    question
  ) {
    updateConversationTitle(conversation.id, titleFromQuestion(question));
  }
  const priorChat: ChatMessage[] = priorMessages
    .filter((message) => message.status === "ok")
    .map((message) => ({ role: message.role, content: message.content }));
  const history = selectRecentHistory(priorChat, {
    maxMessages: config.rewrite.historyMessages,
    tokenBudget: config.rewrite.historyTokenBudget,
  });

  const conversationId = conversation.id;
  appendMessage({
    conversationId,
    role: "user",
    content: question,
    status: "ok",
  });

  // 3) 之后的失败都记录为 failed assistant，不覆盖 user 消息、不写入半成品答案。
  try {
    const deps = { config, embedding: runtime.embedding, llm: runtime.llm };
    const prepared = await prepareRetrievalQuery(
      question,
      history,
      {
        rewriteEnabled: normalized.rewriteEnabled,
        maxQueryChars: config.rewrite.maxQueryChars,
        maxHistoryMessages: config.rewrite.historyMessages,
        historyTokenBudget: config.rewrite.historyTokenBudget,
      },
      deps,
    );

    const result = await retrieve(prepared.queryUsed, knowledgeBaseId, {
      mode: normalized.mode,
      topK: normalized.topK,
      candidateK: normalized.candidateK,
      deps,
      allowBm25Fallback: normalized.allowBm25Fallback,
    });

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
    const rewrite = buildRewriteInfo(normalized.rewriteEnabled, question, prepared);

    const finalize = (args: {
      answer: string;
      citations: Citation[];
      warnings: string[];
      citationChunkIds: string[];
    }): ChatResponse => {
      const traceId = recordRetrievalTrace({
        requestId: ctx.requestId,
        mode: normalized.mode,
        originalQuery: question,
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
        citationChunkIds: args.citationChunkIds,
        rerankStatus: "none",
      });

      const retrievalSummary = {
        mode: normalized.mode,
        queryUsed: prepared.queryUsed,
        degraded,
        ...(degradationReason ? { degradationReason } : {}),
        hitCount: filtered.length,
      };
      const retrievalMeta: MessageRetrievalMeta = {
        ...retrievalSummary,
        ...(traceId ? { traceId } : {}),
      };

      appendMessage({
        conversationId,
        role: "assistant",
        content: args.answer,
        status: "ok",
        citations: args.citations,
        retrieval: retrievalMeta,
        errorCode: null,
        errorMessage: null,
      });

      logTimedEvent("chat_completed", startedAt, {
        requestId: ctx.requestId,
        knowledgeBaseId,
        conversationId,
        mode: normalized.mode,
        topK: normalized.topK,
        hitCount: filtered.length,
        citationCount: args.citations.length,
        degraded,
        degradationReason,
        rewriteApplied: prepared.rewritten,
        queryHash: queryHash(question),
        traceId,
        warningCount: args.warnings.length,
      });

      const response: ChatResponse = {
        conversationId,
        answer: args.answer,
        citations: args.citations,
        retrieval: retrievalSummary,
        rewrite,
        ...(args.warnings.length > 0 ? { warnings: args.warnings } : {}),
        traceId: traceId ?? null,
        mockMode: runtime.modelStatus.mockMode,
      };
      return response;
    };

    // 4) 无命中：固定答复，不调用答案生成 LLM（防编造）。
    if (filtered.length === 0) {
      return finalize({
        answer: NO_EVIDENCE_ANSWER,
        citations: [],
        warnings: [],
        citationChunkIds: [],
      });
    }

    // 5) token 预算内选择完整证据片段（不截断正文，支持按检索模式独立控制预算）。
    const modeBudget =
      config.rag.modeEvidenceTokenBudgets[normalized.mode] ??
      config.rag.evidenceTokenBudget;
    const evidence = fitEvidenceToTokenBudget(
      filtered as SearchHit[],
      modeBudget,
    );
    if (evidence.length === 0) {
      return finalize({
        answer: NO_EVIDENCE_ANSWER,
        citations: [],
        warnings: ["EVIDENCE_BUDGET_INSUFFICIENT"],
        citationChunkIds: [],
      });
    }

    // 6) 受约束生成 + 引用校验/修复。
    const generated = await generateGroundedAnswer(question, evidence, history, deps);

    // 6.5) 生成期间可能发生文档删除/重建切换：任何 evidence 不再 live 时，
    // 不能把基于已删文档生成的 answer 返回或入库（否则 citations 为空但正文仍泄露已删内容）。
    const liveEvidence = getActiveChunksWithFilenamesByIds(
      evidence.map((item) => item.chunkId),
      knowledgeBaseId,
    );
    if (liveEvidence.length !== evidence.length) {
      return finalize({
        answer: NO_EVIDENCE_ANSWER,
        citations: [],
        warnings: ["EVIDENCE_REMOVED_DURING_GENERATION"],
        citationChunkIds: [],
      });
    }

    // 7) 引用对象只从数据库事实生成（不采信模型给出的文件名/页码/quote）。
    const citations = buildCitationObjects(generated.citedChunkIds, {
      knowledgeBaseId,
      evidence,
    });
    const warnings: string[] = [];
    if (generated.citationValidationFailed) {
      warnings.push("CITATION_VALIDATION_FAILED");
    }
    if (citations.length < generated.citedChunkIds.length) {
      warnings.push("CITATION_SOURCE_MISSING");
    }

    return finalize({
      answer: generated.answer,
      citations,
      warnings,
      citationChunkIds: citations.map((citation) => citation.chunkId),
    });
  } catch (error) {
    const appError = toAppError(error);
    try {
      appendMessage({
        conversationId,
        role: "assistant",
        content: "",
        status: "failed",
        errorCode: appError.code,
        errorMessage: appError.message,
        retrieval: null,
      });
    } catch {
      // 记录失败状态失败不影响错误返回。
    }
    logEvent(
      "chat_failed",
      {
        requestId: ctx.requestId,
        knowledgeBaseId,
        conversationId,
        mode: normalized.mode,
        errorCode: appError.code,
        retryable: appError.retryable,
        durationMs: Date.now() - startedAt,
      },
      "warn",
    );
    throw appError;
  }
}
