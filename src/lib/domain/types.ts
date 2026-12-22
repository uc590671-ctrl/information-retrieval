/**
 * 领域类型：贯穿解析、切分、检索、RAG 与存储层的共享契约。
 * 所有分数统一为"越大越相关"；时间统一为 ISO 8601 字符串。
 */

export type RetrievalMode = "bm25" | "dense" | "hybrid" | "hyde";

export type DocumentStatus =
  | "queued"
  | "processing"
  | "completed"
  | "failed"
  | "deleting";

export type DocumentType = "pdf" | "docx" | "txt" | "markdown";

export type SearchSource = "bm25" | "dense" | "hyde_dense";

/** 单路检索来源或融合结果来源。 */
export type SearchHitSource = SearchSource | "hybrid";

export type IndexVersionState = "building" | "active" | "retired";

export type JobType = "index" | "rebuild";

export type JobStatus = "queued" | "running" | "completed" | "failed" | "cancelled";

export type MessageRole = "user" | "assistant";

export type MessageStatus = "ok" | "failed";

/** 知识库。 */
export interface KnowledgeBase {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

/** documents 表一行。 */
export interface DocumentRecord {
  id: string;
  knowledgeBaseId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  fileHash: string;
  storagePath: string;
  status: DocumentStatus;
  errorCode: string | null;
  errorMessage: string | null;
  attemptId: string | null;
  progressStage: string | null;
  pageCount: number | null;
  createdAt: string;
  updatedAt: string;
}

/** 与 API 返回一致、可安全展示的文档摘要。 */
export interface DocumentSummary {
  id: string;
  knowledgeBaseId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  status: DocumentStatus;
  progressStage: string | null;
  error: { code: string; message: string } | null;
  pageCount: number | null;
  chunkCount: number;
  createdAt: string;
  updatedAt: string;
  latestJob?: JobSummary | null;
}

export interface JobSummary {
  id: string;
  type: JobType;
  status: JobStatus;
  progressStage?: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  updatedAt: string;
}

/**
 * 切分后的 chunk（检索与引用使用的统一形态）。
 * 页码：pageNumber 仅当 chunk 只落在一页时给出；跨页 chunk 用 pageStart/pageEnd 表达。
 * 偏移为 UTF-16 code unit（仅当 chunk 能可靠映射回单页规范化文本时填写）。
 */
export interface Chunk {
  id: string;
  documentId: string;
  knowledgeBaseId: string;
  indexVersionId: string;
  chunkIndex: number;
  text: string;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  startOffset?: number;
  endOffset?: number;
  tokenCount: number;
  metadata: Record<string, unknown>;
  createdAt: string;
}

export interface ChunkDraft {
  /** 由 splitIntoChunks 生成的顺序（去重后从 0 重排）。 */
  chunkIndex: number;
  text: string;
  tokenCount: number;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  startOffset?: number;
  endOffset?: number;
  metadata: ChunkDraftMetadata;
}

export interface SourceLocation {
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  startOffset?: number;
  endOffset?: number;
  headingPath?: string[];
}

export interface ChunkDraftMetadata extends Record<string, unknown> {
  headingPath?: string[];
  paragraphStart?: number;
  paragraphEnd?: number;
  sourceLocations?: SourceLocation[];
  documentType?: DocumentType;
}

export interface IndexManifest {
  documentId: string;
  fileHash: string;
  parserVersion: string;
  chunkerVersion: string;
  chunkConfigHash: string;
  tokenizerVersion: string;
  bm25TokenizerVersion: string;
  embeddingModel: string;
  embeddingDimensions: number;
  manifestHash: string;
}

export interface DocumentIndexVersion {
  id: string;
  documentId: string;
  knowledgeBaseId: string;
  manifest: IndexManifest;
  embeddingModel: string;
  embeddingDimensions: number;
  tokenizerVersion: string;
  chunkConfigHash: string;
  state: IndexVersionState;
  createdAt: string;
  activatedAt: string | null;
  retiredAt: string | null;
}

/** 统一检索命中：融合后每 chunk 保留一条，并附带各路归因。 */
export interface SearchHit {
  chunk: Chunk;
  filename: string;
  /** 越大越相关。 */
  score: number;
  /** 当前列表内从 1 开始。 */
  rank: number;
  source: SearchHitSource;
  sourceRanks?: Partial<Record<SearchSource, number>>;
  sourceScores?: Partial<Record<SearchSource, number>>;
}

export interface RetrievalResult {
  mode: RetrievalMode;
  queryUsed: string;
  hits: SearchHit[];
  degraded: boolean;
  degradationReason?: string;
}

export interface Citation {
  citationId: string;
  chunkId: string;
  documentId: string;
  filename: string;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  quote: string;
}

export interface EvidenceItem {
  citationId: string;
  chunkId: string;
  documentId: string;
  filename: string;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  text: string;
  tokenCount: number;
  /** 本页原文中当前连续片段的起点，用于验证切块重叠。 */
  startOffset?: number;
  /** 仅当首尾与已入选的证据逐字重复时标明其所在的本轮引用编号。 */
  duplicatePrefixOf?: string;
  duplicateSuffixOf?: string;
}

export interface Conversation {
  id: string;
  knowledgeBaseId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoredMessage {
  id: string;
  conversationId: string;
  seq: number;
  role: MessageRole;
  content: string;
  status: MessageStatus;
  citations: Citation[];
  retrieval: MessageRetrievalMeta | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
}

export interface MessageRetrievalMeta {
  mode: RetrievalMode;
  queryUsed: string;
  degraded: boolean;
  degradationReason?: string;
  hitCount: number;
  traceId?: string;
}

/** 供 LLM 使用的消息结构。 */
export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

/** 文档解析输出：有序页面；DOCX/TXT/MD 可能没有 pageNumber。 */
export interface ExtractedPage {
  pageNumber?: number;
  text: string;
  headings?: string[];
}

export interface ExtractedDocument {
  pages: ExtractedPage[];
  metadata: {
    title?: string;
    author?: string;
    language?: string;
    pageCount?: number;
  };
  documentType: DocumentType;
  parserVersion: string;
  warnings?: string[];
}

export interface EmbeddedChunk {
  chunkIndex: number;
  text: string;
  vector: number[];
}

export interface IndexSummary {
  documentId: string;
  indexVersionId: string;
  chunkCount: number;
  embeddingModel: string;
  embeddingDimensions: number;
  tokenizerVersion: string;
  chunkConfigHash: string;
  manifestHash: string;
  reused: boolean;
  oldVersionRetired: boolean;
}

export interface UploadInputFile {
  filename: string;
  sizeBytes: number;
  bytes: Uint8Array;
}

export interface ValidatedUpload {
  displayName: string;
  safeFilename: string;
  extension: string;
  sizeBytes: number;
  candidateType: DocumentType;
  fileHash: string;
}

export interface PreparedQuery {
  originalQuestion: string;
  queryUsed: string;
  rewritten: boolean;
  degraded: boolean;
  degradationReason?: string;
}

export interface RewriteResult {
  rewrittenQuery: string;
  shouldUseHistory: boolean;
  rationale?: string;
  /** validateRewrite 判定不通过并回退原问题时为 true（内部字段，不直接展示）。 */
  validationFailed?: boolean;
  /** 校验失败原因码（内部使用）。 */
  validationIssue?: string;
}

export interface GeneratedAnswer {
  answer: string;
  citedChunkIds: string[];
  /** 模型输出里不在本次 evidence 中的引用（chunkId 或 citationId）。 */
  invalidCitationIds?: string[];
  /** 修复后仍存在未授权引用标记，已移除并需要在响应中标注。 */
  citationValidationFailed?: boolean;
  /** 是否调用过格式/引用修复。 */
  repaired?: boolean;
}

export interface CitationValidationResult {
  answer: string;
  citedChunkIds: string[];
  invalidCitationIds: string[];
  citationValidationFailed: boolean;
}

export interface NormalizedSearchOptions {
  mode: RetrievalMode;
  topK: number;
  candidateK: number;
  rewriteEnabled: boolean;
  conversationId?: string;
  allowBm25Fallback: boolean;
}

export interface ProviderStatus {
  provider: "openai-compatible" | "mock" | "none";
  model: string | null;
  configured: boolean;
  mock: boolean;
}

export interface ModelStatus {
  llm: ProviderStatus;
  embedding: ProviderStatus;
  mockMode: boolean;
  warnings: string[];
}
