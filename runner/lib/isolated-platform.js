// Starts a throwaway Test Lens API from the current backend code and a
// temporary PostgreSQL database. Never stops or modifies existing containers.
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync } from "node:fs";
import net from "node:net";
import path from "node:path";

import { redactText } from "./evidence.js";

const BACKEND_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../backend");
const TEST_APP_ENCRYPTION_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=";

function sanitizeError(text) {
  return redactText(String(text || ""), 600)
    .replace(/:\/\/[^:@/\s]+:[^@/\s]+@/g, "://[redacted]@")
    .trim();
}

function runCommand(command, args, { cwd, env = process.env, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`命令超时: ${path.basename(command)}`));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 256 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(sanitizeError(error.message)));
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error(`${path.basename(command)} 退出码 ${code}: ${sanitizeError(stderr || stdout)}`));
    });
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : null;
      server.close(() => (port ? resolve(port) : reject(new Error("无法分配端口"))));
    });
  });
}

async function waitForHealth(baseUrl, child, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error("隔离 API 进程提前退出");
    try {
      const response = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(1500),
      });
      if (response.ok) return;
    } catch {
      // retry
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("隔离 API 健康检查超时");
}

async function dbCommand(python, script, env) {
  return runCommand(python, ["-c", script], { cwd: BACKEND_DIR, env, timeoutMs: 30_000 });
}

const CHECK_WORKER_SCRIPT = `import asyncio, os
from redis.asyncio import Redis

async def main():
    client = Redis.from_url(os.environ["VERIFY_REDIS_URL"])
    try:
        if await client.get("test-lens:worker:heartbeat"):
            return
        raise SystemExit(1)
    finally:
        await client.aclose()

asyncio.run(main())
`;

const CLEAR_HEARTBEAT_SCRIPT = `import asyncio, os
from redis.asyncio import Redis

async def main():
    client = Redis.from_url(os.environ["VERIFY_REDIS_URL"])
    try:
        await client.delete("test-lens:worker:heartbeat")
    finally:
        await client.aclose()

asyncio.run(main())
`;

async function waitForWorker(python, redisUrl, child, env, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = "";
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`隔离 Worker 进程提前退出（退出码 ${child.exitCode ?? child.signalCode}）`);
    }
    try {
      await runCommand(python, ["-c", CHECK_WORKER_SCRIPT], {
        cwd: BACKEND_DIR,
        env: { ...env, VERIFY_REDIS_URL: redisUrl },
        timeoutMs: 5_000,
      });
      return;
    } catch (error) {
      lastError = sanitizeError(error.message);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`隔离 Worker 心跳超时${lastError ? `: ${lastError}` : ""}`);
}

async function stopProcess(proc) {
  if (!proc || proc.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve();
    }, 4000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    proc.kill("SIGTERM");
  });
}

const DDL_SCRIPT = `import asyncio, os
from urllib.parse import urlparse, urlunparse
import asyncpg

base = os.environ["VERIFY_BASE_DB_URL"].replace("postgresql+asyncpg://", "postgresql://", 1)
parsed = urlparse(base)
name = os.environ["VERIFY_TEMP_DB"]
admin_url = urlunparse(parsed._replace(path="/postgres"))
action = os.environ["VERIFY_DB_ACTION"]

async def main():
    conn = await asyncpg.connect(admin_url)
    try:
        if action == "create":
            await conn.execute(f'CREATE DATABASE "{name}"')
        elif action == "drop":
            await conn.execute("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", name)
            await conn.execute(f'DROP DATABASE IF EXISTS "{name}"')
    finally:
        await conn.close()

asyncio.run(main())
`;

