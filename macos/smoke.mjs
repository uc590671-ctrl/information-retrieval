// Run after build:mac or package:mac. Keep the bundle outside the repo so an untraced
// dependency cannot accidentally resolve from the developer's node_modules.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

const installer = process.argv.includes("--installer");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "doc-rag-test-"));
const work = path.join(root, "Application Support", "RAG 问答");
const expanded = path.join(root, "expanded");
const app = path.join(expanded, "DocRAG.pkg", "Payload", "RAG 问答.app");
const server = installer ? path.join(app, "Contents/Resources/server") : path.join(root, "server");
const runtime = installer ? path.join(app, "Contents/MacOS/node") : process.execPath;
const envFile = path.join(work, ".env");
const database = path.join(work, "资料", "app.db");
const active = new Set();

async function launch(fresh = false) {
  const child = spawn(runtime, [path.join(server, "launch.cjs"), work], {
    cwd: work,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: root, TMPDIR: root, NEXT_TELEMETRY_DISABLED: "1" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  active.add(child);
  child.once("exit", () => active.delete(child));
  const lines = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill(), 45000);
  try {
    for await (const line of lines) {
      if (line.startsWith("DOC_RAG_ERROR ")) throw new Error(line);
      if (line.startsWith("DOC_RAG_READY ")) {
        const url = line.split(" ")[1];
        assert.match(url, /^http:\/\/(?:127\.0\.0\.1|localhost):\d+$/);
        assert.ok(fs.existsSync(fresh ? path.join(work, "data/app.db") : database), "临时数据库未就绪");
        const status = await (await fetch(url + "/api/status")).json();
        if (fresh) {
          assert.equal(status.models.llm.configured, false);
          assert.equal(status.models.embedding.configured, false);
        } else {
          assert.ok(status.models.mockMode && status.limits.chunk.maxTokens === 120);
        }
        child.stdout.resume();
        return { child, url };
      }
    }
    throw new Error("启动进程提前退出");
  } finally {
    clearTimeout(timer);
  }
}

async function close(child) {
  const done = once(child, "exit", { signal: AbortSignal.timeout(10000) });
  child.stdin.end();
  await done;
}

try {
  fs.mkdirSync(work, { recursive: true, mode: 0o700 });
  if (installer) {
    const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
    execFileSync("pkgutil", ["--expand-full", `out/RAG 问答-${version}-arm64.pkg`, expanded]);
    const info = execFileSync("plutil", ["-p", path.join(app, "Contents/Info.plist")], { encoding: "utf8" });
    assert.doesNotMatch(info, /ProjectDirectory|NodeExecutable/);
    const binary = execFileSync("otool", ["-l", path.join(app, "Contents/MacOS/DocRAG")], { encoding: "utf8" });
    assert.match(binary, /\bminos 14\.0\b/);
    assert.match(fs.readFileSync(path.join(expanded, "DocRAG.pkg/PackageInfo"), "utf8"), /install-location="\/Applications"/);
    execFileSync("codesign", ["--verify", "--strict", "--deep", app]);
    const first = await launch(true);
    assert.equal((await fetch(first.url)).status, 200);
    await close(first.child);
    console.log("包内应用签名校验、内置 Node.js、无配置首次启动均通过。");
  } else {
    execFileSync("cp", ["-cR", "out/RAG 问答.app/Contents/Resources/server", server]);
  }
  assert.ok(!fs.existsSync(path.join(server, ".env")));
  fs.writeFileSync(envFile, [
    "DATA_DIR=./资料", "LLM_PROVIDER=mock", "EMBEDDING_PROVIDER=mock",
    "CHUNK_MAX_TOKENS=120", "CHUNK_OVERLAP_TOKENS=20", "WORKER_POLL_MS=60",
    "LOG_LEVEL=error", "RETRIEVAL_TRACES_ENABLED=true", "MOCK_EMBEDDING_DIMENSIONS=256",
  ].join("\n"));
  const { child, url } = await launch();
  const shared = await launch();
  assert.equal(new URL(shared.url).port, new URL(url).port);
  for (const origin of [url, shared.url]) {
    const html = await (await fetch(origin)).text();
    const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)];
    assert.ok(scripts.length);
    for (const [, src] of scripts) {
      const response = await fetch(new URL(src, origin), { headers: { Origin: origin, Referer: origin + "/" } });
      assert.equal(response.status, 200, src);
      await response.arrayBuffer();
    }
  }
  await close(shared.child);
  const result = await fetch(url + "/api/model-settings", {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      llm: { provider: "mock", baseUrl: "", model: "desktop-test" },
      embedding: { provider: "mock", baseUrl: "", model: "" },
    }),
  });
  assert.equal(result.status, 200);
  assert.match(fs.readFileSync(envFile, "utf8"), /LLM_MODEL="desktop-test"/);
  assert.ok(!fs.existsSync(path.join(server, ".env")));
  execFileSync(process.execPath, ["--import", "tsx", "scripts/e2e.ts"], {
    stdio: "inherit", env: { ...process.env, E2E_BASE_URL: url },
  });
  await close(child);
  await assert.rejects(fetch(url));
  const again = await launch();
  const list = await (await fetch(again.url + "/api/knowledge-bases")).json();
  assert.equal(list.knowledgeBases.length, 1);
  await close(again.child);
  if (installer) execFileSync("codesign", ["--verify", "--strict", "--deep", app]);
  console.log("桌面应用独立启动、复用、配置保存、退出和重启持久化均通过。");
} finally {
  for (const child of active) child.kill();
  fs.rmSync(root, { recursive: true, force: true });
}
