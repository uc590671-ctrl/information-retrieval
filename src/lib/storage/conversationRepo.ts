import { newId, nowIso } from "@/lib/domain/ids";
import type {
  Citation,
  Conversation,
  MessageRetrievalMeta,
  MessageRole,
  MessageStatus,
  StoredMessage,
} from "@/lib/domain/types";
import {
  asNumber,
  asString,
  parseJsonColumn,
  row,
  rows,
  run,
  withTransaction,
} from "./db";

export interface ConversationSummary extends Conversation {
  messageCount: number;
}

function mapConversation(raw: Record<string, unknown>): Conversation {
  return {
    id: asString(raw.id),
    knowledgeBaseId: asString(raw.knowledge_base_id),
    title: asString(raw.title),
    createdAt: asString(raw.created_at),
    updatedAt: asString(raw.updated_at),
  };
}

function mapMessage(raw: Record<string, unknown>): StoredMessage {
  return {
    id: asString(raw.id),
    conversationId: asString(raw.conversation_id),
    seq: asNumber(raw.seq),
    role: asString(raw.role) as MessageRole,
    content: asString(raw.content),
    status: asString(raw.status) as MessageStatus,
    citations: parseJsonColumn<Citation[]>(raw.citations_json, []),
    retrieval: parseJsonColumn<MessageRetrievalMeta | null>(raw.retrieval_json, null),
    errorCode: (raw.error_code as string | null) ?? null,
    errorMessage: (raw.error_message as string | null) ?? null,
    createdAt: asString(raw.created_at),
  };
}

export function createConversation(
  knowledgeBaseId: string,
  title = "新会话",
): Conversation {
  const now = nowIso();
  const conversation: Conversation = {
    id: newId("conv"),
    knowledgeBaseId,
    title: title.trim() || "新会话",
    createdAt: now,
    updatedAt: now,
  };
  run(
    `INSERT INTO conversations (id, knowledge_base_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
    conversation.id,
    conversation.knowledgeBaseId,
    conversation.title,
    conversation.createdAt,
    conversation.updatedAt,
  );
  return conversation;
}

export function getConversation(id: string): Conversation | undefined {
  const raw = row(`SELECT * FROM conversations WHERE id = ?`, id);
  return raw ? mapConversation(raw) : undefined;
}

export function listConversations(knowledgeBaseId: string): ConversationSummary[] {
  return rows(
    `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
     FROM conversations c WHERE c.knowledge_base_id = ?
     ORDER BY c.updated_at DESC, c.id DESC`,
    knowledgeBaseId,
  ).map((r) => ({
    ...mapConversation(r),
    messageCount: asNumber(r.message_count),
  }));
}

export function updateConversationTitle(id: string, title: string): void {
  run(
    `UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?`,
    title.trim().slice(0, 80) || "新会话",
    nowIso(),
    id,
  );
}

export function touchConversation(id: string): void {
  run(`UPDATE conversations SET updated_at = ? WHERE id = ?`, nowIso(), id);
}

/** 删除会话及其消息（文档不删除）；返回是否真实删除。 */
export function deleteConversation(id: string): boolean {
  const result = run(`DELETE FROM conversations WHERE id = ?`, id);
  return result.changes > 0;
}

export function listMessages(conversationId: string): StoredMessage[] {
  return rows(
    `SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC`,
    conversationId,
  ).map(mapMessage);
}

export interface AppendMessageInput {
  conversationId: string;
  role: MessageRole;
  content: string;
  status?: MessageStatus;
  citations?: Citation[];
  retrieval?: MessageRetrievalMeta | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

/** 追加消息（自动递增 seq），并在同一事务里更新会话的 updated_at。 */
export function appendMessage(input: AppendMessageInput): StoredMessage {
  return withTransaction(() => {
    const seqRaw = row(
      `SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM messages WHERE conversation_id = ?`,
      input.conversationId,
    );
    const seq = asNumber(seqRaw?.next_seq);
    const id = newId("msg");
    const now = nowIso();
    run(
      `INSERT INTO messages
        (id, conversation_id, seq, role, content, status, citations_json, retrieval_json,
         error_code, error_message, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.conversationId,
      seq,
      input.role,
      input.content,
      input.status ?? "ok",
      JSON.stringify(input.citations ?? []),
      input.retrieval ? JSON.stringify(input.retrieval) : null,
      input.errorCode ?? null,
      input.errorMessage ?? null,
      now,
    );
    run(
      `UPDATE conversations SET updated_at = ? WHERE id = ?`,
      now,
      input.conversationId,
    );
    return getMessage(id)!;
  });
}

export function getMessage(id: string): StoredMessage | undefined {
  const raw = row(`SELECT * FROM messages WHERE id = ?`, id);
  return raw ? mapMessage(raw) : undefined;
}

export function countMessages(conversationId: string): number {
  const raw = row(
    `SELECT COUNT(*) AS c FROM messages WHERE conversation_id = ?`,
    conversationId,
  );
  return asNumber(raw?.c);
}

/**
 * 历史选择：按时间保留最近 maxMessages 条、受 token 预算约束，
 * 只包含成功消息，并保证以 user 开头、user/assistant 交替合法。
 */
export function selectRecentHistoryMessages(
  conversationId: string,
  maxMessages: number,
  maxTokens: number,
  countTokens: (text: string) => number,
): StoredMessage[] {
  if (maxMessages <= 0) return [];
  const all = rows(
    `SELECT * FROM messages WHERE conversation_id = ? AND status = 'ok' ORDER BY seq ASC`,
    conversationId,
  ).map(mapMessage);
  const picked: StoredMessage[] = [];
  let tokens = 0;
  for (let i = all.length - 1; i >= 0 && picked.length < maxMessages; i -= 1) {
    const message = all[i];
    const cost = countTokens(message.content);
    if (tokens + cost > maxTokens && picked.length > 0) break;
    picked.push(message);
    tokens += cost;
  }
  picked.reverse();
  // 去掉开头孤立的 assistant，保证对话顺序从 user 开始。
  while (picked.length > 0 && picked[0].role !== "user") picked.shift();
  // 去掉末尾孤立的 user（无对应回答），避免重复当前问题或污染改写。
  while (picked.length > 0 && picked[picked.length - 1].role !== "assistant") picked.pop();
  return picked;
}
