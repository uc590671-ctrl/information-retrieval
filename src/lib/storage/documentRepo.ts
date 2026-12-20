import { newId, nowIso } from "@/lib/domain/ids";
import type { DocumentRecord, DocumentStatus } from "@/lib/domain/types";
import { asNullableNumber, asNullableString, asNumber, asString, row, rows, run } from "./db";

function mapDocument(raw: Record<string, unknown>): DocumentRecord {
  return {
    id: asString(raw.id),
    knowledgeBaseId: asString(raw.knowledge_base_id),
    filename: asString(raw.filename),
    mimeType: asString(raw.mime_type),
    sizeBytes: asNumber(raw.size_bytes),
    fileHash: asString(raw.file_hash),
    storagePath: asString(raw.storage_path),
    status: asString(raw.status) as DocumentStatus,
    errorCode: asNullableString(raw.error_code),
    errorMessage: asNullableString(raw.error_message),
    attemptId: asNullableString(raw.attempt_id),
    progressStage: asNullableString(raw.progress_stage),
    pageCount: asNullableNumber(raw.page_count),
    createdAt: asString(raw.created_at),
    updatedAt: asString(raw.updated_at),
  };
}

export interface CreateDocumentInput {
  id?: string;
  knowledgeBaseId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  fileHash: string;
  storagePath: string;
  attemptId: string;
  idempotencyKey?: string | null;
  status?: DocumentStatus;
}

export function createDocument(input: CreateDocumentInput): DocumentRecord {
  const now = nowIso();
  const id = input.id ?? newId("doc");
  run(
    `INSERT INTO documents
      (id, knowledge_base_id, filename, mime_type, size_bytes, file_hash, storage_path,
       idempotency_key, status, attempt_id, progress_stage, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    input.knowledgeBaseId,
    input.filename,
    input.mimeType,
    input.sizeBytes,
    input.fileHash,
    input.storagePath,
    input.idempotencyKey ?? null,
    input.status ?? "queued",
    input.attemptId,
    input.status === "processing" ? "parsing" : "queued",
    now,
    now,
  );
  return getDocument(id)!;
}

export function getDocument(id: string): DocumentRecord | undefined {
  const raw = row(`SELECT * FROM documents WHERE id = ?`, id);
  return raw ? mapDocument(raw) : undefined;
}

export function listDocuments(
  knowledgeBaseId: string,
  opts: { limit?: number; offset?: number } = {},
): DocumentRecord[] {
  const limit = Math.min(Math.max(opts.limit ?? 500, 1), 500);
  const offset = Math.max(opts.offset ?? 0, 0);
  return rows(
    `SELECT * FROM documents WHERE knowledge_base_id = ?
     ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
    knowledgeBaseId,
    limit,
    offset,
  ).map(mapDocument);
}

export function countDocuments(knowledgeBaseId: string): number {
  const raw = row(
    `SELECT COUNT(*) AS c FROM documents WHERE knowledge_base_id = ?`,
    knowledgeBaseId,
  );
  return asNumber(raw?.c);
}

export function findDocumentByIdempotencyKey(
  knowledgeBaseId: string,
  idempotencyKey: string,
): DocumentRecord | undefined {
  const raw = row(
    `SELECT * FROM documents WHERE knowledge_base_id = ? AND idempotency_key = ?`,
    knowledgeBaseId,
    idempotencyKey,
  );
  return raw ? mapDocument(raw) : undefined;
}

/** 同知识库、同文件名、同内容哈希且处于活跃/完成/排队状态的重复上传。 */
export function findActiveDuplicate(
  knowledgeBaseId: string,
  filename: string,
  fileHash: string,
): DocumentRecord | undefined {
  const raw = row(
    `SELECT * FROM documents
     WHERE knowledge_base_id = ? AND filename = ? AND file_hash = ?
       AND status IN ('queued','processing','completed')
     ORDER BY created_at ASC LIMIT 1`,
    knowledgeBaseId,
    filename,
    fileHash,
  );
  return raw ? mapDocument(raw) : undefined;
}

