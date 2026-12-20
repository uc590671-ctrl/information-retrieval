import fs from "node:fs/promises";
import path from "node:path";
import { getConfig } from "@/lib/config";
import { AppError } from "@/lib/domain/errors";
import { newId, sha256Hex } from "@/lib/domain/ids";
import type {
  DocumentRecord,
  DocumentSummary,
  DocumentType,
  ValidatedUpload,
} from "@/lib/domain/types";
import type { UploadDocumentResponse } from "@/lib/api/contracts";
import { detectDocumentType } from "@/lib/parsing";
import {
  countActiveChunksForDocument,
} from "@/lib/storage/chunkRepo";
import {
  createDocument,
  findActiveDuplicate,
  findDocumentByIdempotencyKey,
  getDocument,
  listDocuments,
  requeueFailedDocument,
  bindDocumentAttempt,
} from "@/lib/storage/documentRepo";
import {
  enqueueJob,
  getLatestJobForDocument,
  hasActiveJobForDocument,
  toJobSummary,
} from "@/lib/storage/jobRepo";
import { withTransaction } from "@/lib/storage/db";
import { getActiveVersion } from "@/lib/storage/versionRepo";
import { getKnowledgeBase } from "@/lib/storage/knowledgeBaseRepo";
import {
  CHUNKER_VERSION,
  chunkConfigHash,
} from "@/lib/chunking";
import { TOKENIZER_VERSION } from "@/lib/chunking/tokenizer";
import { BM25_TOKENIZER_VERSION } from "@/lib/retrieval/tokenize";
import { PARSER_VERSION } from "@/lib/parsing";
import { createEmbeddingProvider } from "@/lib/providers";
import { ensureWorker, notifyWorker } from "@/lib/jobs/worker";
import { logEvent } from "@/lib/observability/logger";

export const MIME_BY_DOCUMENT_TYPE: Record<DocumentType, string> = {
  pdf: "application/pdf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  txt: "text/plain",
  markdown: "text/markdown",
};

