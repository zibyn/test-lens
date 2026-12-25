#!/usr/bin/env node
// Isolated end-to-end verification for publishing reviewed exploration
// steps and retesting with the model disabled. Starts from an
// authorized, redacted exploration record (isolated-site fixture or a record
// supplied with TEST_LENS_REPLAY_RECORD). Never touches deployed services.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import { serveFrontend } from "../../frontend/tests/serve.mjs";
import { launchChromium } from "../lib/browser.js";
import { redactSecrets } from "../lib/evidence.js";
import { loadHistorySamples } from "../lib/history-samples.js";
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
const USER_ID = "usr_verify";
const USERNAME = "verify";
const PASSWORD = "verify-password-1";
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
  const name = `tl-replay-exec-${process.pid}-${randomBytes(3).toString("hex")}`;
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

function loadRecord() {
  const configured = String(process.env.TEST_LENS_REPLAY_RECORD || "").trim();
  const recordPath = configured
    ? path.resolve(configured)
    : path.join(ROOT, "runner", "fixtures", "replay-exploration.json");
  if (!existsSync(recordPath)) {
    throw new Error(`缺少脱敏探索记录: ${recordPath}`);
  }
  const raw = JSON.parse(readFileSync(recordPath, "utf8"));
  const source =
    typeof raw.source === "string" && raw.source
      ? raw.source
      : configured
        ? "saved-record"
        : "isolated-site";
  const record = {
    url: raw.url,
    goal: raw.goal,
    stop_reason: raw.stop_reason,
    steps: raw.steps,
    missing_evidence: raw.missing_evidence ?? [],
  };
  if (
    typeof record.url !== "string" ||
    typeof record.goal !== "string" ||
    typeof record.stop_reason !== "string" ||
    !Array.isArray(record.steps)
  ) {
    throw new Error(`探索记录格式不完整: ${recordPath}`);
  }
  return { source, path: recordPath, record };
}

function adaptedUrl(recordUrl, siteOrigin) {
  let pathname = "/";
  try {
    pathname = new URL(recordUrl).pathname || "/";
  } catch {
    pathname = "/";
  }
  return `${siteOrigin}${pathname}`;
}

async function waitRunTerminal(api, runId, timeoutMs = 45_000) {
  return waitUntil(async () => {
    const run = await api.getRun(runId);
    return run.state === "FINISHED" || run.state === "CANCELLED" ? run : null;
  }, `运行 ${runId} 未按时进入终态`, timeoutMs);
}

async function snapshotRun(api, runId) {
  const trials = await api.listTrials(runId);
  const details = await Promise.all(trials.items.map((trial) => api.getTrial(trial.id)));
  return {
    run: await api.getRun(runId),
    trials,
    details,
    summary: await api.getSummary(runId),
    gate: await api.getGateDecision(runId),
    test_report: await api.getReport(runId, "test"),
    analysis_report: await api.getReport(runId, "analysis"),
  };
}

async function createRunViaApi(api, { suiteId, buildId, selection, key }) {
  const response = await api.request("POST", "/api/v1/runs", {
    body: {
      system_id: SYSTEM_ID,
      build_id: buildId,
      target_id: "health",
      suite: { id: suiteId, version: 1 },
      repeats: 1,
      selection,
    },
    headers: { "Idempotency-Key": key },
    expect: [202],
  });
  return response.data;
}

async function startRunFromWeb({ root, page, suiteId, buildId, expectSelection = "全量测试" }) {
  await page.goto(`${root}runs?suiteId=${suiteId}&suiteVersion=1`, {
    waitUntil: "domcontentloaded",
  });
  await page.getByLabel("被测对象", { exact: true }).selectOption(SYSTEM_ID);
  await page.getByLabel("被测版本", { exact: true }).selectOption(buildId);
  await page.getByLabel("访问入口", { exact: true }).selectOption("health");
  await page.getByRole("radio", { name: expectSelection, exact: true }).click();
  await page.getByRole("button", { name: "开始测试", exact: true }).click();
  await page.waitForURL(/\/runs\/run_[0-9a-f]+/);
  return page.url().split("/").pop();
}

