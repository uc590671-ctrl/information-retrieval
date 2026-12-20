import { newId, nowIso } from "@/lib/domain/ids";
import type { JobStatus, JobSummary, JobType } from "@/lib/domain/types";
import {
  asNullableString,
  asString,
  row,
  rows,
  run,
  withTransaction,
} from "./db";

export interface JobRecord {
  id: string;
  type: JobType;
  documentId: string;
  knowledgeBaseId: string;
  attemptId: string;
  requestId: string | null;
  status: JobStatus;
  progressStage: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}

function mapJob(raw: Record<string, unknown>): JobRecord {
  return {
    id: asString(raw.id),
    type: asString(raw.type) as JobType,
    documentId: asString(raw.document_id),
    knowledgeBaseId: asString(raw.knowledge_base_id),
    attemptId: asString(raw.attempt_id),
    requestId: asNullableString(raw.request_id),
    status: asString(raw.status) as JobStatus,
    progressStage: asNullableString(raw.progress_stage),
    errorCode: asNullableString(raw.error_code),
    errorMessage: asNullableString(raw.error_message),
    createdAt: asString(raw.created_at),
    startedAt: asNullableString(raw.started_at),
    finishedAt: asNullableString(raw.finished_at),
    updatedAt: asString(raw.updated_at),
  };
}

export function toJobSummary(job: JobRecord): JobSummary {
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    progressStage: job.progressStage,
    errorCode: job.errorCode,
    errorMessage: job.errorMessage,
    updatedAt: job.updatedAt,
  };
}

export interface EnqueueJobInput {
  type: JobType;
  documentId: string;
  knowledgeBaseId: string;
  attemptId: string;
  requestId?: string | null;
  progressStage?: string;
}

export function enqueueJob(input: EnqueueJobInput): JobRecord {
  const now = nowIso();
  const id = newId("job");
  run(
    `INSERT INTO jobs
      (id, type, document_id, knowledge_base_id, attempt_id, request_id, status, progress_stage, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)`,
    id,
    input.type,
    input.documentId,
    input.knowledgeBaseId,
    input.attemptId,
    input.requestId ?? null,
    input.progressStage ?? "queued",
    now,
    now,
  );
  return getJob(id)!;
}

export function getJob(id: string): JobRecord | undefined {
  const raw = row(`SELECT * FROM jobs WHERE id = ?`, id);
  return raw ? mapJob(raw) : undefined;
}

/** 取最早的 queued job 并原子标为 running。 */
export function claimNextQueuedJob(): JobRecord | undefined {
  return withTransaction(() => {
    const candidate = row(
      `SELECT * FROM jobs WHERE status = 'queued' ORDER BY created_at ASC, id ASC LIMIT 1`,
    );
    if (!candidate) return undefined;
    const id = asString(candidate.id);
    const now = nowIso();
    const changed = run(
      `UPDATE jobs SET status = 'running', started_at = ?, updated_at = ?, progress_stage = 'starting'
       WHERE id = ? AND status = 'queued'`,
      now,
      now,
      id,
    );
    if (changed.changes !== 1) return undefined;
    return getJob(id);
  });
}

export function updateJobProgress(jobId: string, stage: string): void {
  run(
    `UPDATE jobs SET progress_stage = ?, updated_at = ? WHERE id = ? AND status = 'running'`,
    stage,
    nowIso(),
    jobId,
  );
}

export function finishJob(
  jobId: string,
  status: "completed" | "failed" | "cancelled",
  error?: { code?: string; message?: string },
): void {
  const now = nowIso();
  run(
    `UPDATE jobs SET status = ?, progress_stage = ?, error_code = ?, error_message = ?,
       finished_at = ?, updated_at = ?
     WHERE id = ? AND status IN ('running','queued')`,
    status,
    status === "completed" ? "completed" : status,
    error?.code ?? null,
    error?.message ?? null,
    now,
    now,
    jobId,
  );
}

/** 文档删除时取消其所有未完成 job。 */
export function cancelJobsForDocument(documentId: string): number {
  const now = nowIso();
  return run(
    `UPDATE jobs SET status = 'cancelled', progress_stage = 'cancelled',
       error_code = 'DOCUMENT_DELETED', error_message = '文档已删除，任务取消。',
       finished_at = ?, updated_at = ?
     WHERE document_id = ? AND status IN ('queued','running')`,
    now,
    now,
    documentId,
  ).changes;
}

export function getLatestJobForDocument(documentId: string): JobRecord | undefined {
  const raw = row(
    `SELECT * FROM jobs WHERE document_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
    documentId,
  );
  return raw ? mapJob(raw) : undefined;
}

export function listJobsForDocument(documentId: string): JobRecord[] {
  return rows(
    `SELECT * FROM jobs WHERE document_id = ? ORDER BY created_at DESC, id DESC`,
    documentId,
  ).map(mapJob);
}

export function listLatestJobsForKnowledgeBase(
  knowledgeBaseId: string,
): Map<string, JobRecord> {
  const all = rows(
    `SELECT * FROM jobs WHERE knowledge_base_id = ? ORDER BY created_at DESC, id DESC`,
    knowledgeBaseId,
  ).map(mapJob);
  const latest = new Map<string, JobRecord>();
  for (const job of all) {
    if (!latest.has(job.documentId)) latest.set(job.documentId, job);
  }
  return latest;
}

export function hasActiveJobForDocument(documentId: string): boolean {
  const raw = row(
    `SELECT COUNT(*) AS c FROM jobs WHERE document_id = ? AND status IN ('queued','running')`,
    documentId,
  );
  return Number(raw?.c ?? 0) > 0;
}

/**
 * 启动恢复：把上次进程遗留的 running job 重置为 queued（幂等可重跑）。
 * 配合 resetProcessingDocumentsToQueued() 与清理 building 版本使用。
 */
export function resetRunningJobsToQueued(): number {
  return run(
    `UPDATE jobs SET status = 'queued', started_at = NULL, progress_stage = 'queued', updated_at = ?
     WHERE status = 'running'`,
    nowIso(),
  ).changes;
}

export function countQueuedJobs(): number {
  const raw = row(`SELECT COUNT(*) AS c FROM jobs WHERE status = 'queued'`);
  return Number(raw?.c ?? 0);
}

export function markJobFailed(jobId: string, code: string, message: string): void {
  finishJob(jobId, "failed", { code, message });
}
