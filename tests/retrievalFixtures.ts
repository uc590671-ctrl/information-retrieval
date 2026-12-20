/**
 * 检索测试共用 fixture：
 * - 临时 DATA_DIR + env 隔离（每个测试文件独立进程、独立 SQLite 文件）；
 * - 通过真实存储层写入 KB / documents / active index versions / chunks /
 *   vectors / BM25（不绕过任何检索过滤条件）；
 * - 可注入的 embedding / LLM stub；
 * - 故障注入：临时重命名 bm25_docs 表使 BM25 路抛错（可恢复）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { countTokens } from "gpt-tokenizer";
import { getConfig, resetConfigCache, type AppConfig } from "@/lib/config";
import {
  makeChunkId,
  newId,
  nowIso,
  sha256Hex,
} from "@/lib/domain/ids";
import type {
  ChatMessage,
  Chunk,
  DocumentStatus,
  IndexManifest,
  IndexVersionState,
  SearchHit,
} from "@/lib/domain/types";
import type {
  EmbeddingProvider,
  LlmCompletionOptions,
  LlmProvider,
} from "@/lib/providers/types";
import { BM25_TOKENIZER_VERSION } from "@/lib/retrieval/tokenize";
import { upsertBm25Documents } from "@/lib/storage/bm25Store";
import { insertChunks } from "@/lib/storage/chunkRepo";
import { run, resetDbForTests } from "@/lib/storage/db";
import { createDocument } from "@/lib/storage/documentRepo";
import { createKnowledgeBase } from "@/lib/storage/knowledgeBaseRepo";
import { upsertVectors, type VectorEntry } from "@/lib/storage/vectorStore";
import { createIndexVersion } from "@/lib/storage/versionRepo";
import type { RetrievalDeps } from "@/lib/runtime";

export const TEST_EMBEDDING_MODEL = "test-embed-v1";
export const TEST_EMBEDDING_DIMS = 3;

const ENV_KEYS = [
  "DATA_DIR",
  "LLM_PROVIDER",
  "EMBEDDING_PROVIDER",
  "LOG_LEVEL",
  "RETRIEVAL_DEFAULT_TOP_K",
  "RETRIEVAL_MAX_TOP_K",
  "RETRIEVAL_CANDIDATE_K",
  "BM25_K1",
  "BM25_B",
  "RRF_K",
  "RRF_WEIGHT_BM25",
  "RRF_WEIGHT_DENSE",
  "MIN_DENSE_SCORE",
  "BM25_STOPWORDS_ENABLED",
] as const;

export interface RetrievalTestEnv {
  dataDir: string;
  /** 覆盖 env（undefined 表示删除）→ resetConfigCache → 返回新 config。 */
  setEnv(overrides: Record<string, string | undefined>): AppConfig;
  cleanup(): void;
}

const DEFAULT_ENV: Record<string, string | undefined> = {
  LLM_PROVIDER: "none",
  EMBEDDING_PROVIDER: "none",
  LOG_LEVEL: "error",
  RETRIEVAL_DEFAULT_TOP_K: "5",
  RETRIEVAL_MAX_TOP_K: "20",
  RETRIEVAL_CANDIDATE_K: "20",
  BM25_K1: "1.2",
  BM25_B: "0.75",
  RRF_K: "60",
  RRF_WEIGHT_BM25: "1",
  RRF_WEIGHT_DENSE: "1",
  BM25_STOPWORDS_ENABLED: "true",
  MIN_DENSE_SCORE: undefined,
  DATA_DIR: undefined,
};

