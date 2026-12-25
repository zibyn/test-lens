#!/usr/bin/env node
// Isolated end-to-end verification for the first model-free browser run.
// Starts a throwaway Test Lens stack (temp database, API, worker, frontend,
// hosted browser executor container and controlled target pages), then walks
// the regular user through the web UI. Never touches deployed services.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
const TASKSITE_SLOW = "health-slow";
const TARGET_FOR_ENV = {
  browser: "health",
  "browser-abnormal": TASKSITE_ABNORMAL,
  "browser-missing": TASKSITE_MISSING,
  "browser-slow": TASKSITE_SLOW,
};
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
  const url = `http://127.0.0.1:${port}`;
  async function launch() {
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
  }
  await launch();
  let running = true;
  async function stop() {
    running = false;
    await execFileAsync("docker", ["rm", "-f", name], { cwd: ROOT, timeout: 30_000 }).catch(
      () => {},
    );
  }
  return {
    url,
    async kill() {
      if (!running) return;
      running = false;
      await execFileAsync("docker", ["kill", name], { cwd: ROOT, timeout: 30_000 }).catch(
        () => {},
      );
      await execFileAsync("docker", ["rm", "-f", name], { cwd: ROOT, timeout: 30_000 }).catch(
        () => {},
      );
    },
    async restart() {
      if (running) await stop();
      await launch();
      running = true;
    },
    stop,
  };
}

