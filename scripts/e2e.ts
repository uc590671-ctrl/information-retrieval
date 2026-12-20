/**
 * 端到端验收脚本（真实启动 Next.js 服务 + 真实 SQLite/FTS5/向量扫描 + mock 演示 provider）。
 *
 * 用法：
 *   npm run e2e
 *
 * 脚本会：
 *   1. 在临时 DATA_DIR 与随机端口启动 `next dev`；
 *   2. 通过 HTTP 完成 创建知识库 → 上传 TXT/MD（以及 tests/fixtures 下的合法 PDF/DOCX）→ 轮询完成；
 *   3. 验证 BM25 / Dense / Hybrid / HyDE 四种检索、来源归因、trace；
 *   4. 验证带引用回答、历史会话、query rewrite（mock 规则：有历史时拼接上一轮问题）、无证据固定回复；
 *   5. 验证删除后不可检索、幂等重试/重建、错误 envelope；
 *   6. 重启服务并验证持久化 + embedding 模型不匹配时的 INDEX_MODEL_MISMATCH 与显式 BM25 回退。
 *
 * 可用环境变量：E2E_PORT / E2E_BASE_URL（连接已有服务，不自动启动） / E2E_KEEP_DATA=1。
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const ROOT = process.cwd();
const NEXT_BIN = path.join(ROOT, "node_modules", "next", "dist", "bin", "next");
const KEEP_DATA = process.env.E2E_KEEP_DATA === "1";

const DOC_TXT = `火星基地建设手册

火星基地的氧气循环系统由电解制氧模块和二氧化碳去除模块组成。电解制氧模块通过电解水产生氧气，同时副产氢气。

氧气循环系统需要定期检查电解槽的密封性，并将湿度控制在安全范围内。应急状态下，基地可以启用高压氧气瓶作为备用气源。

火星基地的能源主要来自太阳能电池阵列和核电池。由于火星大气稀薄，太阳能效率会受到沙尘天气的显著影响。
`;

const DOC_MD = `# 超导量子计算笔记

超导量子比特需要在接近绝对零度的极低温环境中运行，典型工作温度约为 20 毫开尔文（mK）。这一温度远低于液氦温度，需要稀释制冷机维持。

## 量子纠错

表面码是一种常见的量子纠错方案，通过多个物理量子比特编码一个逻辑量子比特。表面码的码距越大，纠错能力越强，但需要的物理量子比特数量也越多。

## 读取

超导量子比特的读取通常使用色散读取技术，通过测量谐振腔的响应来判断量子比特状态。读取保真度是衡量系统性能的重要指标。

## 应用

超导量子计算被视为实现大规模通用量子计算的候选路线之一。当前的主要挑战包括退相干、门保真度和扩展性。
`;

let passed = 0;
let failed = 0;
const failures: string[] = [];
const skipped: string[] = [];

function check(name: string, condition: unknown, detail?: unknown): boolean {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
    return true;
  }
  failed += 1;
  const message = detail === undefined ? name : `${name}（${JSON.stringify(detail).slice(0, 500)}）`;
  failures.push(message);
  console.error(`  ✗ ${message}`);
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

interface ServerHandle {
  child: ChildProcess;
  base: string;
  port: number;
  logs: string[];
}

async function startServer(
  port: number,
  dataDir: string,
  envOverrides: Record<string, string>,
): Promise<ServerHandle> {
  if (!fs.existsSync(NEXT_BIN)) {
    throw new Error(`找不到 Next.js CLI：${NEXT_BIN}；请先执行 npm install。`);
  }
  const logs: string[] = [];
  const child = spawn(process.execPath, [NEXT_BIN, "dev", "-p", String(port)], {
    cwd: ROOT,
    detached: true,
    env: {
      ...process.env,
      DATA_DIR: dataDir,
      LLM_PROVIDER: "mock",
      EMBEDDING_PROVIDER: "mock",
      LLM_MODEL: "",
      EMBEDDING_MODEL: "",
      CHUNK_MAX_TOKENS: "120",
      CHUNK_OVERLAP_TOKENS: "20",
      WORKER_POLL_MS: "60",
      LOG_LEVEL: "error",
      RETRIEVAL_TRACES_ENABLED: "true",
      MOCK_EMBEDDING_DIMENSIONS: "256",
      NEXT_TELEMETRY_DISABLED: "1",
      ...envOverrides,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => logs.push(chunk.toString()));
  child.on("exit", (code) => {
    logs.push(`\n[next dev exited code=${code}]`);
  });

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 120_000;
  let lastError = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`next dev 提前退出（code=${child.exitCode}）。日志：\n${logs.join("").slice(-4000)}`);
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 2000);
      const res = await fetch(`${base}/api/status`, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        // 预热首页与主要 API 路由，避免首次请求超时。
        await fetch(`${base}/`, { signal: AbortSignal.timeout(15000) }).catch(() => undefined);
        return { child, base, port, logs };
      }
      lastError = `status ${res.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(500);
  }
  throw new Error(`等待 next dev 启动超时（${lastError}）。日志：\n${logs.join("").slice(-4000)}`);
}

async function stopServer(handle: ServerHandle | null): Promise<void> {
  if (!handle) return;
  const pid = handle.child.pid;
  try {
    if (pid) {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        handle.child.kill("SIGTERM");
      }
    }
  } catch {
    // ignore
  }
  const deadline = Date.now() + 8000;
  while (handle.child.exitCode === null && Date.now() < deadline) {
    await sleep(100);
  }
  if (handle.child.exitCode === null && pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        handle.child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
  await sleep(200);
}

interface ApiResponse {
  status: number;
  body: any;
  text: string;
}

async function api(
  base: string,
  method: string,
  pathname: string,
  options: {
    json?: unknown;
    form?: FormData;
    headers?: Record<string, string>;
  } = {},
): Promise<ApiResponse> {
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  let body: BodyInit | undefined;
  if (options.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.json);
  } else if (options.form) {
    body = options.form;
  }
  const res = await fetch(`${base}${pathname}`, {
    method,
    headers,
    body,
    signal: AbortSignal.timeout(90_000),
  });
  const text = await res.text();
  let parsed: unknown = undefined;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  return { status: res.status, body: parsed, text };
}

async function uploadFile(
  base: string,
  kbId: string,
  filename: string,
  bytes: Uint8Array,
  idempotencyKey: string,
): Promise<ApiResponse> {
  const form = new FormData();
  form.append("file", new Blob([Buffer.from(bytes)]), filename);
  return api(base, "POST", `/api/knowledge-bases/${kbId}/documents`, {
    form,
    headers: { "Idempotency-Key": idempotencyKey },
  });
}

interface FixtureFile {
  filename: string;
  bytes: Uint8Array;
}

function findValidFixtures(): FixtureFile[] {
  const dir = path.join(ROOT, "tests", "fixtures");
  if (!fs.existsSync(dir)) return [];
  const entries = fs
    .readdirSync(dir)
    .filter((name) => /\.(pdf|docx)$/i.test(name))
    .filter((name) => !/bad|corrupt|encrypt|fake|invalid|broken|truncat/i.test(name))
    .sort();
  const picked: FixtureFile[] = [];
  let pdfTaken = false;
  let docxTaken = false;
  for (const name of entries) {
    const isPdf = /\.pdf$/i.test(name);
    if (isPdf && pdfTaken) continue;
    if (!isPdf && docxTaken) continue;
    picked.push({
      filename: `e2e-${name}`,
      bytes: new Uint8Array(fs.readFileSync(path.join(dir, name))),
    });
    if (isPdf) pdfTaken = true;
    else docxTaken = true;
    if (pdfTaken && docxTaken) break;
  }
  return picked;
}

async function waitForDocuments(
  base: string,
  kbId: string,
  expectedCount: number,
  timeoutMs = 120_000,
): Promise<any[]> {
  const deadline = Date.now() + timeoutMs;
  let docs: any[] = [];
  while (Date.now() < deadline) {
    const res = await api(base, "GET", `/api/knowledge-bases/${kbId}/documents`);
    if (res.status === 200 && Array.isArray(res.body?.documents)) {
      docs = res.body.documents;
      if (
        docs.length >= expectedCount &&
        docs.every((doc) => doc.status === "completed" || doc.status === "failed")
      ) {
        return docs;
      }
    }
    await sleep(500);
  }
  return docs;
}

async function main(): Promise<void> {
  let server: ServerHandle | null = null;
  let dataDir = "";
  let port = 0;
  let base = "";
  const spawned = !process.env.E2E_BASE_URL;

  try {
    if (spawned) {
      port = Number(process.env.E2E_PORT ?? (await getFreePort()));
      dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doc-rag-e2e-"));
      console.log(`[e2e] DATA_DIR=${dataDir}`);
      console.log(`[e2e] 启动 next dev @ ${port}（mock provider）...`);
      server = await startServer(port, dataDir, {});
      base = server.base;
      console.log(`[e2e] 服务就绪：${base}\n`);
    } else {
      base = process.env.E2E_BASE_URL as string;
      console.log(`[e2e] 使用已有服务：${base}\n`);
    }

    // ---------- 1. 状态与知识库 ----------
    console.log("1) 状态 / 知识库");
    const status = await api(base, "GET", "/api/status");
    check("GET /api/status 返回 200", status.status === 200, status.text.slice(0, 200));
    check("status 标记 mock 模式", status.body?.models?.mockMode === true);
    check(
      "status limits.topK 与默认值正确",
      status.body?.limits?.topK?.min === 1 &&
        status.body?.limits?.topK?.max === 20 &&
        status.body?.limits?.topK?.default === 5,
      status.body?.limits,
    );

    const kbRes = await api(base, "POST", "/api/knowledge-bases", {
      json: { name: "E2E 验收知识库" },
    });
    check("POST /api/knowledge-bases 返回 201", kbRes.status === 201, kbRes.text.slice(0, 300));
    const kbId: string = kbRes.body?.id;
    check("创建知识库返回 id", typeof kbId === "string" && kbId.length > 0);

    const kbList = await api(base, "GET", "/api/knowledge-bases");
    check(
      "GET /api/knowledge-bases 包含新建知识库",
      kbList.status === 200 &&
        kbList.body?.knowledgeBases?.some((kb: any) => kb.id === kbId),
    );

    // ---------- 2. 上传与索引 ----------
    console.log("\n2) 上传与索引");
    const fixtures = findValidFixtures();
    if (fixtures.length < 2) {
      skipped.push("PDF/DOCX fixture 缺失，仅验证 TXT/MD 上传");
      console.log(`  ! tests/fixtures 中找到 ${fixtures.length} 个含 PDF/DOCX 的合法样例，跳过对应上传`);
    }
    const allFiles: FixtureFile[] = [
      { filename: "e2e-notes.txt", bytes: new TextEncoder().encode(DOC_TXT) },
      { filename: "e2e-quantum.md", bytes: new TextEncoder().encode(DOC_MD) },
      ...fixtures,
    ];
    const uploadIds: Record<string, string> = {};
    for (const file of allFiles) {
      const res = await uploadFile(
        base,
        kbId,
        file.filename,
        file.bytes,
        `e2e-${file.filename}`,
      );
      check(
        `上传 ${file.filename} 返回 202 queued`,
        res.status === 202 && res.body?.status === "queued" && typeof res.body?.documentId === "string",
        res.text.slice(0, 300),
      );
      if (res.body?.documentId) uploadIds[file.filename] = res.body.documentId;
    }

    // 幂等键：重复上传同一文件返回同一 documentId 且 deduplicated=true
    const repeat = await uploadFile(
      base,
      kbId,
      "e2e-quantum.md",
      new TextEncoder().encode(DOC_MD),
      "e2e-e2e-quantum.md",
    );
    check(
      "相同 Idempotency-Key 重复上传返回既有文档",
      repeat.status === 202 &&
        repeat.body?.deduplicated === true &&
        repeat.body?.documentId === uploadIds["e2e-quantum.md"],
      repeat.text.slice(0, 300),
    );

    const docs = await waitForDocuments(base, kbId, allFiles.length, 120_000);
    check("文档全部处理完成", docs.length === allFiles.length && docs.every((d) => d.status === "completed"), docs.map((d) => ({ f: d.filename, s: d.status, e: d.error })));
    check(
      "completed 文档都有 chunks 与 latestJob",
      docs.every((d) => d.chunkCount > 0 && d.latestJob?.status === "completed"),
      docs.map((d) => ({ f: d.filename, chunks: d.chunkCount, job: d.latestJob?.status })),
    );
    const notesDoc = docs.find((d) => d.filename === "e2e-notes.txt");
    const quantumDoc = docs.find((d) => d.filename === "e2e-quantum.md");
    check("e2e-notes.txt / e2e-quantum.md 存在并完成", !!notesDoc && !!quantumDoc);

    if (fixtures.length > 0) {
      const fixtureDocs = docs.filter((d) => /^e2e-.*\.(pdf|docx)$/i.test(d.filename));
      check(
        "PDF/DOCX 解析并索引成功",
        fixtureDocs.length === fixtures.length && fixtureDocs.every((d) => d.status === "completed"),
        fixtureDocs.map((d) => ({ f: d.filename, s: d.status, e: d.error })),
      );
      check(
        "PDF 文档产生页码元数据（如 fixture 为 PDF）",
        !fixtures.some((f) => /\.pdf$/i.test(f.filename)) ||
          fixtureDocs.some((d) => /\.pdf$/i.test(d.filename) && d.pageCount >= 1),
        fixtureDocs.map((d) => ({ f: d.filename, p: d.pageCount })),
      );
    }

    // ---------- 3. 四种检索模式 ----------
    console.log("\n3) 检索模式");
    const bm25 = await api(base, "POST", `/api/knowledge-bases/${kbId}/search`, {
      json: {
        query: "火星基地 氧气循环系统",
        mode: "bm25",
        topK: 3,
        rewriteEnabled: false,
      },
    });
    check("BM25 search 200", bm25.status === 200, bm25.text.slice(0, 300));
    check(
      "BM25 命中 e2e-notes.txt 且 source=bm25",
      bm25.body?.hits?.length > 0 &&
        bm25.body.hits[0].filename === "e2e-notes.txt" &&
        bm25.body.hits[0].source === "bm25",
      bm25.body?.hits?.map((h: any) => ({ f: h.filename, s: h.source, score: h.score })),
    );
    check("BM25 响应不含 answer（不生成）", !("answer" in (bm25.body ?? {})));

    const dense = await api(base, "POST", `/api/knowledge-bases/${kbId}/search`, {
      json: {
        query: "超导量子比特的工作温度是多少？",
        mode: "dense",
        topK: 3,
        rewriteEnabled: false,
      },
    });
    check("Dense search 200", dense.status === 200, dense.text.slice(0, 300));
    check(
      "Dense 命中 e2e-quantum.md 且 score 降序",
      dense.body?.hits?.length > 0 &&
        dense.body.hits[0].filename === "e2e-quantum.md" &&
        dense.body.hits[0].source === "dense" &&
        dense.body.hits.every((h: any, i: number) => i === 0 || dense.body.hits[i - 1].score >= h.score),
      dense.body?.hits?.map((h: any) => ({ f: h.filename, score: h.score, src: h.source })),
    );

    const hybrid = await api(base, "POST", `/api/knowledge-bases/${kbId}/search`, {
      json: {
        query: "超导量子比特的读取技术",
        mode: "hybrid",
        topK: 4,
        rewriteEnabled: false,
      },
    });
    check("Hybrid search 200 且未降级", hybrid.status === 200 && hybrid.body?.degraded === false, hybrid.text.slice(0, 300));
    check(
      "Hybrid 命中 source=hybrid 且 sourceRanks 含 bm25 + dense",
      hybrid.body?.hits?.length > 0 &&
        hybrid.body.hits[0].source === "hybrid" &&
        hybrid.body.hits[0].sourceRanks?.bm25 >= 1 &&
        hybrid.body.hits[0].sourceRanks?.dense >= 1,
      hybrid.body?.hits?.[0],
    );
    check(
      "Hybrid 输出 rank 从 1 连续",
      hybrid.body?.hits?.every((h: any, i: number) => h.rank === i + 1),
    );

    const hyde = await api(base, "POST", `/api/knowledge-bases/${kbId}/search`, {
      json: {
        query: "超导量子比特的读取技术",
        mode: "hyde",
        topK: 4,
        rewriteEnabled: false,
      },
    });
    check("HyDE search 200 且未降级", hyde.status === 200 && hyde.body?.degraded === false, hyde.text.slice(0, 300));
    check(
      "HyDE sourceRanks 含 bm25 + hyde_dense（无 dense）",
      hyde.body?.hits?.length > 0 &&
        hyde.body.hits[0].sourceRanks?.bm25 >= 1 &&
        hyde.body.hits[0].sourceRanks?.hyde_dense >= 1 &&
        hyde.body.hits[0].sourceRanks?.dense === undefined,
      hyde.body?.hits?.[0],
    );
    check("HyDE queryUsed 仍为真实 query", hyde.body?.queryUsed === "超导量子比特的读取技术");
    check(
      "HyDE 命中均来自真实 chunk（非假设文档）",
      hyde.body?.hits?.every((h: any) => typeof h.chunkId === "string" && h.chunkId.startsWith("chk_")),
    );

    // 检索 trace
    if (hybrid.body?.traceId) {
      const trace = await api(base, "GET", `/api/retrieval-traces/${hybrid.body.traceId}`);
      check("GET /api/retrieval-traces/:id 200", trace.status === 200, trace.text.slice(0, 200));
      check(
        "trace 记录 mode 与 sourceRanks",
        trace.body?.trace?.mode === "hybrid" && !!trace.body?.trace?.sourceRanks,
      );
    } else {
      check("Hybrid 响应带 traceId", false);
    }

    // ---------- 4. Chat / 引用 / 会话 ----------
    console.log("\n4) Chat 与引用");
    const chat1 = await api(base, "POST", `/api/knowledge-bases/${kbId}/chat`, {
      json: {
        question: "超导量子比特通常在什么温度下运行？",
        mode: "hybrid",
        topK: 3,
        rewriteEnabled: false,
      },
    });
    check("POST chat 200", chat1.status === 200, chat1.text.slice(0, 500));
    const conversationId: string = chat1.body?.conversationId;
    check("chat 返回 conversationId", typeof conversationId === "string" && conversationId.startsWith("conv_"));
    check("chat 返回带引用标记的 answer", typeof chat1.body?.answer === "string" && /\[C\d+\]/.test(chat1.body.answer), chat1.body?.answer);
    check(
      "citations 含真实 chunkId / filename / quote",
      Array.isArray(chat1.body?.citations) &&
        chat1.body.citations.length > 0 &&
        chat1.body.citations.every(
          (c: any) => c.chunkId?.startsWith("chk_") && c.filename && c.quote && c.citationId,
        ),
      chat1.body?.citations,
    );
    check(
      "citations 与 answer 的引用标记对应",
      chat1.body?.citations?.every((c: any) => chat1.body.answer.includes(`[${c.citationId}]`)),
    );
    check(
      "chat retrieval 元数据完整",
      chat1.body?.retrieval?.mode === "hybrid" &&
        chat1.body.retrieval.hitCount > 0 &&
        chat1.body.retrieval.degraded === false,
      chat1.body?.retrieval,
    );
    check("chat 响应标注 mockMode", chat1.body?.mockMode === true);

    const convRes = await api(base, "GET", `/api/conversations/${conversationId}`);
    check("GET conversation 200 且含 2 条消息", convRes.status === 200 && convRes.body?.messages?.length === 2, convRes.text.slice(0, 300));
    check(
      "会话消息持久化：user/assistant 顺序与引用",
      convRes.body?.messages?.[0]?.role === "user" &&
        convRes.body?.messages?.[1]?.role === "assistant" &&
        convRes.body.messages[1].content === chat1.body.answer &&
        convRes.body.messages[1].citations?.length === chat1.body.citations.length,
    );
    const convList = await api(base, "GET", `/api/knowledge-bases/${kbId}/conversations`);
    check(
      "GET conversations 包含当前会话",
      convList.body?.conversations?.some((c: any) => c.id === conversationId),
    );

    // Query rewrite：有历史时 mock rewrite 拼接上一轮问题，queryUsed 应变化
    const followUpQuestion = "它的读取通常使用什么技术？";
    const chat2 = await api(base, "POST", `/api/knowledge-bases/${kbId}/chat`, {
      json: {
        question: followUpQuestion,
        conversationId,
        mode: "hybrid",
        topK: 3,
        rewriteEnabled: true,
      },
    });
    check("带历史的 rewrite chat 200", chat2.status === 200, chat2.text.slice(0, 500));
    check(
      "rewriteEnabled=true 时 rewrite.requested=true 且 query 已改写",
      chat2.body?.rewrite?.requested === true &&
        chat2.body?.rewrite?.applied === true &&
        chat2.body?.queryUsed !== followUpQuestion,
      chat2.body?.rewrite,
    );
    check("改写后仍能给出带引用回答", chat2.body?.citations?.length > 0);

    const searchRewrite = await api(base, "POST", `/api/knowledge-bases/${kbId}/search`, {
      json: {
        query: "那量子纠错方案呢？",
        conversationId,
        mode: "bm25",
        topK: 3,
        rewriteEnabled: true,
      },
    });
    check(
      "Search API 的 rewrite 也生效",
      searchRewrite.status === 200 &&
        searchRewrite.body?.rewrite?.requested === true &&
        searchRewrite.body?.rewrite?.applied === true &&
        searchRewrite.body?.queryUsed !== "那量子纠错方案呢？" &&
        searchRewrite.body?.hits?.length > 0,
      { rewrite: searchRewrite.body?.rewrite, n: searchRewrite.body?.hits?.length },
    );

    const noEvidence = await api(base, "POST", `/api/knowledge-bases/${kbId}/chat`, {
      json: {
        question: "如何制作法式马卡龙？",
        mode: "hybrid",
        topK: 3,
        rewriteEnabled: false,
      },
    });
    check("无关问题返回固定证据不足答复", noEvidence.status === 200 && noEvidence.body?.answer === "当前资料中未找到相关内容。", noEvidence.body?.answer);
    check("证据不足时 citations 为空", Array.isArray(noEvidence.body?.citations) && noEvidence.body.citations.length === 0);

    // ---------- 5. 删除 / 重建 / 错误 ----------
    console.log("\n5) 删除 / 重建 / 错误处理");
    const del = await api(base, "DELETE", `/api/documents/${notesDoc.id}`);
    check("DELETE document 返回 deleted=true", del.status === 200 && del.body?.deleted === true, del.text.slice(0, 300));
    const del2 = await api(base, "DELETE", `/api/documents/${notesDoc.id}`);
    check("重复 DELETE 幂等 deleted=false", del2.status === 200 && del2.body?.deleted === false);
    const docsAfterDelete = await api(base, "GET", `/api/knowledge-bases/${kbId}/documents`);
    check(
      "删除后文档列表不再包含该文档",
      docsAfterDelete.body?.documents?.every((d: any) => d.id !== notesDoc.id),
    );
    if (spawned) {
      const uploadsDir = path.join(dataDir, "uploads");
      const leftovers = fs.existsSync(uploadsDir)
        ? fs.readdirSync(uploadsDir).filter((name) => name.startsWith(notesDoc.id))
        : [];
      check("删除后上传原文件已被清理", leftovers.length === 0, leftovers);
    }
    const searchAfterDelete = await api(base, "POST", `/api/knowledge-bases/${kbId}/search`, {
      json: { query: "火星基地 氧气循环系统", mode: "bm25", topK: 3, rewriteEnabled: false },
    });
    check(
      "删除后 BM25 不能再检索到已删内容（其他文档仍可被其他词项命中）",
      searchAfterDelete.status === 200 &&
        Array.isArray(searchAfterDelete.body?.hits) &&
        searchAfterDelete.body.hits.every((h: any) => h.documentId !== notesDoc.id),
      searchAfterDelete.body?.hits,
    );

    const reindexSame = await api(base, "POST", `/api/documents/${quantumDoc.id}/reindex`);
    check(
      "配置未变时 reindex 返回 alreadyUpToDate=true",
      reindexSame.status === 200 && reindexSame.body?.alreadyUpToDate === true,
      reindexSame.text.slice(0, 300),
    );

    // 错误 envelope
    const badUploadForm = new FormData();
    badUploadForm.append("file", new Blob([Buffer.from("not an executable")]), "evil.exe");
    const badUpload = await api(base, "POST", `/api/knowledge-bases/${kbId}/documents`, {
      form: badUploadForm,
    });
    check(
      "不支持类型返回 415 + 稳定错误码",
      badUpload.status === 415 &&
        badUpload.body?.error?.code === "UNSUPPORTED_FILE_TYPE" &&
        typeof badUpload.body?.error?.requestId === "string" &&
        badUpload.body?.error?.message &&
        !("stack" in (badUpload.body?.error ?? {})),
      badUpload.body,
    );

    const emptyChat = await api(base, "POST", `/api/knowledge-bases/${kbId}/chat`, {
      json: { question: "   ", mode: "hybrid" },
    });
    check("空问题返回 400 INVALID_REQUEST", emptyChat.status === 400 && emptyChat.body?.error?.code === "INVALID_REQUEST", emptyChat.body);

    const badMode = await api(base, "POST", `/api/knowledge-bases/${kbId}/search`, {
      json: { query: "x", mode: "not-a-mode" },
    });
    check("未知检索模式返回 400 INVALID_REQUEST", badMode.status === 400 && badMode.body?.error?.code === "INVALID_REQUEST", badMode.body);

    const missingKb = await api(base, "GET", "/api/knowledge-bases/kb_does_not_exist/documents");
    check("不存在知识库返回 404 KNOWLEDGE_BASE_NOT_FOUND", missingKb.status === 404 && missingKb.body?.error?.code === "KNOWLEDGE_BASE_NOT_FOUND", missingKb.body);

    const missingConv = await api(base, "GET", "/api/conversations/conv_does_not_exist");
    check("不存在会话返回 404 CONVERSATION_NOT_FOUND", missingConv.status === 404 && missingConv.body?.error?.code === "CONVERSATION_NOT_FOUND", missingConv.body);

    // ---------- 6. 重启持久化 + embedding 模型不匹配 ----------
    if (spawned) {
      console.log("\n6) 重启持久化 / INDEX_MODEL_MISMATCH / 显式 BM25 回退");
      await stopServer(server);
      server = null;
      const port2 = await getFreePort();
      server = await startServer(port2, dataDir, {
        EMBEDDING_MODEL: "e2e-different-embedding-model",
      });
      const base2 = server.base;

      const persisted = await api(base2, "GET", `/api/knowledge-bases/${kbId}/documents`);
      check(
        "重启后文档列表仍为 completed（数据持久化）",
        persisted.status === 200 &&
          persisted.body?.documents?.some((d: any) => d.id === quantumDoc.id && d.status === "completed"),
        persisted.text.slice(0, 300),
      );

      const mismatch = await api(base2, "POST", `/api/knowledge-bases/${kbId}/search`, {
        json: { query: "超导量子比特", mode: "dense", topK: 3, rewriteEnabled: false },
      });
      check(
        "embedding 模型不匹配返回 409 INDEX_MODEL_MISMATCH（含重建提示）",
        mismatch.status === 409 &&
          mismatch.body?.error?.code === "INDEX_MODEL_MISMATCH" &&
          typeof mismatch.body?.error?.message === "string" &&
          mismatch.body.error.message.includes("重建"),
        mismatch.body,
      );

      const fallback = await api(base2, "POST", `/api/knowledge-bases/${kbId}/search`, {
        json: {
          query: "超导量子比特的读取技术",
          mode: "hybrid",
          topK: 3,
          rewriteEnabled: false,
          allowBm25Fallback: true,
        },
      });
      check(
        "allowBm25Fallback=true 时显式降级 BM25-only",
        fallback.status === 200 &&
          fallback.body?.degraded === true &&
          String(fallback.body?.degradationReason ?? "").includes("INDEX_MODEL_MISMATCH_BM25_FALLBACK") &&
          fallback.body?.hits?.length > 0 &&
          fallback.body.hits.every((h: any) => h.source === "bm25"),
        { degraded: fallback.body?.degraded, reason: fallback.body?.degradationReason, sources: fallback.body?.hits?.map((h: any) => h.source) },
      );

      const noFallback = await api(base2, "POST", `/api/knowledge-bases/${kbId}/search`, {
        json: { query: "超导量子比特", mode: "hybrid", topK: 3, rewriteEnabled: false },
      });
      check(
        "allowBm25Fallback 默认关闭时 hybrid 也返回 INDEX_MODEL_MISMATCH",
        noFallback.status === 409 && noFallback.body?.error?.code === "INDEX_MODEL_MISMATCH",
        noFallback.body,
      );
    }
  } catch (error) {
    failed += 1;
    const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
    failures.push(message);
    console.error("\n[e2e] 未捕获错误：", message);
    if (server) {
      console.error("\n---- next dev 日志（末尾）----\n" + server.logs.join("").slice(-6000));
    }
  } finally {
    await stopServer(server);
    if (spawned && dataDir && !KEEP_DATA) {
      if (failed === 0) {
        try {
          fs.rmSync(dataDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      } else {
        console.error(`\n[e2e] 保留数据目录以便排查：${dataDir}`);
      }
    } else if (spawned && dataDir) {
      console.log(`[e2e] 数据目录保留于：${dataDir}`);
    }
  }

  console.log("\n=====================================");
  console.log(`  E2E 结果：通过 ${passed}，失败 ${failed}，跳过项 ${skipped.length}`);
  if (skipped.length > 0) {
    for (const item of skipped) console.log(`  跳过：${item}`);
  }
  if (failed > 0) {
    console.error("失败列表：");
    for (const item of failures) console.error(`  - ${item}`);
    process.exitCode = 1;
  } else {
    console.log("全部 E2E 检查通过 ✓");
  }
}

main().catch((error) => {
  console.error("[e2e] 致命错误：", error);
  process.exitCode = 1;
});
