import { AppError } from "@/lib/domain/errors";
import type {
  ConversationSummaryDTO,
  CreateConversationResponse,
  DeleteConversationResponse,
  GetConversationResponse,
  ListConversationsResponse,
} from "@/lib/api/contracts";
import { getKnowledgeBase } from "@/lib/storage/knowledgeBaseRepo";
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  listMessages,
} from "@/lib/storage/conversationRepo";
import { logEvent } from "@/lib/observability/logger";

function assertKnowledgeBase(knowledgeBaseId: string): void {
  if (!getKnowledgeBase(knowledgeBaseId)) {
    throw new AppError("KNOWLEDGE_BASE_NOT_FOUND", "知识库不存在或已被删除。", {
      retryable: false,
    });
  }
}

export function listConversationSummaries(
  knowledgeBaseId: string,
): ListConversationsResponse {
  assertKnowledgeBase(knowledgeBaseId);
  return { conversations: listConversations(knowledgeBaseId) };
}

export function createConversationForKnowledgeBase(
  knowledgeBaseId: string,
  title?: string,
): CreateConversationResponse {
  assertKnowledgeBase(knowledgeBaseId);
  const conversation = createConversation(knowledgeBaseId, title?.trim() || "新会话");
  const summary: ConversationSummaryDTO = { ...conversation, messageCount: 0 };
  logEvent("conversation_created", { knowledgeBaseId, conversationId: conversation.id });
  return { conversation: summary };
}

export function getConversationDetail(conversationId: string): GetConversationResponse {
  const conversation = getConversation(conversationId);
  if (!conversation) {
    throw new AppError("CONVERSATION_NOT_FOUND", "会话不存在或已被删除。", {
      retryable: false,
    });
  }
  const messages = listMessages(conversationId);
  return {
    conversation: { ...conversation, messageCount: messages.length },
    messages,
  };
}

/** 删除会话（幂等）；会话删除不影响文档与索引。 */
export function deleteConversationById(
  conversationId: string,
): DeleteConversationResponse {
  const conversation = getConversation(conversationId);
  if (!conversation) {
    return { conversationId, deleted: false };
  }
  const deleted = deleteConversation(conversationId);
  if (deleted) {
    logEvent("conversation_deleted", {
      conversationId,
      knowledgeBaseId: conversation.knowledgeBaseId,
    });
  }
  return { conversationId, deleted };
}
