import { getConfig } from "@/lib/config";
import { finishJob, claimNextQueuedJob, resetRunningJobsToQueued } from "@/lib/storage/jobRepo";
import { resetProcessingDocumentsToQueued } from "@/lib/storage/documentRepo";
import { purgeAllBuildingVersions, purgeRetiredVersions } from "@/lib/storage/versionRepo";
import { cleanupDeletingDocuments } from "@/lib/services/deletionService";
import { runIndexingJob } from "@/lib/services/indexingService";
import { logEvent } from "@/lib/observability/logger";

interface WorkerState {
  started: boolean;
  recovered: boolean;
  ticking: boolean;
  pending: boolean;
  interval: ReturnType<typeof setInterval> | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __docRagWorkerState: WorkerState | undefined;
  // eslint-disable-next-line no-var
  var __docRagWorkerDisposed: boolean | undefined;
}

function getState(): WorkerState {
  if (!globalThis.__docRagWorkerState) {
    globalThis.__docRagWorkerState = {
      started: false,
      recovered: false,
      ticking: false,
      pending: false,
      interval: null,
    };
  }
  return globalThis.__docRagWorkerState;
}

/**
 * 启动恢复（进程内 worker 第一次启动时执行一次）：
 * - 上次进程遗留的 running job -> queued；processing 文档 -> queued（重跑原 attempt）；
 * - 清理残留 building / retired 版本数据（它们不参与查询）；
 * - 继续清理 deleting 文档的遗留数据。
 * 全部幂等；失败不阻断 worker，只是记录日志。
 */
async function recoverOnce(): Promise<boolean> {
  const state = getState();
  if (state.recovered) return true;
  state.recovered = true;
  try {
    const requeuedJobs = resetRunningJobsToQueued();
    const requeuedDocs = resetProcessingDocumentsToQueued();
    const purgedBuilding = purgeAllBuildingVersions();
    const purgedRetired = purgeRetiredVersions();
    const cleanedDeleting = await cleanupDeletingDocuments();
    if (
      requeuedJobs +
        requeuedDocs +
        purgedBuilding +
        purgedRetired +
        cleanedDeleting >
      0
    ) {
      logEvent("worker_recovered", {
        requeuedJobs,
        requeuedDocuments: requeuedDocs,
        purgedBuildingVersions: purgedBuilding,
        purgedRetiredVersions: purgedRetired,
        cleanedDeletingDocuments: cleanedDeleting,
      });
    }
    return true;
  } catch (error) {
    // 恢复失败时允许下次 tick 重试（恢复步骤本身幂等；失败发生在任何 job 被认领之前）。
    state.recovered = false;
    logEvent(
      "worker_recovery_failed",
      { error: error instanceof Error ? error.message : String(error) },
      "error",
    );
    return false;
  }
}

/** 逐条消费 queued job，直到队列为空。 */
async function tick(): Promise<void> {
  const state = getState();
  if (state.ticking) {
    state.pending = true;
    return;
  }
  state.ticking = true;
  try {
    const recovered = await recoverOnce();
    // 恢复未成功前不认领 job，避免把正在恢复/清理的数据当正常任务处理；下次 tick 重试。
    if (!recovered) return;
    for (;;) {
      const job = claimNextQueuedJob();
      if (!job) break;
      logEvent("index_job_claimed", {
        requestId: job.requestId ?? undefined,
        jobId: job.id,
        documentId: job.documentId,
        jobType: job.type,
        knowledgeBaseId: job.knowledgeBaseId,
      });
      try {
        await runIndexingJob(job);
      } catch (error) {
        // runIndexingJob 设计上不抛异常；这里是兜底，防止 worker 循环中断。
        logEvent(
          "index_job_unhandled_error",
          {
            jobId: job.id,
            documentId: job.documentId,
            error: error instanceof Error ? error.message : String(error),
          },
          "error",
        );
        try {
          finishJob(job.id, "failed", {
            code: "INTERNAL_ERROR",
            message: "索引任务异常终止，请重试。",
          });
        } catch {
          // ignore
        }
      }
    }
  } catch (error) {
    logEvent(
      "worker_tick_failed",
      { error: error instanceof Error ? error.message : String(error) },
      "error",
    );
  } finally {
    state.ticking = false;
    if (state.pending) {
      state.pending = false;
      setImmediate(() => {
        void tick();
      });
    }
  }
}

/**
 * 启动进程内 worker（幂等）。轮询 queued jobs，并在首次启动时做崩溃恢复。
 * 单机单进程模型；轮询定时器 unref，避免阻塞脚本退出。
 */
export function ensureWorker(): void {
  const state = getState();
  if (state.started) return;
  state.started = true;
  let pollMs = 800;
  try {
    pollMs = getConfig().worker.pollIntervalMs;
  } catch {
    // 配置解析失败时使用默认轮询间隔；具体 API 会给出配置错误。
  }
  state.interval = setInterval(() => {
    void tick();
  }, pollMs);
  if (typeof state.interval.unref === "function") state.interval.unref();
  setImmediate(() => {
    void tick();
  });
  logEvent("worker_started", { pollIntervalMs: pollMs });
}

/** 立即触发一次轮询（上传/重试/重建后调用）。 */
export function notifyWorker(): void {
  ensureWorker();
  const state = getState();
  state.pending = true;
  setImmediate(() => {
    void tick();
  });
}

/** 测试/脚本用：停止 worker 并重置全局状态（不会清除数据库）。 */
export function stopWorkerForTests(): void {
  const state = getState();
  if (state.interval) {
    clearInterval(state.interval);
    state.interval = null;
  }
  state.started = false;
  state.recovered = false;
  state.ticking = false;
  state.pending = false;
  globalThis.__docRagWorkerState = undefined;
}

/** 等待队列清空（测试/脚本用）：轮询直至没有 queued/running job。 */
export async function waitForIndexingIdle(timeoutMs = 60000): Promise<void> {
  const { countQueuedJobs } = await import("@/lib/storage/jobRepo");
  const { rows, asNumber } = await import("@/lib/storage/db");
  const startedAt = Date.now();
  ensureWorker();
  await new Promise((resolve) => setTimeout(resolve, 30));
  for (;;) {
    const queued = countQueuedJobs();
    const runningRaw = rows(
      `SELECT COUNT(*) AS c FROM jobs WHERE status = 'running'`,
    )[0];
    const running = asNumber(runningRaw?.c);
    if (queued === 0 && running === 0) return;
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error("等待索引队列空闲超时");
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
