/**
 * CLI：按当前配置重建索引。
 *
 * 用法：
 *   npm run reindex                # 重建所有知识库中 completed 文档
 *   npm run reindex -- --doc <id>  # 只重建指定文档
 *   npm run reindex -- --kb <id>   # 只重建指定知识库
 *   npm run reindex -- --list      # 只列出文档与当前 manifest 状态，不重建
 *
 * 说明：重建使用与 Web 服务相同的 service/worker；同一时刻请避免 Web 正在运行
 * （单进程 worker 模型；同时运行可能两个进程都扫描队列，但 SQLite 串行事务仍安全）。
 */
import { getConfig, resetConfigCache } from "../src/lib/config";
import { closeDb, resetDbForTests } from "../src/lib/storage/db";
import { listKnowledgeBases } from "../src/lib/storage/knowledgeBaseRepo";
import { listDocuments } from "../src/lib/storage/documentRepo";
import {
  requestRebuildDocumentIndex,
  getDocumentStatus,
} from "../src/lib/services/documentService";
import {
  ensureWorker,
  stopWorkerForTests,
  waitForIndexingIdle,
} from "../src/lib/jobs/worker";

interface Args {
  docIds: string[];
  kbIds: string[];
  listOnly: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { docIds: [], kbIds: [], listOnly: false };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--doc" && argv[i + 1]) {
      args.docIds.push(argv[++i]);
    } else if (token === "--kb" && argv[i + 1]) {
      args.kbIds.push(argv[++i]);
    } else if (token === "--list") {
      args.listOnly = true;
    } else if (token === "--help" || token === "-h") {
      printHelp();
      process.exit(0);
    } else {
      console.error(`未知参数：${token}`);
      printHelp();
      process.exit(2);
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`用法：npm run reindex -- [--doc <documentId>]... [--kb <knowledgeBaseId>]... [--list]

不传 --doc/--kb 时默认处理所有知识库中的 completed 文档。
--list 仅列出文档，不执行重建。`);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  resetConfigCache();
  resetDbForTests();
  const config = getConfig();
  console.log(`[reindex] DATA_DIR = ${config.dataDir}`);
  console.log(
    `[reindex] chunk=${config.chunk.maxTokens}/${config.chunk.overlapTokens} tokens, embeddingModel=${config.embedding.model || "(未配置)"}, embeddingProvider=${config.embedding.provider}`,
  );
  if (config.embedding.provider === "none") {
    console.error(
      "[reindex] 尚未配置 Embedding provider，无法重建索引。请配置 EMBEDDING_* 环境变量后重试。",
    );
    process.exitCode = 1;
    return;
  }

  const kbs = listKnowledgeBases().filter(
    (kb) => args.kbIds.length === 0 || args.kbIds.includes(kb.id),
  );
  if (args.kbIds.length > 0 && kbs.length === 0) {
    console.error("[reindex] 未找到指定知识库。");
    process.exitCode = 1;
    return;
  }

  const targets: Array<{ id: string; filename: string; kbId: string; status: string }> = [];
  for (const kb of kbs) {
    for (const doc of listDocuments(kb.id)) {
      if (args.docIds.length > 0 && !args.docIds.includes(doc.id)) continue;
      targets.push({
        id: doc.id,
        filename: doc.filename,
        kbId: kb.id,
        status: doc.status,
      });
    }
  }
  if (args.docIds.length > 0) {
    const found = new Set(targets.map((t) => t.id));
    for (const id of args.docIds) {
      if (!found.has(id)) {
        console.warn(`[reindex] 跳过未知文档：${id}`);
      }
    }
  }
  if (targets.length === 0) {
    console.log("[reindex] 没有可处理的文档。");
    return;
  }

  for (const target of targets) {
    console.log(
      `- ${target.id}  ${target.filename}  status=${target.status}`,
    );
  }
  if (args.listOnly) return;

  ensureWorker();
  let queued = 0;
  let skipped = 0;
  for (const target of targets) {
    if (target.status !== "completed") {
      console.log(`[reindex] 跳过非 completed 文档：${target.id} (${target.status})`);
      skipped += 1;
      continue;
    }
    try {
      const result = requestRebuildDocumentIndex(target.id);
      if (result.alreadyUpToDate) {
        console.log(`[reindex] 已是最新 manifest，无需重建：${target.id}`);
        skipped += 1;
      } else {
        console.log(`[reindex] 已排队重建：${target.id} job=${result.jobId}`);
        queued += 1;
      }
    } catch (error) {
      console.error(
        `[reindex] 排队失败：${target.id}：${error instanceof Error ? error.message : String(error)}`,
      );
      process.exitCode = 1;
    }
  }

  if (queued > 0) {
    console.log("[reindex] 等待 worker 完成重建...");
    await waitForIndexingIdle(10 * 60 * 1000);
    for (const target of targets) {
      try {
        const doc = getDocumentStatus(target.id);
        console.log(
          `[reindex] ${target.id} status=${doc.status} chunks=${doc.chunkCount} latestJob=${doc.latestJob?.status ?? "-"}${doc.latestJob?.errorMessage ? ` error=${doc.latestJob.errorMessage}` : ""}`,
        );
        if (doc.status !== "completed") process.exitCode = 1;
      } catch (error) {
        console.error(
          `[reindex] 查询状态失败：${target.id}：${error instanceof Error ? error.message : String(error)}`,
        );
        process.exitCode = 1;
      }
    }
  }
  console.log(`[reindex] 完成：queued=${queued}, skipped=${skipped}`);
}

main()
  .catch((error) => {
    console.error("[reindex] 失败：", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => {
    try {
      stopWorkerForTests();
    } catch {
      // ignore
    }
    try {
      closeDb();
    } catch {
      // ignore
    }
  });
