#!/usr/bin/env node
// Verifies the hosted browser runtime in an isolated Compose project with its
// own project name, subnets, ports and volumes. Never starts/stops the deployed
// project and never prints the executor token.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import net from "node:net";
import path from "node:path";

import { redactSecrets } from "../lib/evidence.js";

const ROOT = path.resolve(import.meta.dirname, "..", "..");
const PROJECT = "test-lens-browser-verify";
const COMPOSE_FILE = path.join(ROOT, "compose.yaml");
const token = randomBytes(24).toString("hex");

function sanitize(value) {
  return redactSecrets(String(value ?? ""), [token], 4000);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : null;
      server.close(() => (port ? resolve(port) : reject(new Error("无法分配测试端口"))));
    });
  });
}

function compose(args, env, { timeoutMs = 600_000 } = {}) {
  const result = spawnSync(
    "docker",
    ["compose", "-p", PROJECT, "-f", COMPOSE_FILE, "--profile", "verify-browser", ...args],
    {
      cwd: ROOT,
      env,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (result.error) throw new Error(sanitize(result.error.message));
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
  };
}

function requireSuccess(result, label) {
  if (result.status === 0) return;
  const detail = sanitize(`${result.stderr}\n${result.stdout}`.trim().slice(-3000));
  throw new Error(`${label}失败（退出码 ${result.status}）${detail ? `: ${detail}` : ""}`);
}

async function main() {
  const testSitePort = await freePort();
  const env = {
    ...process.env,
    BROWSER_EXECUTOR_TOKEN: token,
    BROWSER_EXECUTOR_PORT: "18090",
    BROWSER_MAX_SESSIONS: "2",
    BROWSER_EXECUTOR_MEM_LIMIT: "2g",
    BROWSER_EXECUTOR_CPUS: "2.0",
    BROWSER_EXECUTOR_PIDS_LIMIT: "512",
    BROWSER_EXECUTOR_TMP_SIZE: "512m",
    BROWSER_CONTROL_SUBNET: "172.30.250.0/24",
    BROWSER_EGRESS_SUBNET: "172.30.251.0/24",
    BROWSER_EXECUTOR_CONTROL_IP: "172.30.250.10",
    BROWSER_TESTSITE_IP: "172.30.251.20",
    BROWSER_TESTSITE_PORT: String(testSitePort),
    BROWSER_VERIFY_TIMEOUT_MS: process.env.BROWSER_VERIFY_TIMEOUT_MS || "60000",
  };
  let exitCode = 1;
  try {
    requireSuccess(compose(["config", "--quiet"], env, { timeoutMs: 30_000 }), "Compose 配置校验");
    compose(["down", "-v", "--remove-orphans"], env, { timeoutMs: 60_000 });
    requireSuccess(
      compose(["build", "browser-executor", "browser-testsite", "browser-verify"], env),
      "隔离执行器镜像构建",
    );
    console.log(`[通过] 构建隔离执行器、测试站与自检镜像（项目 ${PROJECT}，独立测试端口 ${testSitePort}）`);
    requireSuccess(
      compose(["up", "-d", "browser-executor", "browser-testsite"], env, { timeoutMs: 120_000 }),
      "启动隔离执行器与测试站",
    );
    const selfcheck = compose(
      ["run", "--rm", "--no-deps", "browser-verify"],
      env,
      { timeoutMs: 120_000 },
    );
    if (selfcheck.stdout.trim()) console.log(sanitize(selfcheck.stdout.trim()));
    if (selfcheck.status !== 0) {
      const logs = compose(
        ["logs", "--no-color", "--tail", "80", "browser-executor", "browser-testsite"],
        env,
        { timeoutMs: 30_000 },
      );
      const detail = sanitize(`${selfcheck.stderr}\n${logs.stderr}\n${logs.stdout}`.trim().slice(-3000));
      throw Object.assign(new Error(`浏览器运行时自检失败${detail ? `: ${detail}` : ""}`), {
        exitCode: selfcheck.status === 2 ? 2 : 1,
      });
    }
    try {
      const statsResponse = await fetch(`http://127.0.0.1:${testSitePort}/__stats`, {
        signal: AbortSignal.timeout(4000),
      });
      if (!statsResponse.ok) throw new Error(`HTTP ${statsResponse.status}`);
      const stats = await statsResponse.json();
      if (!Array.isArray(stats.writes) || stats.writes.length !== 0) {
        throw new Error(`测试站收到写入请求: ${JSON.stringify(stats.writes)}`);
      }
      if (!stats.requests?.some((entry) => entry.startsWith("GET /"))) {
        throw new Error("测试站未记录到浏览器页面请求");
      }
      console.log(`[通过] 隔离测试站实际请求 ${stats.total} 次，写入 0 次`);
    } catch (error) {
      throw new Error(`读取隔离测试站计数失败: ${sanitize(error.message)}`);
    }
    exitCode = 0;
  } catch (error) {
    console.error(`[失败] ${sanitize(error.message)}`);
    exitCode = Number.isInteger(error.exitCode) ? error.exitCode : 1;
  } finally {
    compose(["down", "-v", "--remove-orphans"], env, { timeoutMs: 60_000 });
  }
  process.exit(exitCode);
}

main().catch((error) => {
  console.error(`[失败] ${sanitize(error?.message || String(error))}`);
  process.exit(1);
});