async function main() {
  const loaded = loadRecord();
  const sourceLabel =
    loaded.source === "isolated-site"
      ? `固定脱敏历史样本 ${path.relative(ROOT, loaded.path)}（与真实模型探索全链路分开记录，不替代 make verify-online-exploration）`
      : `固定脱敏历史样本 ${loaded.path}（来源标记 ${loaded.source}，与真实模型探索全链路分开记录）`;
  let executor = null;
  let platform = null;
  let frontend = null;
  let browser = null;
  const site = await startTestSite({ host: "127.0.0.1", port: 0, healthMode: "normal" });
  try {
    const url = adaptedUrl(loaded.record.url, site.origin);
    executor = await startExecutor();
    const frontendPort = await freePort();
    const frontendUrl = `http://127.0.0.1:${frontendPort}`;
    const targets = [
      {
        id: "health",
        name: "回放健康检查",
        entry_url: `${site.origin}/selftest`,
        allowed_origins: [site.origin],
        dependency_origins: [],
        login_mode: "none",
        system_id: SYSTEM_ID,
        capture: { region: "body", mask_selectors: [], sensitive_page_selectors: [] },
      },
    ];
    platform = await startIsolatedPlatform({
      label: "verify_online_replay",
      worker: true,
      isolatedTestMode: false,
      env: {
        ...process.env,
        EXPLORATION_MODEL_BASE_URL: "",
        EXPLORATION_MODEL_NAME: "",
        EXPLORATION_MODEL_API_KEY: "",
        TEST_LENS_MODEL_COMMAND: "",
        TEST_LENS_WORKER_LOOP: "",
        TEST_LENS_ISOLATED_REDIS_URL: "redis://localhost:6379/10",
        BROWSER_EXECUTOR_URL: executor.url,
        BROWSER_EXECUTOR_TOKEN: token,
        BROWSER_TARGETS: JSON.stringify(targets),
        HOSTED_BROWSER_ENABLED: "true",
        SESSION_COOKIE_SECURE: "false",
        CORS_ORIGINS: frontendUrl,
        LEASE_MS: "3000",
        HEARTBEAT_MS: "1000",
      },
      prepare: async ({ databaseUrl, redisUrl }) => {
        await runPython(
          SEED_SCRIPT,
          { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
          60_000,
        );
        await loadHistorySamples({
          databaseUrl,
          redisUrl,
          exploration_id: "exp_verify_replay01",
          request_id: "req_verify_replay01",
          create_request: true,
          url,
          goal: loaded.record.goal,
          stop_reason: loaded.record.stop_reason,
          steps: loaded.record.steps,
          missing_evidence: loaded.record.missing_evidence,
          budget: { max_steps: 8, max_model_calls: 8, max_duration_ms: 30_000 },
          target_id: "health",
        });
      },
    });
    frontend = await serveFrontend(platform.baseUrl, { port: frontendPort });
    const root = `${frontendUrl}/`;
    const api = new PlatformClient(platform.baseUrl);
    await api.signIn({ username: USERNAME, password: PASSWORD });
    await api.createSystem({ id: SYSTEM_ID, name: "见微测试部署", description: "" });
    const builds = {};
    for (const label of ["v1", "v2", "v3"]) {
      const created = await api.request("POST", `/api/v1/systems/${SYSTEM_ID}/builds`, {
        body: { build: label },
        expect: [201],
      });
      builds[label] = created.data.id;
    }

    // Start from an authorized, redacted exploration record loaded into the isolated database.
    const explorationId = "exp_verify_replay01";
    const exploration = await api.getExploration(explorationId);
    assert.equal(exploration.safe_actions.length, 0, "复核前不得暴露可回放动作");
    console.log(`[来源] ${sourceLabel}`);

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

    // Confirm the exploration through the workbench, then publish replay steps
    // with independent expectations chosen by the user.
    await page.goto(`${root}explorations/${explorationId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.locator("#review-reason").fill("已核对界面操作与展开后的三项状态");
    await page.getByRole("button", { name: "确认并生成草稿", exact: true }).click();
    await page.getByLabel("测试集名称", { exact: true }).waitFor();
    await page.getByText(/open：打开站内路径/).first().waitFor();
    await page.getByLabel("测试集名称", { exact: true }).fill("回放健康检查");
    for (let index = 1; index <= 3; index += 1) {
      await page.getByRole("button", { name: `编辑检查项 ${index}`, exact: true }).click();
      await page.getByLabel(`用例 1 检查项 ${index} 预期值`).fill("正常");
    }
    await page.getByRole("button", { name: "为用例 1 添加样例", exact: true }).click();
    await page.getByText("sample-1", { exact: true }).first().waitFor();
    await page.getByRole("button", { name: "发布测试集版本", exact: true }).click();
    await page.getByText("测试集版本已发布", { exact: true }).waitFor();

    const reviewed = await api.getExploration(explorationId);
    const confirmedReview = reviewed.reviews.at(-1);
    assert.equal(confirmedReview?.decision, "CONFIRMED");
    assert.ok(reviewed.safe_actions.some((action) => action.action === "click"));
    const suitesAfterPublish = await api.request("GET", "/api/v1/suites");
    const publishedSuite = suitesAfterPublish.data.items.find(
      (item) => item.name === "回放健康检查",
    );
    assert.ok(publishedSuite, "发布后应生成回放健康检查测试集");
    assert.match(publishedSuite.id, /^suite_[0-9a-f]{16}$/);
    const suiteId = publishedSuite.id;
    const version = await api.getSuiteVersion(suiteId, 1);
    assert.equal(version.status, 200, version.text);
    assert.deepEqual(version.data.source, {
      exploration_id: explorationId,
      review_id: confirmedReview.id,
    });
    const publishedSpec = version.data.spec;
    assert.equal(publishedSpec.execution_binding, "steps");
    assert.equal(publishedSpec.cases[0].steps.length, 9);
    assert.equal(publishedSpec.cases[0].checks.length, 3);
    assert.equal(publishedSpec.cases[0].rows.length, 2);
    for (const check of publishedSpec.cases[0].checks) {
      assert.equal(check.expected, "正常", "发布期望必须来自用户确认");
    }
    const publishedUses = new Set(publishedSpec.cases[0].steps.map((step) => step.uses));
    for (const uses of [
      "browser.open@1",
      "browser.select@1",
      "browser.check@1",
      "browser.hover@1",
      "browser.click@1",
      "browser.wait@1",
      "browser.read@1",
    ]) {
      assert.ok(publishedUses.has(uses), `发布步骤缺少 ${uses}`);
    }
    assert.ok(
      publishedSpec.cases[0].steps.every((step) =>
        [
          "browser.open@1",
          "browser.click@1",
          "browser.read@1",
          "browser.select@1",
          "browser.check@1",
          "browser.hover@1",
          "browser.wait@1",
        ].includes(step.uses),
      ),
    );
    assert.ok(!JSON.stringify(publishedSpec).includes("observedText"));
    console.log("[通过] 复核后经中文表单确认界面操作路径与独立期望，发布为不可变步骤版本并保留来源编号");

    // Model endpoint is intentionally unset in the isolated platform: the
    // published replay must run without any model configuration.
    const caseId = publishedSpec.cases[0].id;
    const baselineRunId = await startRunFromWeb({
      root,
      page,
      suiteId,
      buildId: builds.v1,
    });
    const baselineState = await waitRunTerminal(api, baselineRunId);
    assert.equal(baselineState.state, "FINISHED");
    const baselineTrials = await api.listTrials(baselineRunId);
    assert.deepEqual(
      baselineTrials.items.map((trial) => trial.verdict),
      ["PASS", "PASS"],
    );
    const baselineSnapshot = await snapshotRun(api, baselineRunId);
    const baselineDetail = baselineSnapshot.details.find((detail) => detail.trial.row_id === "row-1");
    const traceArtifact = baselineDetail.artifacts.find((item) => item.step_id === "trace");
    assert.ok(traceArtifact, "基线运行缺少 trace 操作记录");
    const traceRes = await api.request("GET", `/api/v1/artifacts/${traceArtifact.id}`, {
      expect: [200],
    });
    const trace = traceRes.data;
    const actionNames = trace.operations
      .filter((item) => item.kind === "action" && item.ok === true)
      .map((item) => item.action);
    for (const action of ["select", "check", "hover", "wait"]) {
      assert.ok(actionNames.includes(action), `操作记录缺少 ${action} 动作`);
    }
    await page.goto(`${root}runs/${baselineRunId}`, { waitUntil: "domcontentloaded" });
    await page.getByText("单次结论", { exact: true }).first().waitFor();
    console.log("[通过] 关闭模型后从工作台执行已发布回放，两行基线均通过");

    // Change the visible text at the same site, keeping the manifest conditions
    // unchanged, and run the candidate build from the workbench.
    const switched = await fetch(`${site.origin}/__health-mode?mode=abnormal`);
    assert.equal(switched.status, 200);
    const candidateRunId = await startRunFromWeb({
      root,
      page,
      suiteId,
      buildId: builds.v2,
    });
    const candidateState = await waitRunTerminal(api, candidateRunId);
    assert.equal(candidateState.state, "FINISHED");
    const candidateTrials = await api.listTrials(candidateRunId);
    assert.deepEqual(
      candidateTrials.items.map((trial) => trial.verdict),
      ["FAIL", "FAIL"],
    );
    const candidateSnapshot = await snapshotRun(api, candidateRunId);
    assert.equal(candidateSnapshot.gate.decision, "BLOCKED");
    const failedTrial = candidateSnapshot.details.find(
      (detail) => detail.trial.row_id === "row-1",
    );
    const failedCheck = failedTrial.result.checks.find((check) => check.status === "FAIL");
    assert.ok(failedCheck, "候选运行缺少明确失败字段");
    assert.equal(failedCheck.actual, "异常");
    assert.equal(failedCheck.expected, "正常");

    const compared = await api.request(
      "POST",
      `/api/v1/runs/${candidateRunId}/comparisons`,
      { body: { basis_run_id: baselineRunId }, expect: [200] },
    );
    assert.equal(compared.data.comparison.changes.length, 2);
    assert.ok(
      compared.data.comparison.changes.every(
        (change) => change.before === "STABLE" && change.after === "UNSTABLE",
      ),
    );
    const evidence = compared.data.comparison.rule_evidence.find(
      (item) =>
        item.side === "candidate" &&
        item.check_id === failedCheck.id &&
        item.row_id === "row-1",
    );
    assert.ok(evidence, "对比未定位到具体失败字段");
    assert.equal(evidence.actual, "异常");
    assert.equal(evidence.expected, "正常");
    assert.ok(evidence.artifact_ids.length > 0, "对比缺少证据附件定位");
    assert.ok(evidence.sources.includes("browser"));
    assert.equal(compared.data.comparison_decision.decision, "BLOCKED");
    console.log("[通过] 同一清单比较基线与显示文字改变的候选，定位到失败字段、实际/期望值与证据");

    const findingRes = await api.request("POST", "/api/v1/findings", {
      body: {
        run_id: candidateRunId,
        trial_id: failedTrial.trial.id,
        check_id: failedCheck.id,
        title: "Redis 状态显示异常",
        review_note: "修复后先复测目标行再跑全量",
      },
      expect: [201],
    });
    const findingId = findingRes.data.id;
    assert.equal(findingRes.data.origin.check.actual, "异常");

    // Fix the display text and retest the selected row, then the full suite.
    const restored = await fetch(`${site.origin}/__health-mode?mode=normal`);
    assert.equal(restored.status, 200);
    const selectedRun = await createRunViaApi(api, {
      suiteId,
      buildId: builds.v3,
      selection: { kind: "selected", pairs: [{ case_id: caseId, row_id: "row-1" }] },
      key: "verify-replay-retest-selected-01",
    });
    const selectedState = await waitRunTerminal(api, selectedRun.id);
    assert.equal(selectedState.state, "FINISHED");
    const selectedTrials = await api.listTrials(selectedRun.id);
    assert.deepEqual(
      selectedTrials.items.map((trial) => trial.verdict),
      ["PASS"],
    );
    const selectedSnapshot = await snapshotRun(api, selectedRun.id);
    const partialRes = await api.request("POST", `/api/v1/findings/${findingId}/retests`, {
      body: { run_id: selectedRun.id },
      expect: [201],
    });
    assert.equal(partialRes.data.scope, "selected");
    assert.equal(partialRes.data.state, "PARTIAL_NOT_REPRODUCED");
    const partialFinding = (
      await api.request("GET", `/api/v1/findings/${findingId}`, { expect: [200] })
    ).data;
    assert.equal(partialFinding.state, "PARTIAL_NOT_REPRODUCED");
    assert.ok(partialFinding.next_actions.some((action) => action.includes("全量")));
    assert.equal(partialFinding.full_gate, null);
    assert.deepEqual(await snapshotRun(api, baselineRunId), baselineSnapshot);
    assert.deepEqual(await snapshotRun(api, candidateRunId), candidateSnapshot);
    assert.deepEqual(await snapshotRun(api, selectedRun.id), selectedSnapshot);

    const fullRunId = await startRunFromWeb({
      root,
      page,
      suiteId,
      buildId: builds.v3,
    });
    const fullState = await waitRunTerminal(api, fullRunId);
    assert.equal(fullState.state, "FINISHED");
    const fullTrials = await api.listTrials(fullRunId);
    assert.deepEqual(
      fullTrials.items.map((trial) => trial.verdict),
      ["PASS", "PASS"],
    );
    assert.ok(![baselineRunId, candidateRunId, selectedRun.id].includes(fullRunId));
    const fullSnapshot = await snapshotRun(api, fullRunId);
    const fullRes = await api.request("POST", `/api/v1/findings/${findingId}/retests`, {
      body: { run_id: fullRunId },
      expect: [201],
    });
    assert.equal(fullRes.data.scope, "all");
    assert.equal(fullRes.data.state, "FULL_VERIFIED");
    const finalFinding = (
      await api.request("GET", `/api/v1/findings/${findingId}`, { expect: [200] })
    ).data;
    assert.equal(finalFinding.state, "FULL_VERIFIED");
    assert.equal(finalFinding.full_gate.run_id, fullRunId);
    assert.equal(finalFinding.full_gate.decision, "CLEAR");
    assert.equal(finalFinding.full_gate.passed, 2);
    assert.deepEqual(
      finalFinding.retests.map((item) => item.state),
      ["PARTIAL_NOT_REPRODUCED", "FULL_VERIFIED"],
    );
    assert.deepEqual(await snapshotRun(api, baselineRunId), baselineSnapshot);
    assert.deepEqual(await snapshotRun(api, candidateRunId), candidateSnapshot);
    assert.deepEqual(await snapshotRun(api, selectedRun.id), selectedSnapshot);
    assert.deepEqual(await snapshotRun(api, fullRunId), fullSnapshot);
    console.log("[通过] 由失败建立问题：修复后局部复测通过仍提示全量，全量复测后核验通过");
    console.log("[通过] 每次复测产生新运行，原基线/候选/复测报告、汇总与门禁保持不变");
    console.log("[记录] 本入口验证固定历史样本回放；真实模型探索、复核发布与关闭模型回放全链路由 make verify-online-exploration 单独记录");
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (frontend) await frontend.close().catch(() => {});
    if (platform) await platform.stop().catch(() => {});
    await site.close().catch(() => {});
    if (executor) await executor.stop().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[失败] ${sanitize(error?.message || String(error))}`);
  process.exit(1);
});
