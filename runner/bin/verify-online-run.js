#!/usr/bin/env node
// Isolated end-to-end verification for the first model-free browser run.
// Starts a throwaway Test Lens stack (temp database, API, worker, frontend,
// hosted browser executor container and controlled target pages), then walks
// the regular user through the web UI. Never touches deployed services.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import { serveFrontend } from "../../frontend/tests/serve.mjs";
import onlineSuite from "../../selftest/online-suite.json" with { type: "json" };
import { launchChromium } from "../lib/browser.js";
import { redactSecrets } from "../lib/evidence.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";
import { PlatformClient } from "../lib/platform.js";
import { startTestSite } from "../testsite/site.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "../..");
const RUNNER_DIR = path.join(ROOT, "runner");
const BACKEND_DIR = path.join(ROOT, "backend");
const PYTHON = path.join(BACKEND_DIR, ".venv", "bin", "python");
const EXECUTOR_IMAGE = "test-lens-browser-executor:verify-online-run";
const SYSTEM_ID = "test-lens";
const BUILD_ID = "bld_online_v1";
const SUITE_ID = "health-check";
const USER_ID = "usr_verify";
const USERNAME = "verify";
const PASSWORD = "verify-password-1";
const TASKSITE_ABNORMAL = "health-abnormal";
const TASKSITE_MISSING = "health-missing";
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
    await new Promise((resolve) => setTimeout(resolve, 200));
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
  const name = `tl-online-exec-${process.pid}-${randomBytes(3).toString("hex")}`;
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
  const url = `http://127.0.0.1:${port}`;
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
from test_lens.catalog.models import BuildModel, EnvironmentModel, SystemModel
from test_lens.identity.service import create_user
from test_lens.shared.db import async_session_factory, engine

async def main():
    await create_user("verify", "verify-password-1", "usr_verify")
    async with async_session_factory() as session:
        async with session.begin():
            session.add(SystemModel(id="test-lens", name="见微测试部署", description="", created_ms=1))
            await session.flush()
            session.add(BuildModel(id="bld_online_v1", system_id="test-lens", build="online-v1", commit=None, created_ms=2))
            for index, (env_id, name, target_id) in enumerate([
                ("browser", "服务器浏览器（见微健康检查）", "health"),
                ("browser-abnormal", "故障对照（异常）", "health-abnormal"),
                ("browser-missing", "故障对照（缺证）", "health-missing"),
            ]):
                session.add(EnvironmentModel(
                    id=env_id,
                    name=name,
                    adapter="browser",
                    config={"target_id": target_id},
                    created_ms=10 + index,
                ))
    await engine.dispose()

asyncio.run(main())
`;

const REPORT_COUNT_SCRIPT = `import asyncio, json, os
import asyncpg

async def main():
    url = os.environ["DB_URL"].replace("postgresql+asyncpg://", "postgresql://", 1)
    conn = await asyncpg.connect(url)
    try:
        reports = await conn.fetchval("SELECT count(*) FROM reports WHERE run_id = $1", os.environ["RUN_ID"])
        runs = await conn.fetchval("SELECT count(*) FROM runs WHERE suite_id = $1", os.environ["SUITE_ID"])
        trials = await conn.fetchval("SELECT count(*) FROM trials WHERE run_id = $1", os.environ["RUN_ID"])
    finally:
        await conn.close()
    print(json.dumps({"reports": reports, "runs": runs, "trials": trials}))

asyncio.run(main())
`;

async function reportCounts(databaseUrl, runId) {
  const stdout = await runPython(REPORT_COUNT_SCRIPT, {
    ...process.env,
    DB_URL: databaseUrl,
    RUN_ID: runId,
    SUITE_ID,
  });
  return JSON.parse(stdout.trim().split("\n").pop());
}

async function readTargetPage(page, url) {
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.getByRole("button", { name: "展开", exact: true }).click();
  const values = {};
  for (const name of ["database", "redis", "storage"]) {
    const locator = page.getByTestId(`health-${name}-status`);
    await locator.waitFor();
    values[name] = (await locator.innerText()).trim();
  }
  return values;
}

function trialFacts(details) {
  return Object.fromEntries(
    details.map((detail) => [
      detail.trial.row_id,
      detail.result.facts.status?.text?.trim() ?? "",
    ]),
  );
}

async function runFromWeb({ root, page, api, environmentId, expectTitle }) {
  await page.goto(`${root}runs?suiteId=${SUITE_ID}&suiteVersion=1`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByLabel("被测系统", { exact: true }).selectOption(SYSTEM_ID);
  await page.getByLabel("构建版本", { exact: true }).selectOption(BUILD_ID);
  await page.getByLabel("运行环境", { exact: true }).selectOption(environmentId);
  await page.getByRole("radio", { name: "全部", exact: true }).click();
  await page.getByRole("button", { name: "开始运行", exact: true }).click();
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/);
  const runId = page.url().split("/").pop();
  const finished = await waitUntil(async () => {
    const run = await api.getRun(runId);
    return run.state === "FINISHED" || run.state === "CANCELLED" ? run : null;
  }, `${expectTitle}: 运行未按时封存`);
  assert.equal(finished.state, "FINISHED", `${expectTitle}: 运行未正常封存`);
  const trials = await api.listTrials(runId);
  assert.equal(trials.items.length, 3, `${expectTitle}: 试验数量不是 3`);
  const details = [];
  for (const trial of trials.items) {
    details.push(await api.getTrial(trial.id));
  }
  return { runId, run: finished, trials, details };
}

async function checkRunUI({ page, runId, expectedLabels }) {
  await page.goto(`${page.url().split("/runs/")[0]}/runs/${runId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByText("本次封存结论（单次报告）").waitFor();
  for (const label of expectedLabels) {
    await page.getByRole("cell", { name: label, exact: true }).first().waitFor();
  }
  for (const kind of ["test", "analysis"]) {
    await page.locator(`a[download][href="/api/v1/runs/${runId}/reports/${kind}"]`).waitFor();
  }
}

