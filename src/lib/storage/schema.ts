/**
 * SQLite schema（node:sqlite 内置驱动 + FTS5）。
 *
 * 索引数据按 document_index_versions 做版本隔离：building -> active -> retired，
 * 检索只读取 state='active' 的版本，且文档必须为 completed。
 */

export const SCHEMA_VERSION = 1;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS knowledge_bases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  knowledge_base_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  file_hash TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  idempotency_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','processing','completed','failed','deleting')),
  error_code TEXT,
  error_message TEXT,
  attempt_id TEXT,
  progress_stage TEXT,
  page_count INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_kb ON documents(knowledge_base_id, created_at);
CREATE INDEX IF NOT EXISTS idx_documents_status ON documents(status);
CREATE INDEX IF NOT EXISTS idx_documents_hash ON documents(knowledge_base_id, file_hash);
CREATE UNIQUE INDEX IF NOT EXISTS uq_documents_idempotency
  ON documents(knowledge_base_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS document_index_versions (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  knowledge_base_id TEXT NOT NULL,
  manifest_json TEXT NOT NULL,
  manifest_hash TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  embedding_dimensions INTEGER NOT NULL,
  tokenizer_version TEXT NOT NULL,
  chunk_config_hash TEXT NOT NULL,
  parser_version TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('building','active','retired')),
  created_at TEXT NOT NULL,
  activated_at TEXT,
  retired_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_div_doc_state ON document_index_versions(document_id, state);
CREATE UNIQUE INDEX IF NOT EXISTS uq_div_active_per_doc
  ON document_index_versions(document_id) WHERE state = 'active';

CREATE TABLE IF NOT EXISTS chunks (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  knowledge_base_id TEXT NOT NULL,
  index_version_id TEXT NOT NULL REFERENCES document_index_versions(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  text TEXT NOT NULL,
  page_number INTEGER,
  page_start INTEGER,
  page_end INTEGER,
  start_offset INTEGER,
  end_offset INTEGER,
  token_count INTEGER NOT NULL DEFAULT 0,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_version ON chunks(index_version_id, chunk_index);
CREATE INDEX IF NOT EXISTS idx_chunks_kb ON chunks(knowledge_base_id, index_version_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_chunks_version_index ON chunks(index_version_id, chunk_index);

CREATE TABLE IF NOT EXISTS vectors (
  chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL,
  knowledge_base_id TEXT NOT NULL,
  index_version_id TEXT NOT NULL,
  embedding_model TEXT NOT NULL,
  dimensions INTEGER NOT NULL,
  vector BLOB NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vectors_kb ON vectors(knowledge_base_id, index_version_id);
CREATE INDEX IF NOT EXISTS idx_vectors_doc ON vectors(document_id);
CREATE INDEX IF NOT EXISTS idx_vectors_version ON vectors(index_version_id);

CREATE TABLE IF NOT EXISTS bm25_docs (
  chunk_id TEXT PRIMARY KEY REFERENCES chunks(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL,
  knowledge_base_id TEXT NOT NULL,
  index_version_id TEXT NOT NULL,
  doc_len INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bm25_docs_kb ON bm25_docs(knowledge_base_id, index_version_id);
CREATE INDEX IF NOT EXISTS idx_bm25_docs_version ON bm25_docs(index_version_id);

CREATE TABLE IF NOT EXISTS bm25_postings (
  chunk_id TEXT NOT NULL REFERENCES chunks(id) ON DELETE CASCADE,
  knowledge_base_id TEXT NOT NULL,
  index_version_id TEXT NOT NULL,
  term TEXT NOT NULL,
  tf INTEGER NOT NULL,
  PRIMARY KEY (chunk_id, term)
);
CREATE INDEX IF NOT EXISTS idx_bm25_postings_term ON bm25_postings(knowledge_base_id, term);
CREATE INDEX IF NOT EXISTS idx_bm25_postings_version ON bm25_postings(index_version_id);

-- FTS5 仅用于"词项命中候选集"。分值由 TypeScript 按配置的 Okapi BM25 公式计算
-- （FTS5 内置 bm25() 的 k1/b 固定且返回负值，不直接当作相关度使用）。
CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
  tokens,
  chunk_id UNINDEXED,
  knowledge_base_id UNINDEXED,
  index_version_id UNINDEXED,
  tokenize = 'unicode61 remove_diacritics 0'
);

CREATE TABLE IF NOT EXISTS conversations (
  id TEXT PRIMARY KEY,
  knowledge_base_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversations_kb ON conversations(knowledge_base_id, updated_at);

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','failed')),
  citations_json TEXT NOT NULL DEFAULT '[]',
  retrieval_json TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_conv_seq ON messages(conversation_id, seq);
CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, seq);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL CHECK (type IN ('index','rebuild')),
  document_id TEXT NOT NULL,
  knowledge_base_id TEXT NOT NULL,
  attempt_id TEXT NOT NULL,
  request_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled')),
  progress_stage TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_jobs_doc ON jobs(document_id, created_at);

CREATE TABLE IF NOT EXISTS retrieval_traces (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  query_hash TEXT NOT NULL,
  query_used_hash TEXT NOT NULL,
  source_ranks_json TEXT NOT NULL,
  rrf_params_json TEXT NOT NULL,
  model_info_json TEXT NOT NULL,
  degraded INTEGER NOT NULL DEFAULT 0,
  degradation_reason TEXT,
  citation_chunk_ids_json TEXT NOT NULL DEFAULT '[]',
  rerank_status TEXT NOT NULL DEFAULT 'none',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_traces_created ON retrieval_traces(created_at);
`;