/** 清洗展示文件名：去路径/控制字符/超长；仅用于展示，不用于磁盘路径。 */
export function sanitizeDisplayFilename(raw: string): string {
  let name = String(raw ?? "")
    .replace(/\\/g, "/")
    .split("/")
    .pop() ?? "";
  name = name.replace(/[\u0000-\u001f\u007f]/g, "").replace(/[<>:"|?*]/g, "_").trim();
  name = name.replace(/^\.+/, "").trim();
  if (name.length > 200) {
    const ext = path.extname(name);
    name = name.slice(0, Math.max(1, 200 - ext.length)) + ext;
  }
  return name;
}

export interface UploadValidationLimits {
  maxUploadBytes?: number;
  allowedExtensions?: readonly string[];
}

/**
 * 上传校验（不信任客户端 MIME / 文件名）：
 * 文件非空、大小在限额内、扩展名允许、文件名安全；用实际字节做签名识别。
 * 失败抛 AppError("INVALID_REQUEST" | "FILE_TOO_LARGE" | "UNSUPPORTED_FILE_TYPE" | "DOCUMENT_PARSE_FAILED")。
 */
export function validateUpload(
  file: { filename: string; bytes: Uint8Array },
  limits: UploadValidationLimits = {},
): ValidatedUpload {
  const config = getConfig();
  const maxUploadBytes = limits.maxUploadBytes ?? config.maxUploadBytes;
  const allowedExtensions = limits.allowedExtensions ?? config.allowedExtensions;

  const displayName = sanitizeDisplayFilename(file.filename);
  if (!displayName || displayName === "." || displayName === "..") {
    throw new AppError("INVALID_REQUEST", "文件名无效，请重新选择文件。", { retryable: false });
  }
  const extension = path.extname(displayName).toLowerCase();
  if (!extension || !allowedExtensions.includes(extension)) {
    throw new AppError(
      "UNSUPPORTED_FILE_TYPE",
      `不支持的文件类型${extension ? `（${extension}）` : ""}。支持：${allowedExtensions.join("、")}。`,
      { retryable: false },
    );
  }
  const sizeBytes = file.bytes.byteLength;
  if (sizeBytes === 0) {
    throw new AppError("INVALID_REQUEST", "不能上传空文件。", { retryable: false });
  }
  if (sizeBytes > maxUploadBytes) {
    const limitMb = (maxUploadBytes / (1024 * 1024)).toFixed(1);
    const actualMb = (sizeBytes / (1024 * 1024)).toFixed(2);
    throw new AppError(
      "FILE_TOO_LARGE",
      `文件过大（${actualMb} MiB），当前上限为 ${limitMb} MiB。`,
      { retryable: false },
    );
  }

  // 以真实字节 + 扩展名识别；伪装/损坏文件在这里或解析阶段被拒绝。
  const candidateType = detectDocumentType(file.bytes, displayName);
  const fileHash = sha256Hex(file.bytes);
  const safeFilename = `${fileHash.slice(0, 24)}${extension}`;
  return {
    displayName,
    safeFilename,
    extension,
    sizeBytes,
    candidateType,
    fileHash,
  };
}

export interface CreateDocumentJobInput {
  filename: string;
  bytes: Uint8Array;
  idempotencyKey?: string | null;
}

/**
 * 创建文档记录、保存原文件并提交后台索引 job。
 * 幂等策略：
 *  - 提供 Idempotency-Key 且命中已存在文档 → 返回原文档（deduplicated=true）；
 *  - 同知识库、同文件名、同内容哈希且处于 queued/processing/completed → 返回原文档；
 *  - 失败文档的再次上传会新建记录（或先对该文档调用 retry）。
 * 上传成功立即返回 { documentId, status: "queued" }，不等待 embedding。
 */
export async function createDocumentJob(
  knowledgeBaseId: string,
  input: CreateDocumentJobInput,
  ctx: { requestId?: string } = {},
): Promise<UploadDocumentResponse> {
  const config = getConfig();
  ensureWorker();
  const kb = getKnowledgeBase(knowledgeBaseId);
  if (!kb) {
    throw new AppError("KNOWLEDGE_BASE_NOT_FOUND", "知识库不存在或已被删除。", {
      retryable: false,
    });
  }
  const validated = validateUpload({ filename: input.filename, bytes: input.bytes });

  const idempotencyKey =
    typeof input.idempotencyKey === "string" && input.idempotencyKey.trim() !== ""
      ? input.idempotencyKey.trim().slice(0, 200)
      : null;
  if (idempotencyKey) {
    const existing = findDocumentByIdempotencyKey(knowledgeBaseId, idempotencyKey);
    if (existing) {
      return {
        documentId: existing.id,
        status: existing.status,
        deduplicated: true,
      };
    }
  }
  const duplicate = findActiveDuplicate(
    knowledgeBaseId,
    validated.displayName,
    validated.fileHash,
  );
  if (duplicate) {
    return {
      documentId: duplicate.id,
      status: duplicate.status,
      deduplicated: true,
    };
  }

  await fs.mkdir(config.uploadsDir, { recursive: true });
  let documentId = newId("doc");
  let storagePath = path.join(
    config.uploadsDir,
    `${documentId}_${validated.safeFilename}`,
  );
  // 极小概率 ID 撞车时重试；不会使用用户给定的路径。
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fs.writeFile(storagePath, input.bytes, { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EEXIST" && attempt < 2) {
        documentId = newId("doc");
        storagePath = path.join(
          config.uploadsDir,
          `${documentId}_${validated.safeFilename}`,
        );
        continue;
      }
      throw new AppError("INTERNAL_ERROR", "保存上传文件失败，请稍后重试。", {
        retryable: true,
        cause: error,
      });
    }
  }

  const attemptId = newId("att");
  // 并发上传竞态：快速路径的检查与写文件之间有 await 窗口。写完文件后在
  // BEGIN IMMEDIATE 事务内再次检查（幂等键 / 同内容 active 文档）并创建记录，
  // SQLite 写锁把并发请求串行化；若命中既有文档则删除本次写的文件并复用。
  const lookup: { existing: DocumentRecord | null } = { existing: null };
  try {
    withTransaction(() => {
      if (idempotencyKey) {
        const existing = findDocumentByIdempotencyKey(knowledgeBaseId, idempotencyKey);
        if (existing) {
          lookup.existing = existing;
          return;
        }
      }
      const duplicate = findActiveDuplicate(
        knowledgeBaseId,
        validated.displayName,
        validated.fileHash,
      );
      if (duplicate) {
        lookup.existing = duplicate;
        return;
      }
      createDocument({
        id: documentId,
        knowledgeBaseId,
        filename: validated.displayName,
        mimeType: MIME_BY_DOCUMENT_TYPE[validated.candidateType],
        sizeBytes: validated.sizeBytes,
        fileHash: validated.fileHash,
        storagePath,
        attemptId,
        idempotencyKey,
        status: "queued",
      });
      enqueueJob({
        type: "index",
        documentId,
        knowledgeBaseId,
        attemptId,
        requestId: ctx.requestId ?? null,
        progressStage: "queued",
      });
    });
  } catch (error) {
    await fs.rm(storagePath, { force: true }).catch(() => undefined);
    // 兜底：极端情况下仍触发 idempotency_key 唯一约束 —— 按幂等键回读并返回既有文档。
    if (idempotencyKey) {
      const existing = findDocumentByIdempotencyKey(knowledgeBaseId, idempotencyKey);
      if (existing) {
        logEvent("document_upload_deduplicated", {
          knowledgeBaseId,
          documentId: existing.id,
          via: "unique_constraint_retry",
        });
        return {
          documentId: existing.id,
          status: existing.status,
          deduplicated: true,
        };
      }
    }
    throw error;
  }

  if (lookup.existing) {
    await fs.rm(storagePath, { force: true }).catch(() => undefined);
    logEvent("document_upload_deduplicated", {
      knowledgeBaseId,
      documentId: lookup.existing.id,
      via: "transaction_recheck",
    });
    return {
      documentId: lookup.existing.id,
      status: lookup.existing.status,
      deduplicated: true,
    };
  }

  notifyWorker();
  logEvent("document_uploaded", {
    requestId: ctx.requestId,
    knowledgeBaseId,
    documentId,
    sizeBytes: validated.sizeBytes,
    documentType: validated.candidateType,
  });
  return { documentId, status: "queued", deduplicated: false };
}

export function toDocumentSummary(doc: DocumentRecord): DocumentSummary {
  const latestJob = getLatestJobForDocument(doc.id);
  const chunkCount =
    doc.status === "completed" ? countActiveChunksForDocument(doc.id) : 0;
  return {
    id: doc.id,
    knowledgeBaseId: doc.knowledgeBaseId,
    filename: doc.filename,
    mimeType: doc.mimeType,
    sizeBytes: doc.sizeBytes,
    status: doc.status,
    progressStage: doc.progressStage,
    error:
      doc.errorCode !== null
        ? { code: doc.errorCode, message: doc.errorMessage ?? "文档处理失败。" }
        : null,
    pageCount: doc.pageCount,
    chunkCount,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    latestJob: latestJob ? toJobSummary(latestJob) : null,
  };
}

/** 列出知识库下文档及状态（供前端轮询）。 */
export function listDocumentSummaries(
  knowledgeBaseId: string,
  opts: { limit?: number; offset?: number } = {},
): DocumentSummary[] {
  normalizeWorkerIfPossible();
  const kb = getKnowledgeBase(knowledgeBaseId);
  if (!kb) {
    throw new AppError("KNOWLEDGE_BASE_NOT_FOUND", "知识库不存在或已被删除。", {
      retryable: false,
    });
  }
  return listDocuments(knowledgeBaseId, {
    limit: Math.min(Math.max(opts.limit ?? 500, 1), 500),
    offset: Math.max(opts.offset ?? 0, 0),
  }).map(toDocumentSummary);
}

/** 获取单个文档状态。 */
export function getDocumentStatus(documentId: string): DocumentSummary {
  normalizeWorkerIfPossible();
  const doc = getDocument(documentId);
  if (!doc) {
    throw new AppError("DOCUMENT_NOT_FOUND", "文档不存在或已被删除。", { retryable: false });
  }
  return toDocumentSummary(doc);
}

function normalizeWorkerIfPossible(): void {
  try {
    ensureWorker();
  } catch (error) {
    logEvent(
      "worker_ensure_failed",
      { error: error instanceof Error ? error.message : String(error) },
      "warn",
    );
  }
}

/** 失败文档显式重试：分配新的 attemptId，旧 attempt 无法再覆盖状态。 */
export function retryFailedDocument(
  documentId: string,
  ctx: { requestId?: string } = {},
): {
  documentId: string;
  status: "queued";
} {
  ensureWorker();
  const doc = getDocument(documentId);
  if (!doc) {
    throw new AppError("DOCUMENT_NOT_FOUND", "文档不存在或已被删除。", { retryable: false });
  }
  if (doc.status !== "failed") {
    throw new AppError("CONFLICT", "只有索引失败的文档可以重试。", { retryable: false });
  }
  if (hasActiveJobForDocument(documentId)) {
    throw new AppError("CONFLICT", "该文档已有进行中的索引任务，请稍候。", { retryable: false });
  }
  const attemptId = newId("att");
  withTransaction(() => {
    const ok = requeueFailedDocument(documentId, attemptId);
    if (!ok) {
      throw new AppError("CONFLICT", "文档状态已变化，无法重试。", { retryable: false });
    }
    enqueueJob({
      type: "index",
      documentId,
      knowledgeBaseId: doc.knowledgeBaseId,
      attemptId,
      requestId: ctx.requestId ?? null,
      progressStage: "queued",
    });
  });
  notifyWorker();
  logEvent("document_retry_queued", {
    requestId: ctx.requestId,
    documentId,
    knowledgeBaseId: doc.knowledgeBaseId,
  });
  return { documentId, status: "queued" };
}

function isActiveManifestCurrent(doc: DocumentRecord): boolean {
  const active = getActiveVersion(doc.id);
  if (!active) return false;
  const config = getConfig();
  const provider = createEmbeddingProvider(config);
  if (!provider) return false;
  const cHash = chunkConfigHash({
    maxTokens: config.chunk.maxTokens,
    overlapTokens: config.chunk.overlapTokens,
  });
  const m = active.manifest;
  const bm25Version = `${BM25_TOKENIZER_VERSION};stopwords=${config.retrieval.bm25StopwordsEnabled ? "on" : "off"}`;
  return (
    m.fileHash === doc.fileHash &&
    m.parserVersion === PARSER_VERSION &&
    m.chunkerVersion === CHUNKER_VERSION &&
    m.chunkConfigHash === cHash &&
    m.tokenizerVersion === TOKENIZER_VERSION &&
    m.bm25TokenizerVersion === bm25Version &&
    m.embeddingModel === provider.modelId() &&
    (provider.dimensions() === undefined ||
      provider.dimensions() === active.embeddingDimensions)
  );
}

/**
 * 请求重建文档索引（异步）：源文件不变、按当前配置（chunk/tokenizer/embedding model）
 * 生成新 manifest；worker 会先构建新版本，成功后原子切换并清理旧版本。
 * 若当前 active 版本已与当前配置一致，则立即返回 alreadyUpToDate。
 */
export function requestRebuildDocumentIndex(
  documentId: string,
  ctx: { requestId?: string } = {},
): {
  documentId: string;
  jobId: string;
  queued: boolean;
  alreadyUpToDate: boolean;
} {
  ensureWorker();
  const doc = getDocument(documentId);
  if (!doc) {
    throw new AppError("DOCUMENT_NOT_FOUND", "文档不存在或已被删除。", { retryable: false });
  }
  if (doc.status !== "completed") {
    throw new AppError("CONFLICT", "只有已完成索引的文档可以重建索引。", {
      retryable: false,
    });
  }
  if (hasActiveJobForDocument(documentId)) {
    throw new AppError("CONFLICT", "该文档已有进行中的索引任务，请稍候。", { retryable: false });
  }
  const config = getConfig();
  if (!createEmbeddingProvider(config)) {
    throw new AppError(
      "MODEL_NOT_CONFIGURED",
      "尚未配置 Embedding 服务，无法重建索引。请在页面右上角「API 设置」中配置 Embedding 后重试。",
      { retryable: false },
    );
  }
  if (isActiveManifestCurrent(doc)) {
    return { documentId, jobId: "", queued: false, alreadyUpToDate: true };
  }

  const attemptId = newId("att");
  let jobId = "";
  withTransaction(() => {
    const bound = bindDocumentAttempt(documentId, attemptId);
    if (!bound) {
      throw new AppError("CONFLICT", "文档状态已变化，无法重建索引。", { retryable: false });
    }
    const job = enqueueJob({
      type: "rebuild",
      documentId,
      knowledgeBaseId: doc.knowledgeBaseId,
      attemptId,
      requestId: ctx.requestId ?? null,
      progressStage: "queued",
    });
    jobId = job.id;
  });
  notifyWorker();
  logEvent("document_reindex_queued", {
    requestId: ctx.requestId,
    documentId,
    knowledgeBaseId: doc.knowledgeBaseId,
    jobId,
  });
  return { documentId, jobId, queued: true, alreadyUpToDate: false };
}

/** 查询文档的索引版本信息（调试/测试用）。 */
export function getDocumentIndexVersions(documentId: string) {
  return getActiveVersion(documentId) ?? null;
}