async function main() {
  let executor = null;
  let platform = null;
  let frontend = null;
  let browser = null;
  const abnormalSite = await startTestSite({ healthMode: "abnormal" });
  const missingSite = await startTestSite({ healthMode: "missing" });
  try {
    executor = await startExecutor();
    const frontendPort = await freePort();
    const frontendUrl = `http://127.0.0.1:${frontendPort}`;
    const targets = [
      {
        id: "health",
        name: "见微健康检查",
        allowed_users: [USER_ID],
        entry_url: `${frontendUrl}/selftest`,
        allowed_origins: [frontendUrl],
        dependency_origins: [],
        login_mode: "none",
        system_id: SYSTEM_ID,
        build_id: BUILD_ID,
      },
      {
        id: TASKSITE_ABNORMAL,
        name: "故障对照（异常）",
        allowed_users: [USER_ID],
        entry_url: `${abnormalSite.origin}/selftest`,
        allowed_origins: [abnormalSite.origin],
        dependency_origins: [],
        login_mode: "none",
        system_id: SYSTEM_ID,
        build_id: BUILD_ID,
      },
      {
        id: TASKSITE_MISSING,
        name: "故障对照（缺证）",
        allowed_users: [USER_ID],
        entry_url: `${missingSite.origin}/selftest`,
        allowed_origins: [missingSite.origin],
        dependency_origins: [],
        login_mode: "none",
        system_id: SYSTEM_ID,
        build_id: BUILD_ID,
      },
    ];
    platform = await startIsolatedPlatform({
      label: "verify_online_run",
      worker: true,
      isolatedTestMode: false,
      env: {
        ...process.env,
        TEST_LENS_ISOLATED_REDIS_URL: "redis://localhost:6379/13",
        BROWSER_EXECUTOR_URL: executor.url,
        BROWSER_EXECUTOR_TOKEN: token,
        BROWSER_TARGETS: JSON.stringify(targets),
        HOSTED_BROWSER_ENABLED: "true",
        SESSION_COOKIE_SECURE: "false",
        CORS_ORIGINS: frontendUrl,
        TEST_LENS_MODEL_COMMAND: "",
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
    assert.equal((await api.request("GET", "/api/v1/runs")).data.total, 0);
    console.log("[通过] 隔离全栈就绪：空账号工作台、管理员关联的站点/系统/构建/浏览器环境");

    const { browser: launched } = await launchChromium();
    browser = launched;
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(20_000);
    await page.goto(root, { waitUntil: "domcontentloaded" });
    await page.getByLabel("用户名").fill(USERNAME);
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/");
    await page.getByText("从见微自测开始", { exact: true }).waitFor();

    await page.goto(`${root}suites`, { waitUntil: "domcontentloaded" });
    await page.getByText("还没有测试集", { exact: true }).waitFor();
    await page.getByRole("radio", { name: "展开健康检查", exact: true }).click();
    await page.getByText("发布预览：展开健康检查", { exact: true }).waitFor();
    await page.getByRole("cell", { name: "PostgreSQL", exact: true }).waitFor();
    await page.getByRole("cell", { name: "Redis", exact: true }).waitFor();
    await page.getByRole("cell", { name: "RustFS", exact: true }).waitFor();
    await page.getByLabel("测试集 ID").fill(SUITE_ID);
    await page.getByRole("button", { name: "发布测试集 v1", exact: true }).click();
    await page.getByText("测试集版本已发布", { exact: true }).waitFor();
    const published = await api.getSuiteVersion(SUITE_ID, 1);
    assert.equal(published.status, 200);
    assert.deepEqual(published.data.spec, onlineSuite);
    console.log("[通过] 通过网页发布三行步骤型清单（无需命令或 JSON）");

    const pageContext = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    pageContext.setDefaultTimeout(20_000);
    const normalActual = await readTargetPage(pageContext, `${frontendUrl}/selftest`);
    assert.deepEqual(normalActual, { database: "正常", redis: "正常", storage: "正常" });
    await pageContext.close();

    const normal = await runFromWeb({
      root,
      page,
      api,
      environmentId: "browser",
      expectTitle: "正常运行",
    });
    assert.deepEqual(
      Object.fromEntries(normal.trials.items.map((trial) => [trial.row_id, trial.verdict])),
      { database: "PASS", redis: "PASS", storage: "PASS" },
    );
    assert.deepEqual(trialFacts(normal.details), normalActual);
    assert.equal(normal.details.length, 3);
    for (const detail of normal.details) {
      const check = detail.result.checks.find((item) => item.id === "status_text");
      assert.equal(check.actual, "正常");
      assert.equal(check.expected, "正常");
      assert.equal(check.status, "PASS");
    }
    const normalCounts = await reportCounts(platform.databaseUrl, normal.runId);
    assert.deepEqual(normalCounts, { reports: 1, runs: 1, trials: 3 });
    const normalReport = await api.getReport(normal.runId, "test");
    assert.match(normalReport, new RegExp(normal.runId));
    await checkRunUI({
      page,
      runId: normal.runId,
      expectedLabels: ["PostgreSQL", "Redis", "RustFS"],
    });
    console.log("[通过] 正常三行：3 条 PASS、单一运行与单一报告，页面与目标实际记录一致");

    const abnormalPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const abnormalActual = await readTargetPage(
      abnormalPage,
      `${abnormalSite.origin}/selftest`,
    );
    await abnormalPage.close();
    assert.equal(abnormalActual.redis, "异常");
    const abnormal = await runFromWeb({
      root,
      page,
      api,
      environmentId: "browser-abnormal",
      expectTitle: "异常对照",
    });
    const abnormalVerdicts = Object.fromEntries(
      abnormal.trials.items.map((trial) => [trial.row_id, trial.verdict]),
    );
    assert.deepEqual(abnormalVerdicts, { database: "PASS", redis: "FAIL", storage: "PASS" });
    assert.deepEqual(trialFacts(abnormal.details), abnormalActual);
    assert.equal(
      (await api.getGateDecision(abnormal.runId)).decision,
      "BLOCKED",
    );
    assert.equal(abnormal.details.find((item) => item.trial.row_id === "redis").trial.reason, "ASSERTION_FAILED");
    assert.deepEqual(await reportCounts(platform.databaseUrl, abnormal.runId), {
      reports: 1,
      runs: 2,
      trials: 3,
    });
    assert.ok(abnormalSite.requests.some((entry) => entry.startsWith("GET /selftest")));
    assert.deepEqual(abnormalSite.writes, []);
    console.log("[通过] 明确显示异常：Redis 行失败并保留预期/实际，单一报告，目标无写入");

    const missingPage = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    const missingActual = await readTargetPage(
      missingPage,
      `${missingSite.origin}/selftest`,
    );
    await missingPage.close();
    assert.equal(missingActual.storage, "");
    const missing = await runFromWeb({
      root,
      page,
      api,
      environmentId: "browser-missing",
      expectTitle: "缺证对照",
    });
    const missingVerdicts = Object.fromEntries(
      missing.trials.items.map((trial) => [trial.row_id, trial.verdict]),
    );
    assert.deepEqual(missingVerdicts, { database: "PASS", redis: "PASS", storage: "UNKNOWN" });
    assert.equal(
      missing.trials.items.find((trial) => trial.row_id === "storage").reason,
      "MISSING_TEXT",
    );
    assert.deepEqual(trialFacts(missing.details), missingActual);
    assert.equal((await api.getGateDecision(missing.runId)).decision, "INCOMPLETE");
    assert.deepEqual(await reportCounts(platform.databaseUrl, missing.runId), {
      reports: 1,
      runs: 3,
      trials: 3,
    });
    assert.ok(missingSite.requests.some((entry) => entry.startsWith("GET /selftest")));
    assert.deepEqual(missingSite.writes, []);
    console.log("[通过] 未读到状态记为未知并保留原因，单一报告，目标无写入");

    assert.equal(process.env.TEST_LENS_MODEL_COMMAND || "", "");
    console.log("[通过] 未配置模型仍完成全部浏览器运行；隔离环境已清理");
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (frontend) await frontend.close().catch(() => {});
    if (platform) await platform.stop().catch(() => {});
    await abnormalSite.close().catch(() => {});
    await missingSite.close().catch(() => {});
    if (executor) await executor.stop().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[失败] ${sanitize(error?.message || String(error))}`);
  process.exit(1);
});
