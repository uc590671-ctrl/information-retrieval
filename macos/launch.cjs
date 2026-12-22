// Started by the Mac app. Only this process is tied to the window's lifetime.
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { loadEnvConfig } = require("@next/env");

const host = "127.0.0.1";
const desktopPort = 37681;
const project = process.argv[2];
const report = (event, message) => console.log(`DOC_RAG_${event} ${message}`);

function lsof(...args) {
  const result = spawnSync("/usr/sbin/lsof", ["-nP", ...args], {
    encoding: "utf8",
    timeout: 4000,
  });
  // lsof returns 1 when a file has no open handles.
  if (result.error || ![0, 1].includes(result.status)) {
    throw new Error("无法检查知识库的使用状态。");
  }
  return result.stdout;
}

// A second indexing worker would try to recover the first one's active jobs.
// Match the actual SQLite file, not just the familiar port or page title.
function existingServer(database) {
  if (!fs.existsSync(database)) return;
  for (const [, pid, command] of lsof("-Fpc", database).matchAll(/^p(\d+)\nc(.+)$/gm)) {
    if (!/^(node|next-server)/.test(command)) continue;
    const sockets = lsof("-a", "-p", pid, "-iTCP", "-sTCP:LISTEN", "-Fn");
    const port = sockets.match(/^n(?:\*|127\.0\.0\.1|\[::1\]):(\d+)$/m)?.[1];
    if (port) return { pid: Number(pid), port: Number(port) };
  }
}

function freePort(preferred) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(preferred, host, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function waitForApp(port, shared = false) {
  // next dev authorizes localhost by default, including the Referer on JS chunks.
  const origin = `http://${shared ? "localhost" : host}:${port}`;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}/api/status`, {
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      const status = await response.json();
      if (response.ok && status.models?.embedding && status.limits?.modes?.includes("hybrid")) {
        report("READY", origin);
        return;
      }
    } catch {
      // The server may still be starting or compiling the status route.
    }
    await delay(180);
  }
  throw new Error("服务没有就绪，请检查资料库中的 .env 配置后重试。");
}

async function start() {
  if (Number(process.versions.node.split(".")[0]) < 24) {
    throw new Error("请安装 Node.js 24 或更高版本。");
  }
  try {
    fs.accessSync(project, fs.constants.R_OK | fs.constants.X_OK);
    fs.readdirSync(project);
  } catch {
    throw new Error("无法访问资料库，请检查文件夹位置和 macOS 的文件访问权限。");
  }

  process.env.NODE_ENV = "production";
  for (;;) {
    // Settings may have changed in the shared instance since the last check.
    loadEnvConfig(project, false, console, true);
    // standalone/server.js changes cwd to the signed bundle.
    process.env.DOC_RAG_PROJECT_DIR = project;
    process.env.DATA_DIR = path.resolve(project, process.env.DATA_DIR?.trim() || "data");
    const shared = existingServer(path.join(process.env.DATA_DIR, "app.db"));
    if (!shared) break;
    await waitForApp(shared.port, true);
    // If the original terminal is closed, take over with the bundled build.
    for (;;) {
      await delay(2000);
      try {
        process.kill(shared.pid, 0);
      } catch {
        break;
      }
    }
    report("STARTING", "正在重新连接知识库…");
  }

  // macOS can allow a loopback bind even when a wildcard listener exists.
  const busy = lsof(`-iTCP:${desktopPort}`, "-sTCP:LISTEN", "-Fp");
  const port = await freePort(busy ? 0 : desktopPort).catch((err) => {
    if (err.code === "EADDRINUSE") return freePort(0);
    throw err;
  });
  process.env.HOSTNAME = host;
  process.env.PORT = String(port);
  require("./server.js");
  await waitForApp(port);
}

// The pipe also closes if the native window process exits unexpectedly.
process.stdin.on("end", () => process.kill(process.pid, "SIGTERM"));
process.stdin.resume();
start().catch((error) => {
  report("ERROR", error.message.split("\n")[0]);
  process.exitCode = 1;
  process.stdout.write("", () => process.exit(1));
});
