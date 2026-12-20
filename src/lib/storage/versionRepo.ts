import { nowIso } from "@/lib/domain/ids";
import type {
  DocumentIndexVersion,
  IndexManifest,
  IndexVersionState,
} from "@/lib/domain/types";
import {
  asNullableString,
  asNumber,
  asString,
  parseJsonColumn,
  row,
  rows,
  run,
  withTransaction,
} from "./db";

function mapVersion(raw: Record<string, unknown>): DocumentIndexVersion {
  const manifest = parseJsonColumn<IndexManifest>(
    raw.manifest_json,
    {
      documentId: asString(raw.document_id),
      fileHash: "",
      parserVersion: "",
      chunkerVersion: "",
      chunkConfigHash: "",
      tokenizerVersion: "",
      bm25TokenizerVersion: "",
      embeddingModel: asString(raw.embedding_model),
      embeddingDimensions: asNumber(raw.embedding_dimensions),
      manifestHash: asString(raw.manifest_hash),
    },
  );
  return {
    id: asString(raw.id),
    documentId: asString(raw.document_id),
    knowledgeBaseId: asString(raw.knowledge_base_id),
    manifest,
    embeddingModel: asString(raw.embedding_model),
    embeddingDimensions: asNumber(raw.embedding_dimensions),
    tokenizerVersion: asString(raw.tokenizer_version),
    chunkConfigHash: asString(raw.chunk_config_hash),
    state: asString(raw.state) as IndexVersionState,
    createdAt: asString(raw.created_at),
    activatedAt: asNullableString(raw.activated_at),
    retiredAt: asNullableString(raw.retired_at),
  };
}

export interface CreateIndexVersionInput {
  id: string;
  documentId: string;
  knowledgeBaseId: string;
  manifest: IndexManifest;
  state?: IndexVersionState;
  createdAt?: string;
}

export function createIndexVersion(input: CreateIndexVersionInput): DocumentIndexVersion {
  const now = input.createdAt ?? nowIso();
  run(
    `INSERT INTO document_index_versions
      (id, document_id, knowledge_base_id, manifest_json, manifest_hash,
       embedding_model, embedding_dimensions, tokenizer_version, chunk_config_hash,
       parser_version, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    input.id,
    input.documentId,
    input.knowledgeBaseId,
    JSON.stringify(input.manifest),
    input.manifest.manifestHash,
    input.manifest.embeddingModel,
    input.manifest.embeddingDimensions,
    input.manifest.tokenizerVersion,
    input.manifest.chunkConfigHash,
    input.manifest.parserVersion,
    input.state ?? "building",
    now,
  );
  return getIndexVersion(input.id)!;
}

export function getIndexVersion(id: string): DocumentIndexVersion | undefined {
  const raw = row(`SELECT * FROM document_index_versions WHERE id = ?`, id);
  return raw ? mapVersion(raw) : undefined;
}

export function getActiveVersion(documentId: string): DocumentIndexVersion | undefined {
  const raw = row(
    `SELECT * FROM document_index_versions WHERE document_id = ? AND state = 'active'`,
    documentId,
  );
  return raw ? mapVersion(raw) : undefined;
}

export function listIndexVersions(documentId: string): DocumentIndexVersion[] {
  return rows(
    `SELECT * FROM document_index_versions WHERE document_id = ? ORDER BY created_at DESC, id DESC`,
    documentId,
  ).map(mapVersion);
}

export function listBuildingVersions(documentId?: string): DocumentIndexVersion[] {
  if (documentId) {
    return rows(
      `SELECT * FROM document_index_versions WHERE state = 'building' AND document_id = ?`,
      documentId,
    ).map(mapVersion);
  }
  return rows(`SELECT * FROM document_index_versions WHERE state = 'building'`).map(mapVersion);
}

export interface ActiveEmbeddingInfo {
  embeddingModel: string;
  embeddingDimensions: number;
  documentId: string;
  versionId: string;
}

/** 知识库内所有 active 版本的 embedding 模型/维度（用于兼容性检查）。 */
export function listActiveEmbeddingInfo(knowledgeBaseId: string): ActiveEmbeddingInfo[] {
  const raw = rows(
    `SELECT DISTINCT v.embedding_model, v.embedding_dimensions, v.document_id, v.id AS version_id
     FROM document_index_versions v
     JOIN documents d ON d.id = v.document_id AND d.status = 'completed'
     WHERE v.knowledge_base_id = ? AND v.state = 'active'`,
    knowledgeBaseId,
  );
  return raw.map((r) => ({
    embeddingModel: asString(r.embedding_model),
    embeddingDimensions: asNumber(r.embedding_dimensions),
    documentId: asString(r.document_id),
    versionId: asString(r.version_id),
  }));
}

/** 将文档当前 active 版本置为 retired，返回旧版本 ID 列表（必须在事务内调用）。 */
export function retireActiveVersions(documentId: string): string[] {
  const old = rows(
    `SELECT id FROM document_index_versions WHERE document_id = ? AND state = 'active'`,
    documentId,
  ).map((r) => asString(r.id));
  if (old.length > 0) {
    run(
      `UPDATE document_index_versions SET state = 'retired', retired_at = ?
       WHERE document_id = ? AND state = 'active'`,
      nowIso(),
      documentId,
    );
  }
  return old;
}

/** 在已 retire 旧版本的事务中激活指定版本。 */
export function activateIndexVersion(versionId: string): void {
  run(
    `UPDATE document_index_versions SET state = 'active', activated_at = ?, retired_at = NULL
     WHERE id = ? AND state = 'building'`,
    nowIso(),
    versionId,
  );
}

/** 删除某版本的 FTS、BM25、向量、chunk 与版本记录（幂等）。 */
export function purgeIndexVersion(versionId: string): void {
  withTransaction(() => {
    run(`DELETE FROM chunk_fts WHERE index_version_id = ?`, versionId);
    run(`DELETE FROM bm25_postings WHERE index_version_id = ?`, versionId);
    run(`DELETE FROM bm25_docs WHERE index_version_id = ?`, versionId);
    run(`DELETE FROM vectors WHERE index_version_id = ?`, versionId);
    run(`DELETE FROM chunks WHERE index_version_id = ?`, versionId);
    run(`DELETE FROM document_index_versions WHERE id = ?`, versionId);
  });
}

/** 清理崩溃恢复遗留的所有 building 版本（幂等）。 */
export function purgeAllBuildingVersions(): number {
  const building = listBuildingVersions();
  for (const version of building) {
    purgeIndexVersion(version.id);
  }
  return building.length;
}

/** 清理文档全部索引版本及其关联数据（删除文档流程使用）。 */
export function purgeAllVersionsForDocument(documentId: string): void {
  const versions = listIndexVersions(documentId);
  for (const version of versions) {
    purgeIndexVersion(version.id);
  }
}

/** 清理已 retired（旧 active）版本数据（启动恢复与异步清理使用）。 */
export function purgeRetiredVersions(documentId?: string): number {
  const retired = documentId
    ? rows(
        `SELECT id FROM document_index_versions WHERE state = 'retired' AND document_id = ?`,
        documentId,
      ).map((r) => asString(r.id))
    : rows(`SELECT id FROM document_index_versions WHERE state = 'retired'`).map((r) =>
        asString(r.id),
      );
  for (const id of retired) {
    purgeIndexVersion(id);
  }
  return retired.length;
}

export function getVersionCountForDocument(documentId: string): number {
  const raw = row(
    `SELECT COUNT(*) AS c FROM document_index_versions WHERE document_id = ?`,
    documentId,
  );
  return asNumber(raw?.c);
}
