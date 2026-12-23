#!/usr/bin/env node
// Isolated end-to-end verification for server-side exploration using an
// authorized OpenAI-compatible model endpoint. Never touches deployed services.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import { serveFrontend } from "../../frontend/tests/serve.mjs";
import { launchChromium } from "../lib/browser.js";
import { redactSecrets } from "../lib/evidence.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";
import { PlatformClient } from "../lib/platform.js";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "../..");
const RUNNER_DIR = path.join(ROOT, "runner");
const BACKEND_DIR = path.join(ROOT, "backend");
const PYTHON = path.join(BACKEND_DIR, ".venv", "bin", "python");
const EXECUTOR_IMAGE = "test-lens-browser-executor:verify-online-run";
const SYSTEM_ID = "test-lens";
const USER_ID = "usr_verify";
const USERNAME = "verify";
const PASSWORD = "verify-password-1";
const token = randomBytes(24).toString("hex");
function readDotEnv() {
  const file = path.join(ROOT, ".env");
  if (!existsSync(file)) return {};
  const values = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}
const fileEnv = readDotEnv();
const modelBaseUrl = String(
  process.env.EXPLORATION_MODEL_BASE_URL ?? fileEnv.EXPLORATION_MODEL_BASE_URL ?? "",
).trim();
const modelName = String(
  process.env.EXPLORATION_MODEL_NAME ?? fileEnv.EXPLORATION_MODEL_NAME ?? "",
).trim();
const modelApiKey = String(
  process.env.EXPLORATION_MODEL_API_KEY ?? fileEnv.EXPLORATION_MODEL_API_KEY ?? "",
).trim();

function sanitize(value) {
  return redactSecrets(String(value ?? ""), [token, modelApiKey], 4000);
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

async function waitUntil(check, message, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`${message}${lastError ? `: ${sanitize(lastError.message)}` : ""}`);
}

