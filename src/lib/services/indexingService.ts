import { readFile } from "node:fs/promises";
import { getConfig } from "@/lib/config";
import { AppError, isAppError, toAppError } from "@/lib/domain/errors";
import {
  makeChunkId,
  makeIndexVersionId,
  makeManifestHash,
  nowIso,
} from "@/lib/domain/ids";
import type { Chunk, IndexManifest, IndexSummary } from "@/lib/domain/types";
import {
  detectDocumentType,
  extractDocument,
  PARSER_VERSION,
  validateExtractedContent,
} from "@/lib/parsing";
import {
  CHUNKER_VERSION,
  chunkConfigHash,
  deduplicateChunks,
  splitIntoChunks,
} from "@/lib/chunking";
import { TOKENIZER_VERSION } from "@/lib/chunking/tokenizer";
import { BM25_TOKENIZER_VERSION } from "@/lib/retrieval/tokenize";
import { createEmbeddingProvider, embedChunks } from "@/lib/providers";
import {
  countBm25DocsByVersion,
  upsertBm25Documents,
} from "@/lib/storage/bm25Store";
import {
  countVectorsByVersion,
  upsertVectors,
} from "@/lib/storage/vectorStore";
import {
  countChunksByVersion,
  insertChunks,
} from "@/lib/storage/chunkRepo";
import {
  activateIndexVersion,
  createIndexVersion,
  getActiveVersion,
  getIndexVersion,
  purgeIndexVersion,
  purgeRetiredVersions,
  retireActiveVersions,
} from "@/lib/storage/versionRepo";
import {
  claimQueuedDocumentForProcessing,
  getDocument,
  markDocumentCompleted,
  markDocumentFailed,
  updateDocumentPageCount,
  updateDocumentProgress,
} from "@/lib/storage/documentRepo";
import {
  finishJob,
  getJob,
  updateJobProgress,
  type JobRecord,
} from "@/lib/storage/jobRepo";
import { withTransaction } from "@/lib/storage/db";
import { logEvent, logTimedEvent } from "@/lib/observability/logger";

/** 用于区分"任务被删除/新 attempt 取代"与真正失败。 */
class IndexingAbortedError extends Error {
  readonly abortCode: string;
  constructor(abortCode: string, message: string) {
    super(message);
    this.name = "IndexingAbortedError";
    this.abortCode = abortCode;
  }
}

function assertJobStillValid(job: JobRecord): void {
  const fresh = getDocument(job.documentId);
  if (!fresh || fresh.status === "deleting") {
    throw new IndexingAbortedError("DOCUMENT_DELETED", "文档已删除或正在删除，任务中止。");
  }
  if (fresh.attemptId !== job.attemptId) {
    throw new IndexingAbortedError("STALE_ATTEMPT", "索引任务已被新的 attempt 取代，任务中止。");
  }
  if (job.type === "index" && fresh.status !== "processing") {
    throw new IndexingAbortedError("INVALID_STATE", "文档状态已变化，索引任务中止。");
  }
  if (job.type === "rebuild" && fresh.status !== "completed") {
    throw new IndexingAbortedError("INVALID_STATE", "文档状态已变化，重建任务中止。");
  }
}

function pageCountOf(extracted: { pages: Array<{ pageNumber?: number; text: string }>; metadata: { pageCount?: number } }): number | null {
  if (typeof extracted.metadata.pageCount === "number" && extracted.metadata.pageCount > 0) {
    return extracted.metadata.pageCount;
  }
  const numbered = extracted.pages
    .map((p) => p.pageNumber)
    .filter((n): n is number => typeof n === "number");
  if (numbered.length > 0) return Math.max(...numbered);
  const nonEmpty = extracted.pages.filter((p) => p.text.trim().length > 0).length;
  return nonEmpty > 0 ? nonEmpty : null;
}

