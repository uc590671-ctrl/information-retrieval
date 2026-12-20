import fs from "node:fs/promises";
import path from "node:path";
import { getConfig } from "@/lib/config";
import { AppError, toAppError } from "@/lib/domain/errors";
import {
  deleteDocumentRecord,
  getDocument,
  listDocumentsByStatus,
  markDocumentDeleting,
} from "@/lib/storage/documentRepo";
import { cancelJobsForDocument } from "@/lib/storage/jobRepo";
import { purgeAllVersionsForDocument } from "@/lib/storage/versionRepo";
import { logEvent } from "@/lib/observability/logger";
import type { DocumentRecord } from "@/lib/domain/types";

function isInsideDirectory(filePath: string, directory: string): boolean {
  const resolvedFile = path.resolve(filePath);
  const resolvedDir = path.resolve(directory);
  return resolvedFile === resolvedDir || resolvedFile.startsWith(resolvedDir + path.sep);
}

/**
 * 删除流程（幂等、可重试）：
 * 1) 先把文档状态原子切到 deleting（所有查询立即排除）；
 * 2) 取消未完成的 job（running 的 worker 会在下一次状态检查/激活事务处中止）；
 * 3) 删除 FTS/BM25/向量/chunks/索引版本；
 * 4) 删除服务端保存的原文件（只允许 uploads 目录内的路径）；
 * 5) 删除文档记录。
 * 任意一步失败则保留 deleting 状态，可重试；worker 启动恢复也会继续清理。
 */
async function finalizeDocumentDeletion(doc: DocumentRecord): Promise<void> {
  const config = getConfig();
  purgeAllVersionsForDocument(doc.id);

  if (doc.storagePath) {
    if (!isInsideDirectory(doc.storagePath, config.uploadsDir)) {
      logEvent(
        "delete_refused_unsafe_path",
        { documentId: doc.id },
        "warn",
      );
    } else {
      try {
        await fs.rm(doc.storagePath, { force: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "ENOENT") throw error;
      }
    }
  }
  deleteDocumentRecord(doc.id);
}

/** 用户发起的文档删除（幂等：不存在的文档返回 deleted:false）。 */
export async function deleteDocument(
  documentId: string,
): Promise<{ documentId: string; deleted: boolean }> {
  const doc = getDocument(documentId);
  if (!doc) return { documentId, deleted: false };

  // 立即排除后续查询；job 一并取消。
  markDocumentDeleting(documentId);
  cancelJobsForDocument(documentId);

  try {
    await finalizeDocumentDeletion(doc);
  } catch (error) {
    logEvent(
      "document_delete_failed",
      {
        documentId,
        errorCode: toAppError(error).code,
        errorMessage: error instanceof Error ? error.message : String(error),
      },
      "error",
    );
    throw new AppError(
      "INTERNAL_ERROR",
      "删除未完全完成，文档已从检索中排除；请重试删除或重启应用以继续清理。",
      { retryable: true, cause: error },
    );
  }

  logEvent("document_deleted", { documentId, knowledgeBaseId: doc.knowledgeBaseId });
  return { documentId, deleted: true };
}

/** 启动恢复：继续清理上次进程中断时遗留的 deleting 文档。 */
export async function cleanupDeletingDocuments(): Promise<number> {
  const docs = listDocumentsByStatus("deleting");
  let cleaned = 0;
  for (const doc of docs) {
    try {
      cancelJobsForDocument(doc.id);
      await finalizeDocumentDeletion(doc);
      cleaned += 1;
      logEvent("deleting_document_recovered", { documentId: doc.id });
    } catch (error) {
      logEvent(
        "deleting_document_recovery_failed",
        {
          documentId: doc.id,
          error: error instanceof Error ? error.message : String(error),
        },
        "warn",
      );
    }
  }
  return cleaned;
}