async function runPython(script, env, timeoutMs = 30_000) {
  const result = await execFileAsync(PYTHON, ["-c", script], {
    cwd: BACKEND_DIR,
    env,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return result.stdout;
}

async function startExecutor() {
  await execFileAsync(
    "docker",
    [
      "build",
      "-q",
      "-f",
      path.join(RUNNER_DIR, "executor", "Dockerfile"),
      "--target",
      "executor",
      "-t",
      EXECUTOR_IMAGE,
      RUNNER_DIR,
    ],
    { cwd: ROOT, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const port = await freePort();
  const name = `tl-explore-exec-${process.pid}-${randomBytes(3).toString("hex")}`;
  const url = `http://127.0.0.1:${port}`;
  await execFileAsync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "--network",
      "host",
      "--user",
      "10001:10001",
      "--read-only",
      "--tmpfs",
      "/tmp:size=128m,mode=1777,nosuid,nodev",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--security-opt",
      "seccomp=unconfined",
      "--pids-limit",
      "256",
      "--memory",
      "1g",
      "--cpus",
      "1",
      "--init",
      "-e",
      `BROWSER_EXECUTOR_TOKEN=${token}`,
      "-e",
      "BROWSER_EXECUTOR_BIND=127.0.0.1",
      "-e",
      `BROWSER_EXECUTOR_PORT=${port}`,
      EXECUTOR_IMAGE,
    ],
    { cwd: ROOT, timeout: 60_000 },
  );
  try {
    await waitUntil(async () => {
      const response = await fetch(`${url}/internal/browser/v1/ready`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (response.status === 200) {
        const body = await response.json();
        if (body.ready) return body;
      }
      if (response.status === 503) {
        const body = await response.json().catch(() => ({}));
        if (body.starting === false) {
          throw new Error(`浏览器执行器未就绪: ${body.reason || "未知原因"}`);
        }
      }
      return null;
    }, "等待隔离浏览器执行器就绪超时", 30_000);
  } catch (error) {
    const logs = await execFileAsync("docker", ["logs", name], {
      cwd: ROOT,
      timeout: 10_000,
    }).catch(() => ({ stdout: "", stderr: "" }));
    await execFileAsync("docker", ["rm", "-f", name], { cwd: ROOT }).catch(() => {});
    throw new Error(`${error.message}\n${sanitize(logs.stdout + logs.stderr).slice(-1000)}`);
  }
  return {
    url,
    async stop() {
      await execFileAsync("docker", ["rm", "-f", name], { cwd: ROOT, timeout: 30_000 }).catch(
        () => {},
      );
    },
  };
}

const SEED_SCRIPT = `import asyncio
from test_lens.identity.service import create_user
from test_lens.shared.db import engine

async def main():
    await create_user("verify", "verify-password-1", "usr_verify")
    await engine.dispose()

asyncio.run(main())
`;

async function main() {
  if (!modelBaseUrl || !modelName || !modelApiKey) {
    console.error(
      "[未验证] 未配置已授权的兼容模型端点。请设置 EXPLORATION_MODEL_BASE_URL、EXPLORATION_MODEL_NAME 与 EXPLORATION_MODEL_API_KEY 后重试。",
    );
    process.exitCode = 2;
    return;
  }
  let executor = null;
  let platform = null;
  let frontend = null;
  let browser = null;
  try {
    executor = await startExecutor();
    const frontendPort = await freePort();
    const frontendUrl = `http://127.0.0.1:${frontendPort}`;
    const targets = [
      {
        id: "health",
        name: "见微健康检查",
        entry_url: `${frontendUrl}/selftest`,
        allowed_origins: [frontendUrl],
        dependency_origins: [],
        login_mode: "none",
        system_id: SYSTEM_ID,
        capture: { region: "main" },
      },
    ];
    platform = await startIsolatedPlatform({
      label: "verify_online_exploration",
      worker: true,
      isolatedTestMode: false,
      env: {
        ...process.env,
        EXPLORATION_MODEL_BASE_URL: modelBaseUrl,
        EXPLORATION_MODEL_NAME: modelName,
        EXPLORATION_MODEL_API_KEY: modelApiKey,
        TEST_LENS_ISOLATED_REDIS_URL: "redis://localhost:6379/12",
        BROWSER_EXECUTOR_URL: executor.url,
        BROWSER_EXECUTOR_TOKEN: token,
        BROWSER_TARGETS: JSON.stringify(targets),
        HOSTED_BROWSER_ENABLED: "true",
        SESSION_COOKIE_SECURE: "false",
        CORS_ORIGINS: frontendUrl,
        TEST_LENS_MODEL_COMMAND: "",
        LEASE_MS: "3000",
        HEARTBEAT_MS: "1000",
      },
      prepare: async ({ databaseUrl, redisUrl }) => {
        await runPython(
          SEED_SCRIPT,
          { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
          60_000,
        );
      },
    });
    frontend = await serveFrontend(platform.baseUrl, { port: frontendPort });
    const root = `${frontendUrl}/`;
    const api = new PlatformClient(platform.baseUrl);
    await api.signIn({ username: USERNAME, password: PASSWORD });
    const getRequest = (id) =>
      api.request("GET", `/api/v1/exploration-requests/${id}`).then((res) => res.data);
    assert.equal((await api.request("GET", "/api/v1/suites")).data.total, 0);
    assert.equal((await api.request("GET", "/api/v1/systems")).data.total, 0);

    const { browser: launched } = await launchChromium();
    browser = launched;
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(20_000);
    await page.goto(root, { waitUntil: "domcontentloaded" });
    await page.getByLabel("用户名").fill(USERNAME);
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/");

    // 无需先登记构建或创建测试集：选择授权站点、填写目标后点击“开始探索”。
    await page.goto(`${root}explorations/new`, { waitUntil: "domcontentloaded" });
    await page.getByLabel("授权站点", { exact: true }).selectOption("health");
    assert.equal(await page.getByLabel("网址", { exact: true }).inputValue(), `${frontendUrl}/selftest`);
    await page
      .getByLabel("目标", { exact: true })
      .fill("展开健康检查，查看 PostgreSQL、Redis 和 RustFS 的状态是否正常");
    await page.getByRole("button", { name: "开始探索", exact: true }).click();
    await page.waitForURL((url) => url.pathname.startsWith("/explorations/tasks/req_"));
    const requestId = new URL(page.url()).pathname.split("/").pop();
    assert.ok(requestId && requestId.startsWith("req_"), "缺少探索请求编号");
    await page.getByRole("heading", { level: 1, name: "探索任务", exact: true }).waitFor();

    const finished = await waitUntil(async () => {
      const detail = await getRequest(requestId);
      if (detail.result) return detail;
      if (detail.status === "STOPPED") {
        throw new Error(
          `探索已停止：${detail.execution?.stop_reason || "未知"} ${detail.execution?.stop_detail || ""}`,
        );
      }
      return null;
    }, "等待真实模型探索完成超时", 180_000);
    assert.equal(finished.execution.state, "FINISHED");
    assert.equal(
      finished.execution.stop_reason,
      "GOAL_REACHED",
      `模型探索未完成目标：${finished.execution.stop_reason} ${finished.execution.stop_detail || ""}`,
    );
    assert.ok(finished.execution.progress.steps >= 2);
    assert.ok(finished.execution.progress.model_calls >= 2);
    assert.ok(finished.execution.model_version, "缺少模型版本记录");
    assert.ok(finished.execution.executor_version, "缺少执行器版本记录");

    const exploration = await api
      .request("GET", `/api/v1/explorations/${finished.result.id}`)
      .then((res) => res.data);
    assert.equal(exploration.exploration_request_id, requestId);
    const openStep = exploration.steps.find((step) => step.facts?.action === "open");
    const clickStep = exploration.steps.find(
      (step) =>
        step.facts?.action === "click" &&
        step.facts?.locator?.role === "button" &&
        step.facts?.locator?.name === "展开",
    );
    assert.ok(openStep, "缺少打开健康检查页面的实际步骤");
    assert.ok(clickStep, "缺少点击“展开”的实际动作证据");
    assert.equal(openStep.object, "/selftest");
    assert.ok(!JSON.stringify(clickStep.facts).includes("selector"), "证据不得保留临时选择器");
    assert.ok(!JSON.stringify(clickStep.facts).includes('"index"'), "证据不得保留临时序号");
    assert.ok(exploration.artifacts.length >= 2, "缺少脱敏截图证据");
    for (const step of [openStep, clickStep]) {
      assert.ok(
        exploration.artifacts.some((artifact) => artifact.id === step.attachment_ref),
        "步骤缺少可回读的脱敏截图附件",
      );
    }
    const shot = exploration.artifacts.find((artifact) => artifact.id === clickStep.attachment_ref);
    const response = await fetch(`${platform.baseUrl}/api/v1/artifacts/${shot.id}`, {
      headers: { Authorization: `Bearer ${api.token}` },
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") || "", /^image\/png/);
    assert.match(response.headers.get("cache-control") || "", /private/);
    assert.match(response.headers.get("cache-control") || "", /no-store/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(bytes.length, shot.bytes);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), shot.sha256);
    assert.equal(bytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
    assert.equal(exploration.safe_actions.length, 0, "复核前不得暴露可回放摘要");

    // 复核入口：从工作台打开探索详情，核对截图与人工复核表单。
    await page.goto(`${root}explorations/tasks/${requestId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByText("已结束", { exact: true }).first().waitFor();
    await page.getByText("目标到达", { exact: true }).first().waitFor();
    await page.getByRole("link", { name: "打开探索记录并复核", exact: true }).click();
    await page.waitForURL(new RegExp(`/explorations/exp_`));
    await page.getByText("人工复核", { exact: true }).waitFor();
    await page.getByText("观察记录", { exact: true }).waitFor();
    const image = page.locator('img[alt^="步骤 step-"]').first();
    await image.waitFor();
    await waitUntil(
      () => image.evaluate((element) => element.complete && element.naturalWidth > 0),
      "探索详情未能加载脱敏截图",
      15_000,
    );
    await page.locator("#review-reason").fill("已核对展开后的三项状态");
    await page.getByRole("button", { name: "确认并生成草稿", exact: true }).click();
    await page.getByText("已确认", { exact: true }).first().waitFor();
    const reviewed = await api
      .request("GET", `/api/v1/explorations/${finished.result.id}`)
      .then((res) => res.data);
    assert.equal(reviewed.reviews.at(-1)?.decision, "CONFIRMED");
    assert.ok(reviewed.safe_actions.some((action) => action.action === "open"));
    assert.ok(
      reviewed.safe_actions.some(
        (action) =>
          action.action === "click" &&
          action.locator?.role === "button" &&
          action.locator?.name === "展开",
      ),
    );
    const suitesAfter = await api.request("GET", "/api/v1/suites").then((res) => res.data);
    assert.equal(suitesAfter.total, 0, "探索与复核不得自动发布任务版本");

    console.log("[通过] 真实兼容模型完成隔离健康检查探索：展开动作、停止原因与执行版本可核对");
    console.log("[通过] 本人可经受控 API 回读脱敏截图，页面对应步骤与复核入口可见");
    console.log("[通过] 复核后仅生成安全动作摘要与草稿入口，未自动发布任务或改变门禁");
  } catch (error) {
    if (error?.kind === "unverified") {
      console.error(`[未验证] ${sanitize(error.message)}`);
      process.exitCode = 2;
      return;
    }
    throw error;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (frontend) await frontend.close().catch(() => {});
    if (platform) await platform.stop().catch(() => {});
    if (executor) await executor.stop().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[失败] ${sanitize(error?.message || String(error))}`);
  process.exit(1);
});