/** BM25 分词器版本包含停用词开关：切换开关会改变倒排词项，必须触发新 manifest。 */
function bm25VersionForConfig(stopwordsEnabled: boolean): string {
  return `${BM25_TOKENIZER_VERSION};stopwords=${stopwordsEnabled ? "on" : "off"}`;
}

function buildManifest(
  job: JobRecord,
  fileHash: string,
  embeddingModel: string,
  embeddingDimensions: number,
  chunkCfgHash: string,
  bm25TokenizerVersion: string,
): IndexManifest {
  const base = {
    documentId: job.documentId,
    fileHash,
    parserVersion: PARSER_VERSION,
    chunkerVersion: CHUNKER_VERSION,
    chunkConfigHash: chunkCfgHash,
    tokenizerVersion: TOKENIZER_VERSION,
    bm25TokenizerVersion,
    embeddingModel,
    embeddingDimensions,
  };
  return { ...base, manifestHash: makeManifestHash(base) };
}

function isSameManifest(
  base: IndexManifest,
  docFileHash: string,
  chunkCfgHash: string,
  embeddingModel: string,
  embeddingDimensions: number | undefined,
  bm25TokenizerVersion: string,
): boolean {
  return (
    base.fileHash === docFileHash &&
    base.parserVersion === PARSER_VERSION &&
    base.chunkerVersion === CHUNKER_VERSION &&
    base.chunkConfigHash === chunkCfgHash &&
    base.tokenizerVersion === TOKENIZER_VERSION &&
    base.bm25TokenizerVersion === bm25TokenizerVersion &&
    base.embeddingModel === embeddingModel &&
    (embeddingDimensions === undefined || base.embeddingDimensions === embeddingDimensions)
  );
}

/**
 * 执行一条索引/重建 job（由 worker 调用；不会向外抛异常，所有结果写入 job 与文档状态）。
 *
 * 索引流水线：读取文档 -> 抽取 -> 校验 -> 切分 -> 批量 embedding -> 在一个事务内
 * 写入 chunks/vectors/BM25/FTS -> 校验数量一致 -> 原子激活新版本并标记 completed ->
 * 清理旧 retired 版本。
 *
 * 任一步失败：事务回滚（旧 active 版本与旧文档状态保持不变）；首次索引把文档标 failed；
 * 重建失败只把 job 标 failed（文档继续为 completed，旧版本仍可查）。
 */