/** queued -> processing；必须 attemptId 匹配，防旧任务/删除竞态覆盖。 */
export function claimQueuedDocumentForProcessing(id: string, attemptId: string): boolean {
  const now = nowIso();
  const result = run(
    `UPDATE documents SET status = 'processing', progress_stage = 'parsing',
       error_code = NULL, error_message = NULL, updated_at = ?
     WHERE id = ? AND status = 'queued' AND attempt_id = ?`,
    now,
    id,
    attemptId,
  );
  return result.changes === 1;
}

export function updateDocumentProgress(
  id: string,
  attemptId: string,
  stage: string,
): boolean {
  const result = run(
    `UPDATE documents SET progress_stage = ?, updated_at = ?
     WHERE id = ? AND attempt_id = ? AND status = 'processing'`,
    stage,
    nowIso(),
    id,
    attemptId,
  );
  return result.changes === 1;
}

export function markDocumentFailed(
  id: string,
  attemptId: string,
  errorCode: string,
  errorMessage: string,
): boolean {
  const result = run(
    `UPDATE documents SET status = 'failed', progress_stage = NULL,
       error_code = ?, error_message = ?, updated_at = ?
     WHERE id = ? AND attempt_id = ? AND status IN ('queued','processing')`,
    errorCode,
    errorMessage,
    nowIso(),
    id,
    attemptId,
  );
  return result.changes === 1;
}

/** 必须在激活新索引版本的同一事务中调用。 */
export function markDocumentCompleted(
  id: string,
  attemptId: string,
  pageCount: number | null,
): boolean {
  const result = run(
    `UPDATE documents SET status = 'completed', progress_stage = 'completed',
       error_code = NULL, error_message = NULL, page_count = ?, updated_at = ?
     WHERE id = ? AND attempt_id = ? AND status = 'processing'`,
    pageCount,
    nowIso(),
    id,
    attemptId,
  );
  return result.changes === 1;
}

export function updateDocumentPageCount(id: string, pageCount: number | null): void {
  run(`UPDATE documents SET page_count = ? WHERE id = ?`, pageCount, id);
}

/** 删除入口：先原子切到 deleting，让所有查询立刻排除该文档。 */
export function markDocumentDeleting(id: string): boolean {
  const result = run(
    `UPDATE documents SET status = 'deleting', updated_at = ?
     WHERE id = ? AND status != 'deleting'`,
    nowIso(),
    id,
  );
  return result.changes === 1;
}

export function deleteDocumentRecord(id: string): void {
  run(`DELETE FROM documents WHERE id = ?`, id);
}

/** 失败文档显式重试：分配新 attemptId；旧 attempt 不再能写状态。 */
export function requeueFailedDocument(id: string, newAttemptId: string): boolean {
  const now = nowIso();
  const result = run(
    `UPDATE documents SET status = 'queued', attempt_id = ?, progress_stage = 'queued',
       error_code = NULL, error_message = NULL, updated_at = ?
     WHERE id = ? AND status = 'failed'`,
    newAttemptId,
    now,
    id,
  );
  return result.changes === 1;
}

/** 重建索引：把 completed 文档绑定到新 attempt（状态保持 completed）。 */
export function bindDocumentAttempt(id: string, newAttemptId: string): boolean {
  const result = run(
    `UPDATE documents SET attempt_id = ?, updated_at = ?
     WHERE id = ? AND status = 'completed'`,
    newAttemptId,
    nowIso(),
    id,
  );
  return result.changes === 1;
}

export function resetProcessingDocumentsToQueued(): number {
  const result = run(
    `UPDATE documents SET status = 'queued', progress_stage = 'queued', updated_at = ?
     WHERE status = 'processing'`,
    nowIso(),
  );
  return result.changes;
}

export function listDocumentsByStatus(status: DocumentStatus): DocumentRecord[] {
  return rows(`SELECT * FROM documents WHERE status = ? ORDER BY created_at ASC`, status).map(
    mapDocument,
  );
}

export function getDocumentPageCount(id: string): number | null {
  const raw = row(`SELECT page_count FROM documents WHERE id = ?`, id);
  return asNullableNumber(raw?.page_count);
}