export function setupRetrievalTestEnv(): RetrievalTestEnv {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doc-rag-retrieval-"));
  const saved: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];

  for (const key of ENV_KEYS) {
    const value = key === "DATA_DIR" ? dataDir : DEFAULT_ENV[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  resetDbForTests();
  resetConfigCache();
  getConfig();

  return {
    dataDir,
    setEnv(overrides) {
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetConfigCache();
      return getConfig();
    },
    cleanup() {
      resetDbForTests();
      for (const key of ENV_KEYS) {
        const value = saved[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      resetConfigCache();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

// ---------------------------------------------------------------------------
// 数据 fixture
// ---------------------------------------------------------------------------

export interface SeedChunkSpec {
  text: string;
  chunkIndex?: number;
  chunkId?: string;
  /** 该 chunk 的向量；不传则不写 vectors。 */
  vector?: number[];
}

export interface SeedDocumentSpec {
  documentId?: string;
  filename?: string;
  status?: DocumentStatus;
  versionId?: string;
  versionState?: IndexVersionState;
  embeddingModel?: string;
  embeddingDimensions?: number;
  skipBm25?: boolean;
  skipVectors?: boolean;
  bm25Stopwords?: boolean;
  chunks: SeedChunkSpec[];
}

export interface SeededDocument {
  documentId: string;
  indexVersionId: string;
  filename: string;
  chunks: Chunk[];
  embeddingModel: string;
  embeddingDimensions: number;
}

export function seedDocument(
  knowledgeBaseId: string,
  spec: SeedDocumentSpec,
  config: AppConfig = getConfig(),
): SeededDocument {
  const documentId = spec.documentId ?? newId("doc");
  const versionId = spec.versionId ?? newId("iv");
  const filename = spec.filename ?? `${documentId}.md`;
  const embeddingModel = spec.embeddingModel ?? TEST_EMBEDDING_MODEL;
  const embeddingDimensions = spec.embeddingDimensions ?? TEST_EMBEDDING_DIMS;

  createDocument({
    id: documentId,
    knowledgeBaseId,
    filename,
    mimeType: "text/markdown",
    sizeBytes: 128,
    fileHash: sha256Hex(`${knowledgeBaseId}|${documentId}`),
    storagePath: `uploads/${filename}`,
    attemptId: `attempt_${documentId}`,
    status: spec.status ?? "completed",
  });

  const manifest: IndexManifest = {
    documentId,
    fileHash: sha256Hex(`${knowledgeBaseId}|${documentId}`),
    parserVersion: "test-parser-v1",
    chunkerVersion: "test-chunker-v1",
    chunkConfigHash: "test-chunk-config-hash",
    tokenizerVersion: BM25_TOKENIZER_VERSION,
    bm25TokenizerVersion: BM25_TOKENIZER_VERSION,
    embeddingModel,
    embeddingDimensions,
    manifestHash: sha256Hex(`${versionId}|manifest`).slice(0, 32),
  };
  createIndexVersion({
    id: versionId,
    documentId,
    knowledgeBaseId,
    manifest,
    state: spec.versionState ?? "active",
  });

  const createdAt = nowIso();
  const chunks: Chunk[] = spec.chunks.map((chunkSpec, position) => {
    const chunkIndex = chunkSpec.chunkIndex ?? position;
    return {
      id: chunkSpec.chunkId ?? makeChunkId(documentId, chunkIndex, versionId),
      documentId,
      knowledgeBaseId,
      indexVersionId: versionId,
      chunkIndex,
      text: chunkSpec.text,
      tokenCount: countTokens(chunkSpec.text),
      metadata: {},
      createdAt,
    };
  });
  insertChunks(chunks);

  if (!spec.skipBm25) {
    upsertBm25Documents(chunks, {
      stopwords: spec.bm25Stopwords ?? config.retrieval.bm25StopwordsEnabled,
    });
  }

  if (!spec.skipVectors) {
    const entries: VectorEntry[] = [];
    chunks.forEach((chunk, index) => {
      const vector = spec.chunks[index].vector;
      if (!vector) return;
      entries.push({
        chunkId: chunk.id,
        documentId,
        knowledgeBaseId,
        indexVersionId: versionId,
        embeddingModel,
        dimensions: vector.length,
        vector,
      });
    });
    upsertVectors(entries);
  }

  return {
    documentId,
    indexVersionId: versionId,
    filename,
    chunks,
    embeddingModel,
    embeddingDimensions,
  };
}

export function createTestKnowledgeBase(name = "测试知识库"): string {
  return createKnowledgeBase({ name }).id;
}

// ---------------------------------------------------------------------------
// Provider stubs
// ---------------------------------------------------------------------------

export interface EmbeddingStubOptions {
  model?: string;
  /** provider.dimensions() 声明值；默认 3；传 null 表示声明 undefined。 */
  declaredDimensions?: number | null;
  /** 查询向量；函数形式可按 query 文本返回不同向量。 */
  queryVector?: number[] | ((text: string) => number[] | Promise<number[]>);
  queryError?: unknown;
  onQuery?: (text: string) => void;
}

export interface EmbeddingStub extends EmbeddingProvider {
  queries: string[];
}

export function unitVector(dims: number, first = 1): number[] {
  const vector = new Array<number>(dims).fill(0);
  if (dims > 0) vector[0] = first;
  return vector;
}

export function makeEmbeddingStub(options: EmbeddingStubOptions = {}): EmbeddingStub {
  const model = options.model ?? TEST_EMBEDDING_MODEL;
  const declared =
    options.declaredDimensions === undefined
      ? TEST_EMBEDDING_DIMS
      : options.declaredDimensions === null
        ? undefined
        : options.declaredDimensions;
  const queries: string[] = [];
  return {
    queries,
    async embedDocuments(texts: string[]): Promise<number[][]> {
      return texts.map(() => unitVector(declared ?? TEST_EMBEDDING_DIMS));
    },
    async embedQuery(text: string): Promise<number[]> {
      queries.push(text);
      options.onQuery?.(text);
      if (options.queryError !== undefined) throw options.queryError;
      if (typeof options.queryVector === "function") return options.queryVector(text);
      if (options.queryVector) return [...options.queryVector];
      return unitVector(declared ?? TEST_EMBEDDING_DIMS);
    },
    modelId: () => model,
    dimensions: () => declared,
    isMock: () => true,
  };
}

export interface RecordedLlmCall {
  messages: ChatMessage[];
  options?: LlmCompletionOptions;
}

export interface LlmStub extends LlmProvider {
  calls: RecordedLlmCall[];
}

export type LlmHandler = (
  messages: ChatMessage[],
  options?: LlmCompletionOptions,
) => string | Promise<string>;

export function makeLlmStub(
  handler: LlmHandler,
  options: { model?: string; isMock?: boolean } = {},
): LlmStub {
  const calls: RecordedLlmCall[] = [];
  return {
    calls,
    async complete(messages, callOptions) {
      calls.push({ messages, options: callOptions });
      return handler(messages, callOptions);
    },
    modelId: () => options.model ?? "stub-llm",
    isMock: () => options.isMock ?? true,
  };
}

/** 固定返回指定 rewrittenQuery JSON 的 rewrite LLM stub。 */
export function makeRewriteLlm(
  rewrittenQuery: string,
  extra: { shouldUseHistory?: boolean; rationale?: string } = {},
): LlmStub {
  const payload = {
    rewrittenQuery,
    shouldUseHistory: extra.shouldUseHistory ?? true,
    ...(extra.rationale !== undefined ? { rationale: extra.rationale } : {}),
  };
  return makeLlmStub(() => JSON.stringify(payload));
}

export function makeDeps(
  config: AppConfig = getConfig(),
  overrides: {
    embedding?: EmbeddingProvider | null;
    llm?: LlmProvider | null;
  } = {},
): RetrievalDeps {
  return {
    config,
    embedding: overrides.embedding ?? null,
    llm: overrides.llm ?? null,
  };
}

// ---------------------------------------------------------------------------
// 故障注入与断言辅助
// ---------------------------------------------------------------------------

/**
 * 临时让 BM25 路抛错（重命名 bm25_docs 表，随后恢复）：Dense 路不依赖该表。
 * 用于测试 hybrid / hyde 的 "bm25 失败 + dense 成功" 与 "两路都失败" 路径。
 */
export async function withBrokenBm25<T>(fn: () => Promise<T>): Promise<T> {
  run(`ALTER TABLE bm25_docs RENAME TO bm25_docs_broken`);
  try {
    return await fn();
  } finally {
    run(`ALTER TABLE bm25_docs_broken RENAME TO bm25_docs`);
  }
}

export function hitChunkIds(hits: SearchHit[]): string[] {
  return hits.map((hit) => hit.chunk.id);
}

export function hitDocumentIds(hits: SearchHit[]): string[] {
  return hits.map((hit) => hit.chunk.documentId);
}

export function hitTexts(hits: SearchHit[]): string[] {
  return hits.map((hit) => hit.chunk.text);
}

/** 独立的 RRF 手算辅助（不导入被测实现）。 */
export function expectedRrfScore(
  rrfK: number,
  contributions: Array<{ weight: number; rank: number }>,
): number {
  return contributions.reduce((sum, c) => sum + c.weight / (rrfK + c.rank), 0);
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
