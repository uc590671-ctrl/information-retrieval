import { newId, nowIso } from "@/lib/domain/ids";
import type { KnowledgeBase } from "@/lib/domain/types";
import { asNumber, asString, row, rows, run } from "./db";

export interface KnowledgeBaseWithCounts extends KnowledgeBase {
  documentCount: number;
  completedDocumentCount: number;
  conversationCount: number;
}

function mapKb(raw: Record<string, unknown>): KnowledgeBase {
  return {
    id: asString(raw.id),
    name: asString(raw.name),
    createdAt: asString(raw.created_at),
    updatedAt: asString(raw.updated_at),
  };
}

export function createKnowledgeBase(input: { name: string }): KnowledgeBase {
  const now = nowIso();
  const kb: KnowledgeBase = {
    id: newId("kb"),
    name: input.name,
    createdAt: now,
    updatedAt: now,
  };
  run(
    `INSERT INTO knowledge_bases (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    kb.id,
    kb.name,
    kb.createdAt,
    kb.updatedAt,
  );
  return kb;
}

export function getKnowledgeBase(id: string): KnowledgeBase | undefined {
  const raw = row(`SELECT * FROM knowledge_bases WHERE id = ?`, id);
  return raw ? mapKb(raw) : undefined;
}

export function listKnowledgeBases(): KnowledgeBaseWithCounts[] {
  const raw = rows(
    `SELECT k.*,
       (SELECT COUNT(*) FROM documents d WHERE d.knowledge_base_id = k.id) AS document_count,
       (SELECT COUNT(*) FROM documents d WHERE d.knowledge_base_id = k.id AND d.status = 'completed') AS completed_document_count,
       (SELECT COUNT(*) FROM conversations c WHERE c.knowledge_base_id = k.id) AS conversation_count
     FROM knowledge_bases k
     ORDER BY k.created_at DESC`,
  );
  return raw.map((r) => ({
    ...mapKb(r),
    documentCount: asNumber(r.document_count),
    completedDocumentCount: asNumber(r.completed_document_count),
    conversationCount: asNumber(r.conversation_count),
  }));
}

export function touchKnowledgeBase(id: string): void {
  run(`UPDATE knowledge_bases SET updated_at = ? WHERE id = ?`, nowIso(), id);
}
