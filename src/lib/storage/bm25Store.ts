import type { Chunk } from "@/lib/domain/types";
import { getDb, asNumber, asString, row, rows, run } from "./db";
import {
  termFrequency,
  tokenizeForBm25,
  type Bm25TokenizeOptions,
} from "@/lib/retrieval/tokenize";

/**
 * BM25 存储层：
 * - `bm25_docs` 保存每个 chunk 的词项长度 doc_len；
 * - `bm25_postings` 保存 (chunk, term) -> tf；
 * - `chunk_fts` (FTS5) 保存预先用中文分词器切好的 token 串（空格连接），
 *   用于快速得到"词项命中候选集"。BM25 分值由检索层按配置的 k1/b 公式计算。
 */

export interface Bm25PostingRow {
  chunkId: string;
  documentId: string;
  chunkIndex: number;
  term: string;
  tf: number;
  docLen: number;
}

export interface Bm25CorpusStats {
  documentCount: number;
  avgDocLength: number;
}

/** 幂等写入一批 chunk 的 BM25 统计、倒排项与 FTS 词项索引。 */
export function upsertBm25Documents(
  chunks: Chunk[],
  options: Bm25TokenizeOptions = {},
): void {
  if (chunks.length === 0) return;
  const db = getDb();
  const now = new Date().toISOString();
  const insertDoc = db.prepare(
    `INSERT INTO bm25_docs (chunk_id, document_id, knowledge_base_id, index_version_id, doc_len, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(chunk_id) DO UPDATE SET doc_len = excluded.doc_len, index_version_id = excluded.index_version_id`,
  );
  const insertPosting = db.prepare(
    `INSERT INTO bm25_postings (chunk_id, knowledge_base_id, index_version_id, term, tf)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chunk_id, term) DO UPDATE SET tf = excluded.tf, index_version_id = excluded.index_version_id`,
  );
  const deleteFts = db.prepare(`DELETE FROM chunk_fts WHERE chunk_id = ?`);
  const insertFts = db.prepare(
    `INSERT INTO chunk_fts (tokens, chunk_id, knowledge_base_id, index_version_id) VALUES (?, ?, ?, ?)`,
  );

  for (const chunk of chunks) {
    const tokens = tokenizeForBm25(chunk.text, undefined, options);
    const tf = termFrequency(tokens);
    insertDoc.run(
      chunk.id,
      chunk.documentId,
      chunk.knowledgeBaseId,
      chunk.indexVersionId,
      tokens.length,
      now,
    );
    for (const [term, count] of tf) {
      insertPosting.run(chunk.id, chunk.knowledgeBaseId, chunk.indexVersionId, term, count);
    }
    deleteFts.run(chunk.id);
    if (tokens.length > 0) {
      insertFts.run(
        tokens.join(" "),
        chunk.id,
        chunk.knowledgeBaseId,
        chunk.indexVersionId,
      );
    }
  }
}

export function countBm25DocsByVersion(indexVersionId: string): number {
  const raw = row(
    `SELECT COUNT(*) AS c FROM bm25_docs WHERE index_version_id = ?`,
    indexVersionId,
  );
  return asNumber(raw?.c);
}

export function deleteBm25ByVersion(indexVersionId: string): void {
  run(`DELETE FROM bm25_postings WHERE index_version_id = ?`, indexVersionId);
  run(`DELETE FROM bm25_docs WHERE index_version_id = ?`, indexVersionId);
  run(`DELETE FROM chunk_fts WHERE index_version_id = ?`, indexVersionId);
}

/** 删除某文档所有版本的 BM25/FTS 记录。需在删除 chunks 之前调用。 */
export function deleteBm25Documents(documentId: string): void {
  const chunkIds = rows(
    `SELECT id FROM chunks WHERE document_id = ?`,
    documentId,
  ).map((r) => asString(r.id));
  for (const chunkId of chunkIds) {
    run(`DELETE FROM chunk_fts WHERE chunk_id = ?`, chunkId);
  }
  run(`DELETE FROM bm25_postings WHERE chunk_id IN (SELECT id FROM chunks WHERE document_id = ?)`, documentId);
  run(`DELETE FROM bm25_docs WHERE document_id = ?`, documentId);
}

function escapeFtsToken(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

/**
 * 通过 FTS5 得到命中任一查询词项的候选 chunk ID。
 * 查询词项由 tokenizeForBm25 产生（仅字母数字/CJK 词），因此可安全转义后作为 FTS5 查询串。
 */
export function findBm25CandidateChunkIds(
  knowledgeBaseId: string,
  terms: string[],
): string[] {
  if (terms.length === 0) return [];
  const matchExpression = terms.map(escapeFtsToken).join(" OR ");
  const raw = rows(
    `SELECT f.chunk_id AS chunk_id
     FROM chunk_fts f
     JOIN chunks c ON c.id = f.chunk_id
     JOIN document_index_versions v ON v.id = c.index_version_id AND v.state = 'active'
     JOIN documents d ON d.id = c.document_id AND d.status = 'completed'
     WHERE chunk_fts MATCH ? AND f.knowledge_base_id = ?`,
    matchExpression,
    knowledgeBaseId,
  );
  return raw.map((r) => asString(r.chunk_id));
}

export function getBm25CorpusStats(knowledgeBaseId: string): Bm25CorpusStats {
  const raw = row(
    `SELECT COUNT(*) AS n, COALESCE(SUM(b.doc_len), 0) AS total_len
     FROM bm25_docs b
     JOIN chunks c ON c.id = b.chunk_id
     JOIN document_index_versions v ON v.id = c.index_version_id AND v.state = 'active'
     JOIN documents d ON d.id = c.document_id AND d.status = 'completed'
     WHERE b.knowledge_base_id = ?`,
    knowledgeBaseId,
  );
  const documentCount = asNumber(raw?.n);
  const totalLen = asNumber(raw?.total_len);
  return {
    documentCount,
    avgDocLength: documentCount > 0 ? totalLen / documentCount : 0,
  };
}

/**
 * 读取 active 索引版本中、给定查询词项的 posting。
 * 只返回候选集合内的行（候选由 FTS5 产生），保证不触碰已删除/未完成文档。
 */
export function getBm25Postings(
  knowledgeBaseId: string,
  terms: string[],
  candidateChunkIds: string[],
): Bm25PostingRow[] {
  if (terms.length === 0 || candidateChunkIds.length === 0) return [];
  const candidateSet = new Set(candidateChunkIds);
  const termPlaceholders = terms.map(() => "?").join(",");
  const raw = rows(
    `SELECT p.chunk_id AS chunk_id, p.term AS term, p.tf AS tf, b.doc_len AS doc_len,
            c.chunk_index AS chunk_index, c.document_id AS document_id
     FROM bm25_postings p
     JOIN bm25_docs b ON b.chunk_id = p.chunk_id
     JOIN chunks c ON c.id = p.chunk_id
     JOIN document_index_versions v ON v.id = c.index_version_id AND v.state = 'active'
     JOIN documents d ON d.id = c.document_id AND d.status = 'completed'
     WHERE p.knowledge_base_id = ? AND p.term IN (${termPlaceholders})`,
    knowledgeBaseId,
    ...terms,
  );
  return raw
    .filter((r) => candidateSet.has(asString(r.chunk_id)))
    .map((r) => ({
      chunkId: asString(r.chunk_id),
      documentId: asString(r.document_id),
      chunkIndex: asNumber(r.chunk_index),
      term: asString(r.term),
      tf: asNumber(r.tf),
      docLen: asNumber(r.doc_len),
    }));
}
