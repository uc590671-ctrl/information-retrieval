/**
 * Next.js instrumentation：服务进程启动时确保后台索引 worker 已启动，
 * 从而恢复上次进程遗留的 queued/running 任务与 deleting 清理。
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  try {
    const { ensureWorker } = await import("./lib/jobs/worker");
    ensureWorker();
  } catch (error) {
    console.error(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: "error",
        event: "instrumentation_worker_start_failed",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}
