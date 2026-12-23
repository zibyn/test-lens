// Test-only bridge for loading historical exploration samples through the
// backend pytest helper. Callers pass the temporary database info provided by
// isolated-platform.js so no production or default business database is used.
import { spawn } from "node:child_process";
import path from "node:path";

import { redactText } from "./evidence.js";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const BACKEND_DIR = path.join(ROOT, "backend");
const HELPER_PATH = path.join(BACKEND_DIR, "tests", "history_samples.py");
const PYTHON_PATH = path.join(BACKEND_DIR, ".venv", "bin", "python");

function sanitize(text) {
  return redactText(String(text || ""), 600)
    .replace(/:\/\/[^:@/\s]+:[^@/\s]+@/g, "://[redacted]@")
    .trim();
}

function runHelper(python, payload, env, timeoutMs = 60_000) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [HELPER_PATH], {
      cwd: BACKEND_DIR,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("历史样本装载超时"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      if (stdout.length < 256 * 1024) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 256 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(sanitize(error.message)));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`历史样本装载失败 (退出码 ${code}): ${sanitize(stderr || stdout)}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim().split("\n").pop() || "{}"));
      } catch (error) {
        reject(new Error(`历史样本装载输出无法解析: ${sanitize(error.message)}`));
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function loadHistorySamples(
  { databaseUrl, redisUrl, ...spec },
  { python = PYTHON_PATH, env = process.env, timeoutMs = 60_000 } = {},
) {
  if (typeof databaseUrl !== "string" || !databaseUrl) {
    throw new Error("历史样本装载需要隔离临时库连接 (databaseUrl)");
  }
  const childEnv = { ...env, DATABASE_URL: databaseUrl };
  if (redisUrl) childEnv.REDIS_URL = redisUrl;
  return runHelper(python, spec, childEnv, timeoutMs);
}

// Returns a callback matching startIsolatedPlatform's `prepare` option.
export function createHistorySamplePrepare(spec, options = {}) {
  return async ({ databaseUrl, redisUrl }) =>
    loadHistorySamples({ ...spec, databaseUrl, redisUrl }, options);
}

export default loadHistorySamples;