export async function runIndexingJob(job: JobRecord): Promise<void> {
  const startedAt = Date.now();
  const config = getConfig();
  let versionId: string | null = null;
  let oldVersionIds: string[] = [];

  const progress = (stage: string): void => {
    try {
      updateJobProgress(job.id, stage);
      if (job.type === "index") {
        updateDocumentProgress(job.documentId, job.attemptId, stage);
      }
    } catch {
      // 进度更新失败不影响主流程。
    }
    logEvent("index_progress", {
      requestId: job.requestId ?? undefined,
      jobId: job.id,
      documentId: job.documentId,
      jobType: job.type,
      stage,
    });
  };

  try {
    const doc = getDocument(job.documentId);
    if (!doc || doc.status === "deleting") {
      finishJob(job.id, "cancelled", { code: "DOCUMENT_DELETED", message: "文档已删除，任务取消。" });
      return;
    }
    if (doc.attemptId !== job.attemptId) {
      finishJob(job.id, "cancelled", { code: "STALE_ATTEMPT", message: "任务已被新的 attempt 取代。" });
      return;
    }

    if (job.type === "index") {
      if (doc.status === "completed") {
        // 幂等：可能上次已激活后进程退出、job 尚未标完成。
        finishJob(job.id, "completed");
        return;
      }
      if (doc.status === "queued") {
        const claimed = claimQueuedDocumentForProcessing(doc.id, job.attemptId);
        if (!claimed) {
          finishJob(job.id, "cancelled", {
            code: "INVALID_STATE",
            message: "文档已不处于 queued 状态，任务取消。",
          });
          return;
        }
      } else if (doc.status !== "processing") {
        finishJob(job.id, "cancelled", {
          code: "INVALID_STATE",
          message: "文档状态不允许执行索引任务。",
        });
        return;
      }
    } else {
      if (doc.status !== "completed") {
        finishJob(job.id, "cancelled", {
          code: "INVALID_STATE",
          message: "文档不处于 completed 状态，无法重建索引。",
        });
        return;
      }
    }

    progress("parsing");
    let fileBytes: Buffer;
    try {
      fileBytes = await readFile(doc.storagePath);
    } catch {
      throw new AppError(
        "DOCUMENT_PARSE_FAILED",
        "原始文件丢失或无法读取，请重新上传该文件。",
        { retryable: false },
      );
    }
    const documentType = detectDocumentType(new Uint8Array(fileBytes), doc.filename);
    const extracted = await extractDocument(doc.storagePath, documentType);
    const validated = validateExtractedContent(extracted);
    const pageCount = pageCountOf(validated);
    assertJobStillValid(job);

    progress("chunking");
    const chunkCfg = {
      maxTokens: config.chunk.maxTokens,
      overlapTokens: config.chunk.overlapTokens,
    };
    const drafts = deduplicateChunks(splitIntoChunks(validated, chunkCfg));
    if (drafts.length === 0) {
      throw new AppError(
        "NO_EXTRACTABLE_TEXT",
        "未从文档中提取到可索引的文本（扫描件不支持 OCR）。",
        { retryable: false },
      );
    }
    const cHash = chunkConfigHash(chunkCfg);
    const bm25Version = bm25VersionForConfig(config.retrieval.bm25StopwordsEnabled);
    const embeddingProvider = createEmbeddingProvider(config);
    if (!embeddingProvider) {
      throw new AppError(
        "MODEL_NOT_CONFIGURED",
        "尚未配置 Embedding 服务，无法建立向量索引。请在页面右上角「API 设置」中配置 Embedding 后重试。",
        { retryable: false },
      );
    }

    // 已有相同 manifest 的 active 版本：无需重算 embedding，直接复用。
    const activeBefore = getActiveVersion(doc.id);
    if (
      activeBefore &&
      isSameManifest(
        activeBefore.manifest,
        doc.fileHash,
        cHash,
        embeddingProvider.modelId(),
        embeddingProvider.dimensions(),
        bm25Version,
      )
    ) {
      if (job.type === "index" && doc.status === "processing") {
        withTransaction(() => {
          const fresh = getDocument(doc.id);
          if (!fresh || fresh.status !== "processing" || fresh.attemptId !== job.attemptId) {
            throw new IndexingAbortedError("INVALID_STATE", "文档状态变化，任务中止。");
          }
          const marked = markDocumentCompleted(doc.id, job.attemptId, pageCount);
          if (!marked) throw new IndexingAbortedError("INVALID_STATE", "文档状态变化，任务中止。");
        });
      }
      finishJob(job.id, "completed");
      logTimedEvent(
        "index_job_reused_existing",
        startedAt,
        {
          requestId: job.requestId ?? undefined,
          jobId: job.id,
          documentId: doc.id,
          jobType: job.type,
          indexVersionId: activeBefore.id,
          chunkCount: drafts.length,
        },
      );
      return;
    }

    progress("embedding");
    const embedded = await embedChunks(drafts, embeddingProvider, config);
    if (embedded.length !== drafts.length) {
      throw new AppError("INDEX_FAILED", "embedding 结果数量与 chunk 数量不一致。", {
        retryable: false,
      });
    }
    const sortedEmbedded = [...embedded].sort((a, b) => a.chunkIndex - b.chunkIndex);
    for (let i = 0; i < drafts.length; i += 1) {
      if (sortedEmbedded[i].chunkIndex !== drafts[i].chunkIndex) {
        throw new AppError("INDEX_FAILED", "embedding 结果与 chunk 顺序不一致。", {
          retryable: false,
        });
      }
    }
    const dimensions = sortedEmbedded[0]?.vector.length ?? 0;
    if (dimensions <= 0) {
      throw new AppError("EMBEDDING_FAILED", "embedding 返回了空向量。", { retryable: false });
    }
    assertJobStillValid(job);

    const manifest = buildManifest(
      job,
      doc.fileHash,
      embeddingProvider.modelId(),
      dimensions,
      cHash,
      bm25Version,
    );
    versionId = makeIndexVersionId(doc.id, manifest.manifestHash);

    // 同版本已存在：active 则复用；building/retired 残留先清理后重建。
    const existingVersion = getIndexVersion(versionId);
    if (existingVersion) {
      if (existingVersion.state === "active") {
        if (job.type === "index" && doc.status === "processing") {
          withTransaction(() => {
            const fresh = getDocument(doc.id);
            if (!fresh || fresh.status !== "processing" || fresh.attemptId !== job.attemptId) {
              throw new IndexingAbortedError("INVALID_STATE", "文档状态变化，任务中止。");
            }
            const marked = markDocumentCompleted(doc.id, job.attemptId, pageCount);
            if (!marked) throw new IndexingAbortedError("INVALID_STATE", "文档状态变化，任务中止。");
          });
        }
        finishJob(job.id, "completed");
        return;
      }
      purgeIndexVersion(versionId);
    }

    progress("indexing");
    const createdAt = nowIso();
    const chunks: Chunk[] = drafts.map((draft) => {
      const chunk: Chunk = {
        id: makeChunkId(doc.id, draft.chunkIndex, manifest.manifestHash),
        documentId: doc.id,
        knowledgeBaseId: doc.knowledgeBaseId,
        indexVersionId: versionId as string,
        chunkIndex: draft.chunkIndex,
        text: draft.text,
        tokenCount: draft.tokenCount,
        metadata: draft.metadata ?? {},
        createdAt,
      };
      if (draft.pageNumber !== undefined) chunk.pageNumber = draft.pageNumber;
      if (draft.pageStart !== undefined) chunk.pageStart = draft.pageStart;
      if (draft.pageEnd !== undefined) chunk.pageEnd = draft.pageEnd;
      if (draft.startOffset !== undefined) chunk.startOffset = draft.startOffset;
      if (draft.endOffset !== undefined) chunk.endOffset = draft.endOffset;
      return chunk;
    });

    // 激活事务：创建 building 版本 -> 写全部索引数据 -> 数量一致性校验 ->
    // 旧 active 置 retired -> 新版本置 active -> 文档 completed。全部成功或全部回滚。
    withTransaction(() => {
      const fresh = getDocument(doc.id);
      if (!fresh || fresh.status === "deleting") {
        throw new IndexingAbortedError("DOCUMENT_DELETED", "文档已删除，任务中止。");
      }
      if (fresh.attemptId !== job.attemptId) {
        throw new IndexingAbortedError("STALE_ATTEMPT", "任务已被新的 attempt 取代。");
      }
      if (job.type === "index" && fresh.status !== "processing") {
        throw new IndexingAbortedError("INVALID_STATE", "文档状态变化，任务中止。");
      }
      if (job.type === "rebuild" && fresh.status !== "completed") {
        throw new IndexingAbortedError("INVALID_STATE", "文档状态变化，任务中止。");
      }
      if (getIndexVersion(versionId as string)) {
        throw new AppError("CONFLICT", "目标索引版本已存在，无法重复写入。", {
          retryable: true,
        });
      }

      createIndexVersion({
        id: versionId as string,
        documentId: doc.id,
        knowledgeBaseId: doc.knowledgeBaseId,
        manifest,
        state: "building",
        createdAt,
      });
      insertChunks(chunks);
      upsertVectors(
        chunks.map((chunk, index) => ({
          chunkId: chunk.id,
          documentId: chunk.documentId,
          knowledgeBaseId: chunk.knowledgeBaseId,
          indexVersionId: chunk.indexVersionId,
          embeddingModel: manifest.embeddingModel,
          dimensions,
          vector: sortedEmbedded[index].vector,
        })),
      );
      upsertBm25Documents(chunks, {
        stopwords: config.retrieval.bm25StopwordsEnabled,
      });

      const chunkCount = countChunksByVersion(versionId as string);
      const vectorCount = countVectorsByVersion(versionId as string);
      const bm25Count = countBm25DocsByVersion(versionId as string);
      if (
        chunkCount !== chunks.length ||
        vectorCount !== chunks.length ||
        bm25Count !== chunks.length
      ) {
        throw new AppError(
          "INDEX_FAILED",
          `索引数据一致性校验失败（chunks=${chunkCount}, vectors=${vectorCount}, bm25=${bm25Count}, expected=${chunks.length}）。`,
          { retryable: true },
        );
      }

      oldVersionIds = retireActiveVersions(doc.id);
      activateIndexVersion(versionId as string);
      if (job.type === "index") {
        const marked = markDocumentCompleted(doc.id, job.attemptId, pageCount);
        if (!marked) {
          throw new IndexingAbortedError("INVALID_STATE", "文档状态变化，任务中止。");
        }
      } else {
        updateDocumentPageCount(doc.id, pageCount);
      }
    });

    // 成功切换后清理旧版本（幂等；失败只记录日志，旧版本已 retired 不会被查询）。
    for (const oldId of oldVersionIds) {
      try {
        purgeIndexVersion(oldId);
      } catch (error) {
        logEvent(
          "index_old_version_cleanup_failed",
          {
            documentId: doc.id,
            oldVersionId: oldId,
            error: error instanceof Error ? error.message : String(error),
          },
          "warn",
        );
      }
    }
    try {
      purgeRetiredVersions(doc.id);
    } catch {
      // ignore
    }

    finishJob(job.id, "completed");
    logTimedEvent("index_job_completed", startedAt, {
      requestId: job.requestId ?? undefined,
      jobId: job.id,
      documentId: doc.id,
      jobType: job.type,
      indexVersionId: versionId,
      chunkCount: chunks.length,
      embeddingModel: manifest.embeddingModel,
      embeddingDimensions: dimensions,
      tokenizerVersion: manifest.tokenizerVersion,
      pageCount,
      oldVersionsRetired: oldVersionIds.length,
    });
  } catch (error) {
    if (error instanceof IndexingAbortedError) {
      finishJob(job.id, "cancelled", { code: error.abortCode, message: error.message });
      logEvent(
        "index_job_cancelled",
        {
          requestId: job.requestId ?? undefined,
          jobId: job.id,
          documentId: job.documentId,
          jobType: job.type,
          reason: error.abortCode,
        },
        "warn",
      );
      return;
    }
    const appError = toAppError(error);
    // 首次索引失败：写 failed 状态（仅当 attempt 仍匹配，避免覆盖删除/新任务）。
    let docMarkedFailed = false;
    if (job.type === "index") {
      try {
        docMarkedFailed = markDocumentFailed(
          job.documentId,
          job.attemptId,
          appError.code,
          appError.message,
        );
      } catch {
        // ignore status write error
      }
    }
    // 重建失败：旧 active 版本保持不变（事务已回滚），文档保持 completed。
    if (job.type === "rebuild") {
      try {
        purgeRetiredVersions(job.documentId);
      } catch {
        // ignore
      }
    }
    finishJob(job.id, "failed", { code: appError.code, message: appError.message });
    logEvent(
      "index_job_failed",
      {
        requestId: job.requestId ?? undefined,
        jobId: job.id,
        documentId: job.documentId,
        jobType: job.type,
        errorCode: appError.code,
        errorMessage: appError.message,
        docMarkedFailed,
        durationMs: Date.now() - startedAt,
        cause: isAppError(error)
          ? undefined
          : error instanceof Error
            ? error.message
            : String(error),
      },
      "error",
    );
  }
}

/** 读取并返回当前 job 状态（调试/测试辅助）。 */
export function getIndexingJob(jobId: string): JobRecord | undefined {
  return getJob(jobId);
}