export async function startIsolatedPlatform({
  env = process.env,
  label = "verify",
  worker = false,
  prepare = null,
  isolatedTestMode = true,
} = {}) {
  // Isolated test mode must not inherit local site, model or worker settings.
  const baseEnv = {
    ...env,
    APP_ENCRYPTION_KEY: env.APP_ENCRYPTION_KEY || TEST_APP_ENCRYPTION_KEY,
  };
  const isolatedEnv =
    isolatedTestMode
      ? {
          ...baseEnv,
          BROWSER_TARGETS: "",
          BROWSER_LOGIN_CREDENTIALS: "",
          CATALOG_TARGETS: env.CATALOG_TARGETS ?? "",
          HOSTED_BROWSER_ENABLED: "false",
          EXPLORATION_MODEL_BASE_URL: "",
          EXPLORATION_MODEL_NAME: "",
          EXPLORATION_MODEL_API_KEY: "",
          TEST_LENS_MODEL_COMMAND: "",
          TEST_LENS_WORKER_LOOP: "",
        }
      : baseEnv;
  const python = path.join(BACKEND_DIR, ".venv", "bin", "python");
  const alembic = path.join(BACKEND_DIR, ".venv", "bin", "alembic");
  if (!existsSync(python) || !existsSync(alembic)) {
    const error = new Error("缺少后端虚拟环境，无法启动隔离 API");
    error.kind = "unverified";
    throw error;
  }
  try {
    accessSync(python, constants.X_OK);
    accessSync(alembic, constants.X_OK);
  } catch {
    const error = new Error("后端虚拟环境不可执行");
    error.kind = "unverified";
    throw error;
  }
  const baseQuery = await runCommand(
    python,
    ["-c", "from test_lens.config import settings; print(settings.database_url)"],
    { cwd: BACKEND_DIR, env: isolatedEnv, timeoutMs: 15_000 },
  );
  const baseDbUrl = baseQuery.stdout.trim().split("\n").pop();
  if (!baseDbUrl) {
    const error = new Error("无法读取后端数据库配置");
    error.kind = "unverified";
    throw error;
  }
  const suffix = `${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const dbName = `test_lens_${label.replace(/[^a-z0-9_]/gi, "_")}_${suffix}`.slice(0, 60);
  if (!/^[a-z0-9_]+$/.test(dbName)) throw new Error("临时数据库名无效");
  const tempUrl = baseDbUrl.replace(/\/[^/?]+(?=\?|$)/, `/${dbName}`);
  const redisUrl = env.TEST_LENS_ISOLATED_REDIS_URL || "redis://localhost:6379/14";
  const commonEnv = { ...isolatedEnv, VERIFY_BASE_DB_URL: baseDbUrl, VERIFY_TEMP_DB: dbName };

  await dbCommand(python, DDL_SCRIPT, { ...commonEnv, VERIFY_DB_ACTION: "create" });
  let child = null;
  let workerChild = null;
  let stopped = false;
  let killChildOnExit = null;
  try {
    await runCommand(alembic, ["upgrade", "head"], {
      cwd: BACKEND_DIR,
      env: { ...isolatedEnv, DATABASE_URL: tempUrl, REDIS_URL: redisUrl },
      timeoutMs: 60_000,
    });
    const hasLegacyConfig = [
      isolatedEnv.BROWSER_TARGETS,
      isolatedEnv.BROWSER_LOGIN_CREDENTIALS,
      isolatedEnv.CATALOG_TARGETS,
    ].some((value) => String(value ?? "").trim() !== "");
    if (hasLegacyConfig) {
      await runCommand(python, ["-m", "test_lens.import_config"], {
        cwd: BACKEND_DIR,
        env: { ...isolatedEnv, DATABASE_URL: tempUrl, REDIS_URL: redisUrl },
        timeoutMs: 60_000,
      });
    }
    if (prepare) {
      await prepare({ databaseUrl: tempUrl, dbName, redisUrl });
    }
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    child = spawn(
      python,
      ["-m", "uvicorn", "test_lens.main:app", "--host", "127.0.0.1", "--port", String(port)],
      {
        cwd: BACKEND_DIR,
        env: {
          ...isolatedEnv,
          DATABASE_URL: tempUrl,
          REDIS_URL: redisUrl,
          LOG_LEVEL: "WARNING",
          TEST_LENS_ISOLATED_TEST_MODE: isolatedTestMode ? "1" : "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let childLog = "";
    let workerLog = "";
    killChildOnExit = () => {
      if (workerChild && workerChild.exitCode === null) {
        try {
          process.kill(-workerChild.pid, "SIGKILL");
        } catch {
          workerChild.kill("SIGKILL");
        }
      }
      if (child && child.exitCode === null) child.kill("SIGKILL");
    };
    process.once("exit", killChildOnExit);
    child.stdout.on("data", (chunk) => {
      if (childLog.length < 32 * 1024) childLog += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (childLog.length < 32 * 1024) childLog += chunk.toString("utf8");
    });
    try {
      await waitForHealth(baseUrl, child);
    } catch (error) {
      throw new Error(`${error.message}${childLog ? `: ${sanitizeError(childLog.slice(-400))}` : ""}`);
    }
    const workerEnv = {
      ...isolatedEnv,
      DATABASE_URL: tempUrl,
      REDIS_URL: redisUrl,
      TEST_LENS_WORKER_LOOP: "1",
      LOG_LEVEL: "WARNING",
      TEST_LENS_ISOLATED_TEST_MODE: isolatedTestMode ? "1" : "0",
    };
    async function spawnWorker() {
      const taskiq = path.join(BACKEND_DIR, ".venv", "bin", "taskiq");
      if (!existsSync(taskiq)) {
        const error = new Error("缺少后端虚拟环境，无法启动隔离 Worker");
        error.kind = "unverified";
        throw error;
      }
      if (workerChild && workerChild.exitCode === null && workerChild.signalCode === null) {
        return;
      }
      await dbCommand(python, CLEAR_HEARTBEAT_SCRIPT, {
        ...commonEnv,
        VERIFY_REDIS_URL: redisUrl,
      });
      workerChild = spawn(
        taskiq,
        ["worker", "test_lens.tasks:broker", "--workers", "1"],
        {
          cwd: BACKEND_DIR,
          env: workerEnv,
          stdio: ["ignore", "pipe", "pipe"],
          detached: true,
        },
      );
      workerChild.stdout.on("data", (chunk) => {
        if (workerLog.length < 32 * 1024) workerLog += chunk.toString("utf8");
      });
      workerChild.stderr.on("data", (chunk) => {
        if (workerLog.length < 32 * 1024) workerLog += chunk.toString("utf8");
      });
      try {
        await waitForWorker(python, redisUrl, workerChild, env);
      } catch (error) {
        throw new Error(`${error.message}${workerLog ? `: ${sanitizeError(workerLog.slice(-400))}` : ""}`);
      }
    }
    function signalWorker(proc, signal) {
      try {
        process.kill(-proc.pid, signal);
      } catch {
        try {
          proc.kill(signal);
        } catch {
          // already gone
        }
      }
    }
    async function killWorker({ force = false } = {}) {
      const proc = workerChild;
      workerChild = null;
      if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          signalWorker(proc, "SIGKILL");
          resolve();
        }, force ? 2000 : 4000);
        proc.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
        signalWorker(proc, force ? "SIGKILL" : "SIGTERM");
      });
    }
    if (worker) {
      await spawnWorker();
    }
    return {
      baseUrl,
      databaseUrl: tempUrl,
      dbName,
      port,
      async stopWorker(options = {}) {
        await killWorker(options);
      },
      async startWorker() {
        await spawnWorker();
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        process.removeListener("exit", killChildOnExit);
        await killWorker();
        await stopProcess(child);
        await dbCommand(python, CLEAR_HEARTBEAT_SCRIPT, {
          ...commonEnv,
          VERIFY_REDIS_URL: redisUrl,
        }).catch(() => {});
        const cleanup = { server_stopped: true, db_dropped: false, error: null };
        try {
          await dbCommand(python, DDL_SCRIPT, { ...commonEnv, VERIFY_DB_ACTION: "drop" });
          cleanup.db_dropped = true;
        } catch (error) {
          cleanup.error = sanitizeError(error.message);
        }
        return cleanup;
      },
    };
  } catch (error) {
    if (killChildOnExit) process.removeListener("exit", killChildOnExit);
    await stopProcess(workerChild);
    await stopProcess(child);
    await dbCommand(python, CLEAR_HEARTBEAT_SCRIPT, {
      ...commonEnv,
      VERIFY_REDIS_URL: redisUrl,
    }).catch(() => {});
    await dbCommand(python, DDL_SCRIPT, { ...commonEnv, VERIFY_DB_ACTION: "drop" }).catch(() => {});
    throw error;
  }
}