const SEED_SCRIPT = `import asyncio
from test_lens.catalog.models import BuildModel, EnvironmentModel, SystemModel
from test_lens.identity.service import create_user
from test_lens.shared.db import async_session_factory, engine

async def main():
    await create_user("verify", "verify-password-1", "usr_verify")
    await create_user("other", "other-password-1", "usr_other")
    async with async_session_factory() as session:
        async with session.begin():
            session.add(SystemModel(id="test-lens", name="见微测试部署", description="", created_ms=1))
            await session.flush()
            session.add(BuildModel(id="bld_online_v1", system_id="test-lens", build="online-v1", commit=None, created_ms=2))
            for index, (env_id, name) in enumerate([
                ("browser", "服务器浏览器（见微健康检查）"),
                ("browser-abnormal", "故障对照（异常）"),
                ("browser-missing", "故障对照（缺证）"),
                ("browser-slow", "慢速验证（取消与恢复）"),
            ]):
                session.add(EnvironmentModel(
                    id=env_id,
                    name=name,
                    adapter="browser",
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

async function startRunFromWeb({ root, page, environmentId, repeats }) {
  await page.goto(`${root}runs?suiteId=${SUITE_ID}&suiteVersion=1`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByLabel("被测对象", { exact: true }).selectOption(SYSTEM_ID);
  await page.getByLabel("被测版本", { exact: true }).selectOption(BUILD_ID);
  await page.getByLabel("运行环境", { exact: true }).selectOption(environmentId);
  await page.getByLabel("访问入口", { exact: true }).selectOption(TARGET_FOR_ENV[environmentId]);
  await page.getByRole("radio", { name: "全量测试", exact: true }).click();
  if (repeats !== undefined) {
    await page.getByLabel("重复次数（1-10）", { exact: true }).fill(String(repeats));
  }
  await page.getByRole("button", { name: "开始测试", exact: true }).click();
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/);
  return page.url().split("/").pop();
}

async function runFromWeb({ root, page, api, environmentId, expectTitle }) {
  const runId = await startRunFromWeb({ root, page, environmentId });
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

async function createRunFromApi(api, { environmentId, key, selection }) {
  const response = await api.request("POST", "/api/v1/runs", {
    body: {
      system_id: SYSTEM_ID,
      build_id: BUILD_ID,
      environment_id: environmentId,
      target_id: TARGET_FOR_ENV[environmentId],
      suite: { id: SUITE_ID, version: 1 },
      repeats: 1,
      selection: selection ?? { kind: "all" },
    },
    headers: { "Idempotency-Key": key },
    expect: [202],
  });
  return response.data;
}

async function waitRunTerminal(api, runId, timeoutMs = 30_000) {
  return waitUntil(async () => {
    const run = await api.getRun(runId);
    return run.state === "FINISHED" || run.state === "CANCELLED" ? run : null;
  }, `运行 ${runId} 未按时进入终态`, timeoutMs);
}

async function runToCompletionViaApi(api, { environmentId, key, selection }) {
  const run = await createRunFromApi(api, { environmentId, key, selection });
  const finished = await waitRunTerminal(api, run.id);
  assert.equal(finished.state, "FINISHED", `${key}: 运行未正常封存`);
  const trials = await api.listTrials(run.id);
  return { run: finished, trials, details: await Promise.all(trials.items.map((trial) => api.getTrial(trial.id))) };
}

function requestCount(site, entry) {
  return site.requests.filter((item) => item === entry).length;
}

async function waitForSlotAvailable(url, timeoutMs = 15_000) {
  return waitUntil(async () => {
    const response = await fetch(`${url}/internal/browser/v1/ready`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (response.status !== 200) return null;
    const body = await response.json();
    return body.slot_available === true ? body : null;
  }, "等待浏览器执行器名额释放超时", timeoutMs);
}

async function checkRunUI({ page, runId, expectedLabels }) {
  await page.goto(`${page.url().split("/runs/")[0]}/runs/${runId}`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByText("单次结论", { exact: true }).first().waitFor();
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
  const slowSite = await startTestSite({ healthMode: "slow" });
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
        build_id: BUILD_ID,
        capture: { region: "main" },
      },
      {
        id: TASKSITE_ABNORMAL,
        name: "故障对照（异常）",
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
        entry_url: `${missingSite.origin}/selftest`,
        allowed_origins: [missingSite.origin],
        dependency_origins: [],
        login_mode: "none",
        system_id: SYSTEM_ID,
        build_id: BUILD_ID,
      },
      {
        id: TASKSITE_SLOW,
        name: "慢速验证站点",
        entry_url: `${slowSite.origin}/selftest`,
        allowed_origins: [slowSite.origin],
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
        EXPLORATION_MODEL_BASE_URL: "",
        EXPLORATION_MODEL_NAME: "",
        EXPLORATION_MODEL_API_KEY: "",
        TEST_LENS_WORKER_LOOP: "",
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
    assert.equal((await api.request("GET", "/api/v1/runs")).data.total, 0);
    console.log("[通过] 隔离全栈就绪：空账号工作台、管理员关联的站点/系统/构建/浏览器环境");

    const { browser: launched } = await launchChromium();
    browser = launched;
    const userContext = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    let page = await userContext.newPage();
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
    await page.getByLabel("用例 1 第 1 个样例 显示项", { exact: true }).waitFor();
    assert.equal(
      await page.getByLabel("用例 1 第 1 个样例 显示项", { exact: true }).inputValue(),
      "PostgreSQL"
    );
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

    const databaseDetail = normal.details.find((detail) => detail.trial.row_id === "database");
    const statusShot = databaseDetail.artifacts.find(
      (artifact) => artifact.media_type === "image/png" && artifact.step_id === "status",
    );
    assert.ok(statusShot, "正常运行的 status 步骤缺少脱敏截图附件");
    assert.match(normalReport, new RegExp(statusShot.id));
    const statusEvidence = databaseDetail.evidence.find((entry) => entry.object === "status");
    assert.equal(statusEvidence.attachment_ref, statusShot.id);
    assert.equal(statusEvidence.missing_reason, null);
    const shotResponse = await fetch(
      `${platform.baseUrl}/api/v1/artifacts/${statusShot.id}`,
      { headers: { Authorization: `Bearer ${api.token}` } },
    );
    assert.equal(shotResponse.status, 200);
    assert.match(shotResponse.headers.get("content-type") || "", /^image\/png/);
    assert.match(shotResponse.headers.get("cache-control") || "", /private/);
    assert.match(shotResponse.headers.get("cache-control") || "", /no-store/);
    assert.equal(shotResponse.headers.get("location"), null);
    const shotBytes = Buffer.from(await shotResponse.arrayBuffer());
    assert.equal(shotBytes.length, statusShot.bytes, "截图响应字节数与附件记录不一致");
    assert.equal(
      createHash("sha256").update(shotBytes).digest("hex"),
      statusShot.sha256,
      "API 直接读取的截图摘要与附件记录不一致",
    );
    assert.equal(shotBytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");

    await checkRunUI({
      page,
      runId: normal.runId,
      expectedLabels: ["PostgreSQL", "Redis", "RustFS"],
    });

    // Restart the executor and read the same screenshot from a brand-new login
    // session, while another account must receive no image bytes.
    await executor.restart();
    await waitForSlotAvailable(executor.url, 15_000);
    const otherComputer = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    try {
      const remotePage = await otherComputer.newPage();
      remotePage.setDefaultTimeout(20_000);
      remotePage.setDefaultNavigationTimeout(20_000);
      await remotePage.goto(root, { waitUntil: "domcontentloaded" });
      await remotePage.getByLabel("用户名").fill(USERNAME);
      await remotePage.getByLabel("密码").fill(PASSWORD);
      await remotePage.getByRole("button", { name: "登录", exact: true }).click();
      await remotePage.waitForURL((url) => url.pathname === "/");
      await remotePage.goto(`${root}runs/${normal.runId}`, { waitUntil: "domcontentloaded" });
      await remotePage.getByText("单次结论", { exact: true }).first().waitFor();
      await remotePage
        .getByRole("row")
        .filter({ hasText: "database" })
        .first()
        .click();
      await remotePage.getByText("步骤截图与媒体证据", { exact: true }).waitFor();
      const expectedHref = `/api/v1/artifacts/${statusShot.id}`;
      const screenshotLink = remotePage.locator(`a[href="${expectedHref}"]`).first();
      await screenshotLink.waitFor();
      assert.equal(await screenshotLink.getAttribute("href"), expectedHref);
      const statusImage = remotePage.locator('img[alt="步骤 status 的脱敏截图"]').first();
      await statusImage.waitFor();
      await waitUntil(
        () =>
          statusImage.evaluate((img) => img.complete && img.naturalWidth > 0),
        "重启执行器后新会话未能加载脱敏截图",
        15_000,
      );
      const secondRead = await otherComputer.request.get(new URL(expectedHref, root).href);
      assert.equal(secondRead.status(), 200);
      assert.match(secondRead.headers()["content-type"] || "", /^image\/png/);
      const secondBytes = await secondRead.body();
      assert.equal(
        createHash("sha256").update(secondBytes).digest("hex"),
        statusShot.sha256,
        "新会话经同源接口读回的截图摘要不一致",
      );
      await remotePage.getByText(/默认保留 30 天/).waitFor();

      const otherApi = new PlatformClient(platform.baseUrl);
      await otherApi.signIn({ username: "other", password: "other-password-1" });
      const shared = await fetch(`${platform.baseUrl}/api/v1/artifacts/${statusShot.id}`, {
        headers: { Authorization: `Bearer ${otherApi.token}` },
      });
      assert.equal(shared.status, 200);
      const sharedBytes = Buffer.from(await shared.arrayBuffer());
      assert.equal(
        createHash("sha256").update(sharedBytes).digest("hex"),
        statusShot.sha256,
        "共享账号读回的截图摘要不一致",
      );
      await otherApi.request("DELETE", "/api/v1/session", { expect: [204] });
      const revoked = await fetch(`${platform.baseUrl}/api/v1/artifacts/${statusShot.id}`, {
        headers: { Authorization: `Bearer ${otherApi.token}` },
      });
      assert.equal(revoked.status, 401, "退出登录后的会话应被拒绝");
      const revokedBytes = Buffer.from(await revoked.arrayBuffer());
      assert.notEqual(revokedBytes.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
      assert.ok(revokedBytes.length < 512, "无效会话响应不得包含截图字节");
    } finally {
      await otherComputer.close();
    }
    console.log("[通过] 正常三行：3 条 PASS、单一运行与单一报告，页面与目标实际记录一致");
    console.log("[通过] 重启执行器后新会话仍可回读同一张脱敏截图，链接与摘要一致");
    console.log("[通过] 另一账号可共享读取截图字节，退出后旧会话被拒绝");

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
    await page.goto(`${root}runs/${missing.runId}`, { waitUntil: "domcontentloaded" });
    await page.getByText("单次结论", { exact: true }).first().waitFor();
    await page.getByRole("row").filter({ hasText: "storage" }).first().click();
    await page.getByText("步骤截图与媒体证据", { exact: true }).waitFor();
    await page.getByText(/未配置可采集区域/).first().waitFor();
    await page.getByText(/默认保留 30 天/).waitFor();
    await page.getByText("缺证", { exact: true }).first().waitFor();
    console.log("[通过] 未读到状态记为未知并保留原因，单一报告，目标无写入；缺证提示与保留说明可见");

    // Close the workspace while a slow browser run is executing, reopen it and
    // find the finished run from the list.
    const reopenBaseline = requestCount(slowSite, "GET /selftest");
    const reopenedRunId = await startRunFromWeb({ root, page, environmentId: "browser-slow" });
    await page.close();
    const reopenedFinished = await waitRunTerminal(api, reopenedRunId, 45_000);
    assert.equal(reopenedFinished.state, "FINISHED");
    const reopenedTrials = await api.listTrials(reopenedRunId);
    assert.equal(reopenedTrials.items.length, 3);
    assert.ok(reopenedTrials.items.every((trial) => trial.verdict === "PASS"));
    assert.equal(requestCount(slowSite, "GET /selftest") - reopenBaseline, 3);
    page = await userContext.newPage();
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(20_000);
    await page.goto(`${root}runs`, { waitUntil: "domcontentloaded" });
    const reopenedRow = page
      .getByRole("row")
      .filter({ hasText: reopenedRunId.slice(0, 12) })
      .first();
    await reopenedRow.waitFor();
    assert.match(await reopenedRow.innerText(), /已结束/);
    await reopenedRow.getByRole("link").first().click();
    await page.getByText("单次结论", { exact: true }).first().waitFor();
    console.log("[通过] 关闭工作台后浏览器任务继续执行，重新打开可从列表找回结果");

    // Start another slow run, close the page, reopen the list and cancel from
    // the row action. Later rows must not be visited after cancellation.
    const cancelBaseline = requestCount(slowSite, "GET /selftest");
    const cancelRunId = await startRunFromWeb({ root, page, environmentId: "browser-slow" });
    await page.close();
    page = await userContext.newPage();
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(20_000);
    await page.goto(`${root}runs`, { waitUntil: "domcontentloaded" });
    const cancelRow = page
      .getByRole("row")
      .filter({ hasText: cancelRunId.slice(0, 12) })
      .first();
    await cancelRow.waitFor();
    await waitUntil(
      async () => (await cancelRow.getByRole("button", { name: "取消运行" }).count()) > 0,
      "列表中未显示可取消的运行中任务",
      15_000,
    );
    await waitUntil(
      () => requestCount(slowSite, "GET /selftest") > cancelBaseline,
      "运行未实际访问目标",
      15_000,
    );
    await cancelRow.getByRole("button", { name: "取消运行", exact: true }).click();
    await page.getByRole("button", { name: "确认取消", exact: true }).click();
    const cancelSettled = await waitUntil(async () => {
      const run = await api.getRun(cancelRunId);
      return run.state === "CANCELLED" || run.state === "FINISHED" ? run : null;
    }, "取消未进入终态", 20_000);
    assert.equal(cancelSettled.state, "CANCELLED");
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(
      requestCount(slowSite, "GET /selftest") - cancelBaseline,
      1,
      "取消后不得继续访问后续目标行",
    );
    await page.getByRole("row").filter({ hasText: cancelRunId.slice(0, 12) }).first()
      .getByRole("link").first().click();
    await page.getByText("运行已取消").waitFor();
    await page.getByText("存在无法判定的样例测试").waitFor();
    console.log("[通过] 从列表取消运行：取消意图落库后中止会话，已观察事实保留且后续目标未被访问");

    // Force-stop the worker after dispatch: the executor lease releases the
    // slot, the lost dispatched trial reports unknown without replay, and the
    // next run succeeds.
    const workerKillBaseline = requestCount(slowSite, "GET /selftest");
    const expandedBeforeWorkerKill = requestCount(slowSite, "GET /expanded");
    const workerKilledRun = await createRunFromApi(api, {
      environmentId: "browser-slow",
      key: "verify-kill-worker",
      selection: { kind: "selected", pairs: [{ case_id: "health", row_id: "database" }] },
    });
    await waitUntil(
      () => requestCount(slowSite, "GET /expanded") > expandedBeforeWorkerKill,
      "Worker 停止前任务未开始点击",
      15_000,
    );
    await platform.stopWorker({ force: true });
    await waitForSlotAvailable(executor.url, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 3_300));
    await platform.startWorker();
    const workerKilledFinished = await waitRunTerminal(api, workerKilledRun.id, 25_000);
    assert.equal(workerKilledFinished.state, "FINISHED");
    const workerKilledTrials = await api.listTrials(workerKilledRun.id);
    assert.equal(workerKilledTrials.items.length, 1);
    assert.equal(workerKilledTrials.items[0].verdict, "UNKNOWN");
    assert.equal(workerKilledTrials.items[0].reason, "EFFECT_UNKNOWN");
    const workerKilledDetail = await api.getTrial(workerKilledTrials.items[0].id);
    assert.equal(workerKilledDetail.attempts.length, 1);
    assert.equal(workerKilledDetail.attempts[0].state, "EXPIRED");
    assert.equal(workerKilledDetail.attempts[0].error_code, "EFFECT_UNKNOWN");
    assert.ok(workerKilledDetail.attempts[0].dispatched_ms);
    assert.equal(
      requestCount(slowSite, "GET /selftest") - workerKillBaseline,
      1,
      "Worker 失联后已派发任务不得自行重放",
    );
    const afterWorkerKill = await runToCompletionViaApi(api, {
      environmentId: "browser",
      key: "verify-after-kill-worker",
    });
    assert.deepEqual(
      afterWorkerKill.trials.items.map((trial) => trial.verdict),
      ["PASS", "PASS", "PASS"],
    );
    console.log("[通过] 强制停止 Worker：会话与名额回收，已派发任务不重放，下一运行成功");

    // Force-stop the executor during a run: the trial reports unknown without
    // replay; a restarted executor has a free slot and the next run succeeds.
    const execKillBaseline = requestCount(slowSite, "GET /selftest");
    const expandedBeforeExecKill = requestCount(slowSite, "GET /expanded");
    const execKilledRun = await createRunFromApi(api, {
      environmentId: "browser-slow",
      key: "verify-kill-executor",
      selection: { kind: "selected", pairs: [{ case_id: "health", row_id: "database" }] },
    });
    await waitUntil(
      () => requestCount(slowSite, "GET /expanded") > expandedBeforeExecKill,
      "执行器停止前任务未开始点击",
      15_000,
    );
    await executor.kill();
    const execKilledFinished = await waitRunTerminal(api, execKilledRun.id, 20_000);
    assert.equal(execKilledFinished.state, "FINISHED");
    const execKilledTrials = await api.listTrials(execKilledRun.id);
    assert.equal(execKilledTrials.items.length, 1);
    assert.equal(execKilledTrials.items[0].verdict, "UNKNOWN");
    const execKilledDetail = await api.getTrial(execKilledTrials.items[0].id);
    assert.equal(execKilledDetail.attempts.length, 1);
    assert.ok(execKilledDetail.attempts[0].dispatched_ms);
    assert.equal(
      requestCount(slowSite, "GET /selftest") - execKillBaseline,
      1,
      "执行器失联后已派发任务不得自行重放",
    );
    await executor.restart();
    await waitForSlotAvailable(executor.url, 15_000);
    const afterExecutorKill = await runToCompletionViaApi(api, {
      environmentId: "browser",
      key: "verify-after-kill-executor",
    });
    assert.deepEqual(
      afterExecutorKill.trials.items.map((trial) => trial.verdict),
      ["PASS", "PASS", "PASS"],
    );
    await waitForSlotAvailable(executor.url, 15_000);
    console.log("[通过] 强制停止执行器：会话与名额回收，失联任务记未知，下一运行成功");

    assert.equal(process.env.TEST_LENS_MODEL_COMMAND || "", "");
    console.log("[通过] 未配置模型仍完成全部浏览器运行；隔离环境已清理");
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (frontend) await frontend.close().catch(() => {});
    if (platform) await platform.stop().catch(() => {});
    await abnormalSite.close().catch(() => {});
    await missingSite.close().catch(() => {});
    await slowSite.close().catch(() => {});
    if (executor) await executor.stop().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[失败] ${sanitize(error?.message || String(error))}`);
  process.exit(1);
});
