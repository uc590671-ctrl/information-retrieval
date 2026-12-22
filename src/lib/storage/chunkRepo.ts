import type { Chunk } from "@/lib/domain/types";
import { getDb, asNullableNumber, asNumber, asString, parseJsonColumn, row, rows, run } from "./db";

export function mapChunk(raw: Record<string, unknown>): Chunk {
  const chunk: Chunk = {
    id: asString(raw.id),
    documentId: asString(raw.document_id),
    knowledgeBaseId: asString(raw.knowledge_base_id),
    indexVersionId: asString(raw.index_version_id),
    chunkIndex: asNumber(raw.chunk_index),
    text: asString(raw.text),
    tokenCount: asNumber(raw.token_count),
    metadata: parseJsonColumn<Record<string, unknown>>(raw.metadata_json, {}),
    createdAt: asString(raw.created_at),
  };
  const pageNumber = asNullableNumber(raw.page_number);
  const pageStart = asNullableNumber(raw.page_start);
  const pageEnd = asNullableNumber(raw.page_end);
  const startOffset = asNullableNumber(raw.start_offset);
  const endOffset = asNullableNumber(raw.end_offset);
  if (pageNumber !== null) chunk.pageNumber = pageNumber;
  if (pageStart !== null) chunk.pageStart = pageStart;
  if (pageEnd !== null) chunk.pageEnd = pageEnd;
  if (startOffset !== null) chunk.startOffset = startOffset;
  if (endOffset !== null) chunk.endOffset = endOffset;
  return chunk;
}

export function insertChunks(chunks: Chunk[]): void {
  if (chunks.length === 0) return;
  // 每个索引批次 prepare 一次即可；批量插入必须在事务中调用。
  const stmt = getDb().prepare(
    `INSERT INTO chunks
      (id, document_id, knowledge_base_id, index_version_id, chunk_index, text,
       page_number, page_start, page_end, start_offset, end_offset, token_count,
       metadata_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const chunk of chunks) {
    stmt.run(
      chunk.id,
      chunk.documentId,
      chunk.knowledgeBaseId,
      chunk.indexVersionId,
      chunk.chunkIndex,
      chunk.text,
      chunk.pageNumber ?? null,
      chunk.pageStart ?? null,
      chunk.pageEnd ?? null,
      chunk.startOffset ?? null,
      chunk.endOffset ?? null,
      chunk.tokenCount,
      JSON.stringify(chunk.metadata ?? {}),
      chunk.createdAt,
    );
  }
}

export function getChunk(id: string): Chunk | undefined {
  const raw = row(`SELECT * FROM chunks WHERE id = ?`, id);
  return raw ? mapChunk(raw) : undefined;
}

export function getChunksByIds(ids: string[]): Chunk[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const raw = rows(`SELECT * FROM chunks WHERE id IN (${placeholders})`, ...ids);
  const byId = new Map(raw.map((r) => [asString(r.id), mapChunk(r)]));
  return ids.map((id) => byId.get(id)).filter((c): c is Chunk => c !== undefined);
}

export interface ActiveChunkWithFilename {
  chunk: Chunk;
  filename: string;
}

function activeFilterSql(alias = "c"): string {
  return `
    JOIN document_index_versions v
      ON v.id = ${alias}.index_version_id AND v.state = 'active'
    JOIN documents d
      ON d.id = ${alias}.document_id AND d.status = 'completed'
  `;
}

/** 只返回 active 版本且文档 completed 的 chunk（带文件名）。 */
export function getActiveChunksWithFilenamesByIds(
  ids: string[],
  knowledgeBaseId?: string,
): ActiveChunkWithFilename[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => "?").join(",");
  const params: unknown[] = [...ids];
  let kbClause = "";
  if (knowledgeBaseId) {
    kbClause = "AND c.knowledge_base_id = ?";
    params.push(knowledgeBaseId);
  }
  const raw = rows(
    `SELECT c.*, d.filename AS _filename
     FROM chunks c
     ${activeFilterSql("c")}
     WHERE c.id IN (${placeholders}) ${kbClause}`,
    ...params,
  );
  const byId = new Map(
    raw.map((r) => [asString(r.id), { chunk: mapChunk(r), filename: asString(r._filename) }]),
  );
  return ids
    .map((id) => byId.get(id))
    .filter((x): x is ActiveChunkWithFilename => x !== undefined);
}

export function listChunksByVersion(indexVersionId: string): Chunk[] {
  return rows(
    `SELECT * FROM chunks WHERE index_version_id = ? ORDER BY chunk_index ASC`,
    indexVersionId,
  ).map(mapChunk);
}

export function countChunksByVersion(indexVersionId: string): number {
  const raw = row(
    `SELECT COUNT(*) AS c FROM chunks WHERE index_version_id = ?`,
    indexVersionId,
  );
  return asNumber(raw?.c);
}

export function countActiveChunksForDocument(documentId: string): number {
  const raw = row(
    `SELECT COUNT(*) AS c FROM chunks c ${activeFilterSql("c")} WHERE c.document_id = ?`,
    documentId,
  );
  return asNumber(raw?.c);
}

/** 空库不需要调用查询改写和 HyDE 模型，找到首个活动片段即可停止。 */
export function hasActiveChunksForKb(knowledgeBaseId: string): boolean {
  return !!row(
    `SELECT 1 FROM chunks c ${activeFilterSql("c")} WHERE c.knowledge_base_id = ? LIMIT 1`,
    knowledgeBaseId,
  );
}

export function countActiveChunksForKb(knowledgeBaseId: string): number {
  const raw = row(
    `SELECT COUNT(*) AS c FROM chunks c ${activeFilterSql("c")} WHERE c.knowledge_base_id = ?`,
    knowledgeBaseId,
  );
  return asNumber(raw?.c);
}

/** 删除某文档全部版本的 chunk（正常删除流程用；请按 version purge 以便同步 FTS）。 */
export function deleteChunksByDocument(documentId: string): void {
  run(`DELETE FROM chunks WHERE document_id = ?`, documentId);
}

/** 所有 active chunk（用于导出/调试/统计）。 */
export function listActiveChunksForKb(knowledgeBaseId: string): Chunk[] {
  return rows(
    `SELECT c.* FROM chunks c ${activeFilterSql("c")}
     WHERE c.knowledge_base_id = ? ORDER BY c.document_id ASC, c.chunk_index ASC`,
    knowledgeBaseId,
  ).map(mapChunk);
}
