// Authorized model access through the configured local CLI (default: claude).
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";

import { redactText } from "./evidence.js";

const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export class ModelError extends Error {
  constructor(message, kind = "error") {
    super(message);
    this.name = "ModelError";
    this.kind = kind;
  }
}

export function resolveExecutable(command, env = process.env) {
  if (!command) return null;
  if (command.includes(path.sep)) {
    try {
      accessSync(command, constants.X_OK);
      return command;
    } catch {
      return null;
    }
  }
  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, command);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // continue searching
    }
  }
  return null;
}

export function checkModelAvailability(env = process.env) {
  const configuredCommand = env.TEST_LENS_MODEL_COMMAND;
  const command = configuredCommand === undefined ? "claude" : configuredCommand;
  const executable = resolveExecutable(command, env);
  if (!executable) {
    return {
      available: false,
      reason: configuredCommand === undefined
        ? "未找到 claude 命令"
        : "未找到配置的模型命令",
      command: command || null,
    };
  }
  if (configuredCommand === undefined) {
    const credentialKeys = ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"];
    const hasCredential = credentialKeys.some((key) => typeof env[key] === "string" && env[key].length > 0);
    if (!hasCredential) {
      return { available: false, reason: "未检测到授权模型认证环境", command: "claude" };
    }
  }
  return { available: true, reason: null, command, executable };
}

export function modelVersionFromEnvelope(envelope, env = process.env) {
  if (envelope && envelope.modelUsage && typeof envelope.modelUsage === "object") {
    const keys = Object.keys(envelope.modelUsage);
    if (keys.length > 0) return keys[0];
  }
  if (env.ANTHROPIC_MODEL) return env.ANTHROPIC_MODEL;
  return "claude-cli";
}

function runCli(executable, args, { env, timeoutMs, abortSignal = null, stdinText = null }) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (stdinText !== null && stdinText !== undefined) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(stdinText), "utf8");
    } else {
      child.stdin.end();
    }
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timer = null;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill("SIGKILL");
      reject(new ModelError("探索已取消", "cancelled"));
    };
    if (abortSignal) {
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      child.kill("SIGKILL");
      reject(new ModelError("模型调用超时", "timeout"));
    }, timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
      if (Buffer.byteLength(stdout) > MAX_OUTPUT_BYTES) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(new ModelError("模型输出超过上限", "error"));
      }
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 64 * 1024) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new ModelError(redactText(`无法启动模型命令: ${error.message}`, 300), "unavailable"));
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function classifyFailure(code, stderr) {
  const text = `${code} ${stderr}`.toLowerCase();
  if (
    text.includes("authentication") ||
    text.includes("api key") ||
    text.includes("unauthorized") ||
    text.includes("401") ||
    text.includes("403") ||
    text.includes("not logged in")
  ) {
    return "auth";
  }
  return "error";
}

export async function callModel({
  prompt,
  systemPrompt,
  env = process.env,
  timeoutMs = 120_000,
  executable = null,
  signal = null,
}) {
  if (signal?.aborted) throw new ModelError("探索已取消", "cancelled");
  const resolved = executable || resolveExecutable(env.TEST_LENS_MODEL_COMMAND ?? "claude", env);
  if (!resolved) throw new ModelError("未找到模型命令", "unavailable");
  const args = [
    "-p",
    "--output-format",
    "json",
    "--tools",
    "",
    "--no-session-persistence",
    "--system-prompt",
    systemPrompt,
  ];
  let { code, signal: exitSignal, stdout, stderr } = await runCli(resolved, args, {
    env,
    timeoutMs,
    abortSignal: signal,
    stdinText: prompt ?? "",
  });
  if (code !== 0) {
    const kind = classifyFailure(code, stderr);
    const detail = redactText(stderr || exitSignal || `退出码 ${code}`, 300);
    throw new ModelError(`模型调用失败: ${detail}`, kind);
  }
  let envelope;
  try {
    envelope = JSON.parse(stdout.trim());
  } catch {
    throw new ModelError("模型输出不是有效 JSON 信封", "error");
  }
  if (envelope && envelope.is_error) {
    const message = redactText(String(envelope.result || envelope.message || "模型返回错误"), 300);
    const kind = classifyFailure(message, "");
    throw new ModelError(message, kind === "auth" ? "auth" : "error");
  }
  const text = typeof envelope?.result === "string" ? envelope.result : String(envelope?.result ?? "");
  return {
    text,
    modelVersion: modelVersionFromEnvelope(envelope, env),
    durationMs: typeof envelope?.duration_ms === "number" ? envelope.duration_ms : null,
  };
}

export function parseActionText(text) {
  if (typeof text !== "string") return null;
  const cleaned = text.replace(/```json/gi, "```").replace(/```/g, "");
  const start = cleaned.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        try {
          const parsed = JSON.parse(cleaned.slice(start, i + 1));
          return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}
