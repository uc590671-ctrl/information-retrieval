import { AppError } from "@/lib/domain/errors";
import { asNumber, asString, getDb, row, rows, run } from "./db";
import { cosineSimilarity, validateEmbedding } from "@/lib/retrieval/math";

export interface VectorEntry {
  chunkId: string;
  documentId: string;
  knowledgeBaseId: string;
  indexVersionId: string;
  embeddingModel: string;
  dimensions: number;
  vector: number[];
}

export interface VectorStoreSearchOptions {
  knowledgeBaseId: string;
  vector: number[];
  limit: number;
  /** 可选：仅在该模型/维度下搜索（调用方先做兼容性校验）。 */
  embeddingModel?: string;
  dimensions?: number;
}

export interface VectorSearchResult {
  chunkId: string;
  documentId: string;
  indexVersionId: string;
  chunkIndex: number;
  score: number;
}

/**
 * 向量存储抽象。默认实现为 SQLite 持久化的精确余弦扫描；
 * 后续可替换为 SQLite 向量扩展或外部向量库而不影响检索层。
 */
export interface VectorStore {
  upsertVectors(entries: VectorEntry[]): void;
  searchVectors(options: VectorStoreSearchOptions): VectorSearchResult[];
  deleteVectorsByDocument(documentId: string): void;
  deleteVectorsByVersion(indexVersionId: string): void;
}

function vectorToBlob(vector: number[]): Uint8Array {
  const float32 = Float32Array.from(vector);
  return new Uint8Array(float32.buffer, float32.byteOffset, float32.byteLength);
}

function blobToVector(blob: unknown): Float32Array {
  if (blob instanceof Uint8Array) {
    const copy = blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength);
    return new Float32Array(copy);
  }
  if (blob instanceof ArrayBuffer) {
    return new Float32Array(blob);
  }
  if (ArrayBuffer.isView(blob)) {
    const view = blob as ArrayBufferView;
    return new Float32Array(view.buffer, view.byteOffset, Math.floor(view.byteLength / 4));
  }
  throw new AppError("EMBEDDING_FAILED", "向量存储格式损坏。", { retryable: false });
}

export const sqliteVectorStore: VectorStore = {
  upsertVectors(entries: VectorEntry[]): void {
    if (entries.length === 0) return;
    const stmt = getDb().prepare(
      `INSERT INTO vectors
        (chunk_id, document_id, knowledge_base_id, index_version_id, embedding_model, dimensions, vector, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chunk_id) DO UPDATE SET
         vector = excluded.vector,
         embedding_model = excluded.embedding_model,
         dimensions = excluded.dimensions,
         index_version_id = excluded.index_version_id`,
    );
    const now = new Date().toISOString();
    for (const entry of entries) {
      validateEmbedding(entry.vector, entry.dimensions);
      stmt.run(
        entry.chunkId,
        entry.documentId,
        entry.knowledgeBaseId,
        entry.indexVersionId,
        entry.embeddingModel,
        entry.dimensions,
        vectorToBlob(entry.vector),
        now,
      );
    }
  },

  searchVectors(options: VectorStoreSearchOptions): VectorSearchResult[] {
    const queryVector = validateEmbedding(options.vector);
    const params: unknown[] = [options.knowledgeBaseId];
    let extra = "";
    if (options.embeddingModel !== undefined) {
      extra += " AND v.embedding_model = ?";
      params.push(options.embeddingModel);
    }
    if (options.dimensions !== undefined) {
      extra += " AND v.dimensions = ?";
      params.push(options.dimensions);
    }
    const raw = rows(
      `SELECT v.chunk_id, v.document_id, v.index_version_id, v.vector, v.dimensions, c.chunk_index
       FROM vectors v
       JOIN chunks c ON c.id = v.chunk_id
       JOIN document_index_versions iv ON iv.id = c.index_version_id AND iv.state = 'active'
       JOIN documents d ON d.id = c.document_id AND d.status = 'completed'
       WHERE v.knowledge_base_id = ? ${extra}`,
      ...params,
    );

    const results: VectorSearchResult[] = [];
    for (const r of raw) {
      const dimensions = asNumber(r.dimensions);
      const vector = blobToVector(r.vector);
      if (vector.length !== dimensions || vector.length !== queryVector.length) {
        // 单个损坏向量不参与排序；索引写入时的 validateEmbedding 已阻止正常路径出现该情况。
        continue;
      }
      try {
        const score = cosineSimilarity(queryVector, vector);
        if (!Number.isFinite(score)) continue;
        results.push({
          chunkId: asString(r.chunk_id),
          documentId: asString(r.document_id),
          indexVersionId: asString(r.index_version_id),
          chunkIndex: asNumber(r.chunk_index),
          score,
        });
      } catch {
        // 零向量/NaN 行被排除，不进入通用 SearchHit。
      }
    }
    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (a.documentId !== b.documentId) return a.documentId < b.documentId ? -1 : 1;
      return a.chunkIndex - b.chunkIndex;
    });
    return results.slice(0, Math.max(0, options.limit));
  },

  deleteVectorsByDocument(documentId: string): void {
    run(`DELETE FROM vectors WHERE document_id = ?`, documentId);
  },

  deleteVectorsByVersion(indexVersionId: string): void {
    run(`DELETE FROM vectors WHERE index_version_id = ?`, indexVersionId);
  },
};

export function upsertVectors(entries: VectorEntry[]): void {
  sqliteVectorStore.upsertVectors(entries);
}

export function searchVectors(options: VectorStoreSearchOptions): VectorSearchResult[] {
  return sqliteVectorStore.searchVectors(options);
}

export function deleteVectorsByDocument(documentId: string): void {
  sqliteVectorStore.deleteVectorsByDocument(documentId);
}

export function deleteVectorsByVersion(indexVersionId: string): void {
  sqliteVectorStore.deleteVectorsByVersion(indexVersionId);
}

export function countVectorsByVersion(indexVersionId: string): number {
  const raw = row(
    `SELECT COUNT(*) AS c FROM vectors WHERE index_version_id = ?`,
    indexVersionId,
  );
  return asNumber(raw?.c);
}
