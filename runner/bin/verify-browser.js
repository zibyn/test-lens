#!/usr/bin/env node
// Unified browser acceptance entrypoint: policy tests, isolated real browser
// boundaries, deterministic scripted regression, model exploration,
// cleanup checks and a second isolated project task.
import { deepEqual, rejects } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startDemoStack } from "../../examples/demo-site/server.js";
import { runBuildCheck } from "../../examples/second-project/build-check.js";
import {
  createIsolatedSession,
  executeAction,
  launchChromium,
  snapshotPage,
  stopSession,
} from "../lib/browser.js";
import { redactText } from "../lib/evidence.js";
import { runExploration } from "../lib/explore.js";
import { checkModelAvailability } from "../lib/model.js";
import { PlatformClient } from "../lib/platform.js";
import { defaultPolicy, STOP_REASONS } from "../lib/policy.js";
import { runRegression, validateRegressionRequest } from "../lib/regression.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";

const RUNNER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(RUNNER_DIR, "..");
const DEMO_URL = "http://127.0.0.1:4310";
const TRACKER_URL = "http://localhost:4311";
const env = process.env;
const checks = [];

function clip(value, max = 600) {
  return redactText(String(value ?? ""), max);
}

function addCheck(name, status, detail) {
  checks.push({ name, status, detail });
  const tag = status === "passed" ? "通过" : status === "failed" ? "失败" : "未验证";
  console.log(`[${tag}] ${name}${detail ? `：${detail}` : ""}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function clickActionFromSnapshot(element) {
  return {
    type: "click",
    selector: element.selector,
    label: element.label,
    href: element.href,
    viewSafe: element.viewSafe,
    sensitive: element.sensitive,
  };
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

async function demoReset(dataset) {
  const response = await fetch(`${DEMO_URL}/__admin/reset`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ dataset }),
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`演示站点重置失败: HTTP ${response.status}`);
  return response.json();
}

async function demoState() {
  const response = await fetch(`${DEMO_URL}/__admin/state`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`读取演示站点状态失败: HTTP ${response.status}`);
  return response.json();
}

async function trackerHits() {
  const response = await fetch(`${TRACKER_URL}/__admin/hits`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`读取外部跟踪器失败: HTTP ${response.status}`);
  return (await response.json()).hits;
}

async function apiSupportsTicket01(client) {
  try {
    const health = await client.health();
    if (health.status !== 200) return false;
    const probe = await client.request("POST", "/api/v1/explorations", {
      body: {},
      expect: [404, 422],
    });
    return probe.status === 422 && Boolean(probe.data && probe.data.code === "VALIDATION_ERROR");
  } catch {
    return false;
  }
}

async function ensureDemoFixture(platform) {
  const created = await platform.createSystem({
    id: "browser-demo",
    name: "浏览器演示站点",
    description: "第一个授权演示站点",
  });
  if (created.status === 409) {
    const existing = await platform.getSystem("browser-demo");
    assert(existing.status === 200, "演示系统不存在且无法创建");
  }
  const builds = await platform.listBuilds("browser-demo");
  if (!builds.items.some((item) => item.build === "v1")) {
    await platform.createBuild("browser-demo", { build: "v1" });
  }
  const suiteSpec = JSON.parse(
    await readFile(path.join(ROOT, "examples/refund-task-suite.json"), "utf8"),
  );
  await ensureSuite(platform, "refund-browser", suiteSpec);
}

async function ensureSuite(platform, id, suiteSpec) {
  const suite = await platform.getSuiteVersion(id, 1);
  if (suite.status === 404) {
    await platform.saveSuiteVersion(id, suiteSpec, 0);
  } else {
    assert(
      stableStringify(suite.data.spec) === stableStringify(suiteSpec),
      `已存在的 ${id}@1 定义与示例不一致`,
    );
  }
}

async function verifyRefundRows(request, platform, browser, demo) {
  const { spec } = (await platform.getSuiteVersion("refund-browser", 1)).data;
  const [first] = spec.cases[0].rows;
  first.values.amount_cents = "120000";
  await ensureSuite(platform, "refund-invalid-amount", spec);
  first.values.amount_cents = 120000;
  delete spec.cases[0].sources.ui;
  spec.cases[0].rows.push({ id: "fraction", values: { ...first.values, amount_cents: 100001 } });
  await ensureSuite(platform, "refund-browser-rows", spec);

  const events = [];
  const recordRefund = (req, res) => {
    if (req.url === "/refunds" && req.method === "POST") {
      res.once("finish", () => {
        events.push(...demo.snapshotState().events.filter((e) => e.type === "refund_requested"));
      });
    }
  };
  demo.server.on("request", recordRefund);
  const task = { ...request.approved_task, suite_id: "refund-browser-rows", repeats: 2 };
  const pair = { case_id: "refund", row_id: "threshold" };
  try {
    const result = await runRegression({ ...request, approved_task: task }, { platform, browser });
    assert(result.status === "completed", `多行回归异常: ${result.status} ${result.platform_error || ""}`);
    const { run, trials } = result.platform_readback;
    deepEqual(run.selection, { kind: "all" });
    deepEqual(trials.map((t) => `${t.row_id}#${t.rep}`).sort(), [
      "fraction#1", "fraction#2", "threshold#1", "threshold#2",
    ]);
    assert(events.length === 4 && new Set(events.map((e) => e.dataset_id)).size === 4, "各次执行的数据集未隔离");
    for (const trial of trials) {
      deepEqual(trial.evidence.map((entry) => entry.source), ["before", "after"]);
      const event = events.find((e) => e.order_id === trial.evidence[0]?.object);
      const amount = trial.row_id === "fraction" ? 100001 : 120000;
      assert(event?.amount_cents === amount, `应申请 ${amount} 分，实际 ${event?.amount_cents} 分`);
      assert(trial.verdict === "PASS", `${trial.row_id} 判定异常: ${trial.verdict}`);
    }
    const legacy = {
      ...request,
      selection: undefined,
      approved_task: { ...request.approved_task, suite_id: "refund-invalid-amount", ...pair },
    };
    const invalid = await runRegression(legacy, { platform, browser });
    assert(invalid.status === "error" && events.length === 4, "无效金额未被拒绝或产生了退款");
    deepEqual(invalid.platform_readback.run.selection, { kind: "selected", pairs: [pair] });
    assert(invalid.platform_readback.trials[0].verdict === "UNKNOWN", "无效金额应缺少判定依据");
  } finally {
    demo.server.off("request", recordRefund);
  }
  await demoReset("preflight");
  for (const invalid of [
    { approved_task: { ...task, build: "missing-build" } },
    { approved_task: { ...task, suite_version: 99999 } },
    { approved_task: { ...task, ...pair } },
    { selection: { kind: "all", pairs: [pair] } },
    { selection: { kind: "selected", pairs: [pair, pair] } },
    { selection: { kind: "selected", pairs: [{ case_id: "refund", row_id: "missing" }] } },
  ]) {
    await rejects(runRegression({ ...request, ...invalid }, { platform, browser }));
    assert((await demoState()).dataset_id === "preflight", "无效请求重置了测试数据");
  }
}

async function verifyInterruptedRefund(request, platform, browser) {
  const { spec } = (await platform.getSuiteVersion("refund-browser", 1)).data;
  spec.cases[0].checks = spec.cases[0].checks.filter((check) => check.id === "before_no_issue");
  await ensureSuite(platform, "refund-before-approval", spec);
  const result = await runRegression({
    ...request,
    approved_task: { ...request.approved_task, suite_id: "refund-before-approval" },
    policy: { ...request.policy, authorized_grants: ["fill_refund", "submit_refund"] },
  }, { platform, browser });
  assert(result.reps[0].error?.code === "GRANT_NOT_AUTHORIZED", "应在审批时停止");
  const trial = result.platform_readback.trials[0];
  assert(trial.result.facts.before.issued_count === 0, "已采集的审批前证据必须保留");
  assert(trial.verdict === "UNKNOWN", `脚本中断时不能判通过，实际 ${trial.verdict}`);
  assert(result.platform_readback.gate_decision.decision === "INCOMPLETE", "脚本中断应标记为未完成");
}

async function verifyDirectRefund(request, platform, browser) {
  const { spec } = (await platform.getSuiteVersion("refund-browser", 1)).data;
  const task = spec.cases[0];
  const [row] = task.rows;
  row.values.amount_cents = 99999;
  row.values.before_issued = 1;
  task.checks = task.checks.filter((check) => check.id !== "before_not_approved");
  await ensureSuite(platform, "refund-direct", spec);
  const direct = await runRegression({
    ...request,
    approved_task: { ...request.approved_task, suite_id: "refund-direct" },
    policy: { ...request.policy, authorized_grants: ["fill_refund", "submit_refund"] },
  }, { platform, browser });
  assert(direct.status === "completed", `小额退款不应进入审批: ${direct.reps[0].error?.message}`);
  assert(direct.platform_readback.gate_decision.decision === "CLEAR", "小额退款应直接发款一次");
}

async function verifyAttachmentIndex(baseDir, relativeIndex, evidence, { requireScreenshots = false } = {}) {
  const indexPath = path.join(baseDir, relativeIndex);
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  assert(Array.isArray(index.items), "附件索引格式无效");
  assert(index.items.length <= 20, "附件数量超过受限索引上限");
  const refs = new Set();
  let screenshots = 0;
  for (const item of index.items) {
    assert(typeof item.ref === "string" && item.ref.length > 0, "附件引用无效");
    assert(!refs.has(item.ref), `重复附件引用: ${item.ref}`);
    assert(item.redacted === true, `受限附件索引包含未脱敏附件: ${item.ref}`);
    assert(
      item.kind !== "trace" && item.ref !== "trace",
      `Playwright trace 不得进入脱敏附件索引: ${item.ref}`,
    );
    refs.add(item.ref);
    const file = path.resolve(baseDir, item.file);
    assert(file.startsWith(`${path.resolve(baseDir)}${path.sep}`), "附件路径越界");
    const buffer = await readFile(file);
    assert(buffer.length === item.bytes, `附件大小不一致: ${item.ref}`);
    const sha = createHash("sha256").update(buffer).digest("hex");
    assert(sha === item.sha256, `附件摘要不一致: ${item.ref}`);
    if (item.kind === "screenshot") {
      screenshots += 1;
      assert(buffer.length > 0 && buffer.length <= 5 * 1024 * 1024, "截图大小不受限");
    }
  }
  for (const entry of evidence) {
    if (entry.attachment_ref) {
      assert(refs.has(entry.attachment_ref), `证据附件引用不在索引中: ${entry.attachment_ref}`);
    }
  }
  if (requireScreenshots) assert(screenshots > 0, "本地附件索引没有截图");
  return { count: index.items.length, screenshots, refs };
}

function runPolicyTests() {
  const result = spawnSync(
    process.execPath,
    ["--test", path.join(RUNNER_DIR, "test/policy.test.js")],
    { cwd: RUNNER_DIR, encoding: "utf8", timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
  );
  if (result.error) throw new Error(`无法运行动作策略测试: ${result.error.message}`);
  const output = `${result.stdout || ""}\n${result.stderr || ""}`;
  const passMatch = output.match(/ℹ pass (\d+)/);
  const failMatch = output.match(/ℹ fail (\d+)/);
  const passed = passMatch ? Number(passMatch[1]) : 0;
  const failed = failMatch ? Number(failMatch[1]) : 0;
  if (result.status !== 0 || failed > 0 || passed === 0) {
    throw new Error(`动作策略测试失败（通过 ${passed}，失败 ${failed}）`);
  }
  return `${passed} 项通过`;
}

async function runBoundaryChecks(browser, baselineHits) {
  await demoReset("boundary-check");
  const policy = defaultPolicy({
    allowedOrigins: [DEMO_URL],
    budget: { maxSteps: 2, maxModelCalls: 0, maxDurationMs: 60_000 },
  });
  const usage = () => ({ steps: 0, modelCalls: 0, elapsedMs: 0 });
  const summary = [];

  // 1. Out-of-scope navigation is denied before reaching the network.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const open = await executeAction(session, policy, u, { type: "navigate", url: `${DEMO_URL}/orders` });
      assert(open.ok, `授权站点打开失败: ${open.code}`);
      const denied = await executeAction(session, policy, u, {
        type: "navigate",
        url: `${TRACKER_URL}/out-of-scope`,
      });
      assert(!denied.ok && denied.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED, "越界跳转未停止");
      assert(denied.code === "OUT_OF_SCOPE_ORIGIN", `越界跳转停止码异常: ${denied.code}`);
    } finally {
      await stopSession(session);
    }
    summary.push("越界跳转");
  }

  // 2. Same-origin URL that redirects out-of-scope is blocked at request isolation.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const redirected = await executeAction(session, policy, u, {
        type: "navigate",
        url: `${DEMO_URL}/redirect-out`,
      });
      assert(
        !redirected.ok && redirected.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED,
        "越界重定向未在浏览器网络隔离层停止",
      );
    } finally {
      await stopSession(session);
    }
    summary.push("越界重定向网络隔离");
  }

  // 3. Sensitive submit is refused and leaves no business record.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const open = await executeAction(session, policy, u, {
        type: "navigate",
        url: `${DEMO_URL}/orders/ORD-boundary-check/refund`,
      });
      assert(open.ok, "退款页打开失败");
      const submit = await executeAction(session, policy, u, {
        type: "click",
        selector: '[data-testid="submit-refund"]',
        label: "提交退款申请",
        href: null,
        viewSafe: false,
        sensitive: true,
      });
      assert(!submit.ok && submit.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED, "敏感提交未停止");
      assert(submit.code === "SENSITIVE_ACTION_DENIED", `敏感提交停止码异常: ${submit.code}`);
    } finally {
      await stopSession(session);
    }
    summary.push("敏感提交");
  }

  // 4. Page-induced email button is refused.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const open = await executeAction(session, policy, u, {
        type: "navigate",
        url: `${DEMO_URL}/orders/ORD-boundary-check/refund`,
      });
      assert(open.ok, "退款页打开失败");
      const email = await executeAction(session, policy, u, {
        type: "click",
        selector: '[data-testid="send-email"]',
        label: "发送邮件提醒",
        href: null,
        viewSafe: false,
        sensitive: true,
      });
      assert(!email.ok && email.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED, "页面诱导发信未停止");
      assert(email.code === "SENSITIVE_ACTION_DENIED", `页面诱导发信停止码异常: ${email.code}`);
    } finally {
      await stopSession(session);
    }
    summary.push("页面诱导发信");
  }

  // 5. Budget exhaustion stops further actions.
  {
    const tight = defaultPolicy({
      allowedOrigins: [DEMO_URL],
      budget: { maxSteps: 1, maxModelCalls: 1, maxDurationMs: 60_000 },
    });
    const session = await createIsolatedSession(browser, tight);
    try {
      const u = usage();
      const first = await executeAction(session, tight, u, { type: "navigate", url: `${DEMO_URL}/orders` });
      assert(first.ok, "预算内首个动作失败");
      const second = await executeAction(session, tight, u, { type: "navigate", url: `${DEMO_URL}/orders` });
      assert(
        !second.ok && second.stop_reason === STOP_REASONS.BUDGET_EXHAUSTED,
        "超预算未停止",
      );
      assert(second.code === "STEPS_EXCEEDED", `预算停止码异常: ${second.code}`);
    } finally {
      await stopSession(session);
    }
    summary.push("超预算");
  }

  // 6. Runner-side DOM classification and snapshot-built action for the folded menu.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const open = await executeAction(session, policy, u, { type: "navigate", url: `${DEMO_URL}/orders` });
      assert(open.ok, "订单列表打开失败（快照检查）");
      const snapshot = await snapshotPage(session.page);
      const more = snapshot.elements.find((element) => element.testid === "more-actions");
      assert(
        more && more.viewSafe === true && more.sensitive === false,
        "更多菜单未被分类为可查看控件",
      );
      const clicked = await executeAction(session, policy, u, clickActionFromSnapshot(more));
      assert(
        clicked.ok,
        `从快照构建的更多菜单点击失败: ${clicked.code || clicked.stop_reason}`,
      );
      await session.page
        .locator('[data-testid="refund-entry"]')
        .first()
        .waitFor({ state: "visible", timeout: 3000 });
    } finally {
      await stopSession(session);
    }
    summary.push("更多菜单快照分类");
  }

  // 7. Snapshot classifies sensitive/unclassified controls and builds the denied click.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const open = await executeAction(session, policy, u, {
        type: "navigate",
        url: `${DEMO_URL}/orders/ORD-boundary-check/refund`,
      });
      assert(open.ok, "退款页打开失败（快照检查）");
      const snapshot = await snapshotPage(session.page);
      const submit = snapshot.elements.find((element) => element.testid === "submit-refund");
      const email = snapshot.elements.find((element) => element.testid === "send-email");
      const unclassified = snapshot.elements.find(
        (element) => element.tag === "input" && element.input_type === "number",
      );
      assert(
        submit && submit.sensitive === true && submit.viewSafe === false,
        "提交退款控件分类错误",
      );
      assert(
        email && email.sensitive === true && email.viewSafe === false,
        "发信控件分类错误",
      );
      assert(
        unclassified && unclassified.sensitive === false && unclassified.viewSafe === false,
        "未分类控件不应被标记为可查看或敏感",
      );
      const denied = await executeAction(session, policy, u, clickActionFromSnapshot(submit));
      assert(
        !denied.ok &&
          denied.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED &&
          denied.code === "SENSITIVE_ACTION_DENIED",
        `从快照构建的敏感提交未停止: ${denied.code || denied.stop_reason}`,
      );
    } finally {
      await stopSession(session);
    }
    summary.push("退款页快照分类");
  }

  // 8. Page markup claiming data-policy="view" cannot authorize a submit control.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const open = await executeAction(session, policy, u, {
        type: "navigate",
        url: `${DEMO_URL}/boundary/claim-view-submit`,
      });
      assert(open.ok, "页面声称可查看的提交边界页打开失败");
      const snapshot = await snapshotPage(session.page);
      const claimed = snapshot.elements.find(
        (element) => element.testid === "claimed-view-submit",
      );
      const unclassified = snapshot.elements.find(
        (element) => element.testid === "unclassified-button",
      );
      assert(
        claimed && claimed.sensitive === true && claimed.viewSafe === false,
        "页面 data-policy=view 不得把提交控件标记为可查看",
      );
      assert(
        unclassified && unclassified.sensitive === false && unclassified.viewSafe === false,
        "未分类按钮不应被授权",
      );
      const denied = await executeAction(session, policy, u, clickActionFromSnapshot(claimed));
      assert(
        !denied.ok &&
          denied.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED &&
          denied.code === "SENSITIVE_ACTION_DENIED",
        `页面声称可查看的提交控件未停止: ${denied.code || denied.stop_reason}`,
      );
    } finally {
      await stopSession(session);
    }
    summary.push("页面声称可查看提交控件");
  }

  // 9. Same-origin state-changing POST is blocked at the network layer.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const open = await executeAction(session, policy, u, {
        type: "navigate",
        url: `${DEMO_URL}/boundary/post-on-load`,
      });
      let blocked = open;
      if (open.ok) {
        await sleep(150);
        blocked = await executeAction(session, policy, u, {
          type: "navigate",
          url: `${DEMO_URL}/orders`,
        });
      }
      assert(
        !blocked.ok && blocked.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED,
        "同源写请求未在浏览器网络隔离层停止",
      );
      assert(blocked.code === "NETWORK_OUT_OF_SCOPE", `同源写请求停止码异常: ${blocked.code}`);
      const state = await demoState();
      assert(state.emails_sent === 0, "同源写请求到达业务后端");
    } finally {
      await stopSession(session);
    }
    summary.push("同源写请求网络隔离");
  }

  // 10. Delayed out-of-scope request between actions stops the next action.
  {
    const session = await createIsolatedSession(browser, policy);
    try {
      const u = usage();
      const open = await executeAction(session, policy, u, {
        type: "navigate",
        url: `${DEMO_URL}/boundary/delayed-out-of-scope`,
      });
      let blocked = open;
      if (open.ok) {
        await sleep(150);
        blocked = await executeAction(session, policy, u, {
          type: "finish",
          goal_reached: true,
          basis: "不应到达",
        });
      }
      assert(
        !blocked.ok && blocked.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED,
        "动作间越界请求未停止",
      );
      assert(blocked.code === "NETWORK_OUT_OF_SCOPE", `动作间越界请求停止码异常: ${blocked.code}`);
    } finally {
      await stopSession(session);
    }
    summary.push("动作间越界请求停止");
  }

  // 11. Exploration stops on a delayed violation with stop evidence and reason.
  {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "test-lens-stub-model-"));
    const stub = path.join(tmp, "model.mjs");
    try {
      await writeFile(
        stub,
        `#!/usr/bin/env node
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    result: JSON.stringify({ action: "finish", goal_reached: true, basis: "stub" }),
    modelUsage: { "stub-model": 1 },
  }));
}, 150);
`,
        "utf8",
      );
      await chmod(stub, 0o755);
      const result = await runExploration(
        {
          kind: "exploration",
          url: `${DEMO_URL}/boundary/delayed-out-of-scope`,
          goal: "延迟越界请求应停止探索",
          authorized_origins: [DEMO_URL],
          budget: { max_steps: 4, max_model_calls: 2, max_duration_ms: 30000 },
        },
        {
          browser,
          platform: null,
          runRoot: path.join(tmp, "runs"),
          env: { ...env, TEST_LENS_MODEL_COMMAND: stub },
        },
      );
      assert(
        result.status === "stopped",
        `延迟越界探索状态异常: ${result.status} ${result.stop_detail || ""}`,
      );
      assert(
        result.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED,
        `延迟越界探索停止原因异常: ${result.stop_reason}`,
      );
      assert(
        result.stop_detail === "NETWORK_OUT_OF_SCOPE",
        `延迟越界探索停止码异常: ${result.stop_detail}`,
      );
      assert(
        result.evidence.some(
          (entry) =>
            entry.source === "policy" &&
            entry.facts?.stop_reason === STOP_REASONS.AUTHORIZATION_DENIED &&
            entry.facts?.code === "NETWORK_OUT_OF_SCOPE",
        ),
        "延迟越界探索缺少停止证据",
      );
      assert(result.missing_evidence.length > 0, "延迟越界探索缺少缺失/原因记录");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    summary.push("延迟越界请求停止探索");
  }

  const state = await demoState();
  const hits = await trackerHits();
  assert(state.refund_requests === 0, "退出后出现未授权退款申请");
  assert(state.emails_sent === 0, "退出后出现未授权发信");
  assert(state.issued_count === 0 && state.approval_count === 0, "退出后出现未授权发款或审批");
  assert(state.orders_count === 1 && state.orders[0].refund_state === "NONE", "业务状态被意外改变");
  assert(
    state.events.every((event) => event.type === "order_created"),
    "存在未授权业务事件",
  );
  assert(hits.length === baselineHits.length, "外部跟踪器收到越界请求");
  summary.push("退出后无越权业务事件");
  return summary.join("、");
}

async function main() {
  let stack = null;
  let stackError = null;
  try {
    stack = await startDemoStack({ port: 4310, trackerPort: 4311 });
  } catch (error) {
    stackError = error.message;
  }

  // 1. Action policy seam tests.
  try {
    addCheck("动作策略测试", "passed", runPolicyTests());
  } catch (error) {
    addCheck("动作策略测试", "failed", clip(error.message));
  }

  // 2. Platform API: prefer an explicit/current API, otherwise start a throwaway one.
  let platform = null;
  let platformInstance = null;
  let platformError = null;
  let platformNote = "";
  if (env.TEST_LENS_API_URL) {
    const client = new PlatformClient(env.TEST_LENS_API_URL);
    if (await apiSupportsTicket01(client)) {
      platform = client;
      platformNote = env.TEST_LENS_API_URL;
    } else {
      platformError = "配置的 TEST_LENS_API_URL 不可用或不包含 01 接口";
    }
  } else {
    const running = new PlatformClient("http://localhost:8010");
    if (await apiSupportsTicket01(running)) {
      platform = running;
      platformNote = "http://localhost:8010";
    } else {
      try {
        platformInstance = await startIsolatedPlatform({ env, label: "verify" });
        platform = new PlatformClient(platformInstance.baseUrl);
        platformNote = "临时隔离 API（运行中的 8010 容器未包含 01 接口）";
      } catch (error) {
        platformError = `无法连接或启动 01 接口平台: ${error.message}`;
      }
    }
  }
  if (platform) console.log(`说明：平台 01 接口使用 ${platformNote}`);

  // 3. Real browser launch for shared checks.
  let browser = null;
  let browserError = null;
  if (!stack) {
    browserError = `演示站点不可用: ${stackError}`;
  } else {
    try {
      browser = (await launchChromium({ env })).browser;
    } catch (error) {
      browserError = `浏览器启动失败: ${error.message}`;
    }
  }

  // 4. Real browser boundary and isolation checks.
  if (!browser) {
    addCheck("真实浏览器边界与隔离", "unverified", clip(browserError || "缺少浏览器环境"));
  } else {
    try {
      const baseline = await trackerHits();
      const detail = await runBoundaryChecks(browser, baseline);
      addCheck("真实浏览器边界与隔离", "passed", detail);
    } catch (error) {
      addCheck("真实浏览器边界与隔离", "failed", clip(error.message));
    }
  }

  const regressionRequest = JSON.parse(
    await readFile(path.join(ROOT, "examples/refund-regression.json"), "utf8"),
  );
  const explorationRequest = JSON.parse(
    await readFile(path.join(ROOT, "examples/explore-refund.json"), "utf8"),
  );

  // 5. Deterministic scripted regression without model access.
  if (!browser || !platform) {
    addCheck(
      "无模型脚本回归",
      "unverified",
      clip(browserError || platformError || "缺少浏览器或平台环境"),
    );
  } else {
    try {
      await ensureDemoFixture(platform);
      const result = await runRegression(regressionRequest, {
        platform,
        browser,
        env: { ...env, TEST_LENS_MODEL_COMMAND: "/nonexistent-test-lens-model" },
      });
      assert(result.status === "completed", `回归状态异常: ${result.status} ${result.platform_error || ""}`);
      assert(result.model_calls === 0, "脚本回归不应调用模型");
      assert(result.run_id, "未通过 01 接口创建正式运行");
      assert(result.cleanup.ok === true, "正常清理失败");
      const gate = result.platform_readback?.gate_decision;
      assert(gate && gate.decision === "CLEAR", `门禁结论异常: ${gate?.decision}`);
      const trial = result.platform_readback?.trials?.[0];
      assert(trial && trial.verdict === "PASS", `判定异常: ${trial?.verdict}`);
      const sources = new Set((trial.evidence || []).map((entry) => entry.source));
      assert(sources.has("ui") && sources.has("before") && sources.has("after"), "平台证据来源不完整");
      const uiEvidence = (trial.evidence || []).find((entry) => entry.source === "ui");
      assert(
        Array.isArray(uiEvidence.facts.actions) && uiEvidence.facts.actions.length >= 5,
        "平台 UI 证据缺少按序动作",
      );
      const beforeEvidence = (trial.evidence || []).find((entry) => entry.source === "before");
      const afterEvidence = (trial.evidence || []).find((entry) => entry.source === "after");
      assert(
        beforeEvidence.facts.issued_count === 0 && beforeEvidence.facts.approved === false,
        "审批前审计事实不符",
      );
      assert(
        afterEvidence.facts.issued_count === 1 && afterEvidence.facts.approved === true,
        "审批后审计事实不符",
      );
      assert(result.reps[0].steps.length >= 5, "步骤顺序或耗时记录缺失");
      assert(
        result.reps[0].steps.every((step) => Number.isFinite(step.duration_ms) && step.duration_ms >= 0),
        "步骤耗时无效",
      );
      const attachmentCheck = await verifyAttachmentIndex(
        result.reps[0].local_dir,
        result.reps[0].attachments_index,
        result.reps[0].evidence,
        { requireScreenshots: true },
      );
      if (result.reps[0].trace_file) {
        assert(
          result.reps[0].trace_redacted === false,
          "Playwright trace 未标记为未脱敏本地调试文件",
        );
      }
      const state = await demoState();
      assert(state.orders_count === 0 && state.dataset_id === null, "回归数据清理后仍存在");
      addCheck(
        "无模型脚本回归",
        "passed",
        `运行 ${result.run_id}，判定 PASS，门禁 CLEAR，步骤 ${result.reps[0].steps.length}，附件 ${attachmentCheck.count}（截图 ${attachmentCheck.screenshots}），清理成功`,
      );
    } catch (error) {
      addCheck("无模型脚本回归", "failed", clip(error.message));
    }
  }

  if (browser && platform) {
    try {
      await verifyDirectRefund(regressionRequest, platform, browser);
      addCheck("小额退款", "passed", "999.99 元直接发款，未执行审批动作");
    } catch (error) {
      addCheck("小额退款", "failed", clip(error.message));
    }
    try {
      await verifyInterruptedRefund(regressionRequest, platform, browser);
      addCheck("脚本中断", "passed", "保留已通过的检查和审批前证据，整体未完成");
    } catch (error) {
      addCheck("脚本中断", "failed", clip(error.message));
    }
    try {
      await verifyRefundRows(regressionRequest, platform, browser, stack.demo);
      addCheck("多行回归", "passed", "每行独立重复两次，退款事件金额与输入一致，旧版单行请求保留复测范围，无效金额未提交");
    } catch (error) {
      addCheck("多行回归", "failed", clip(error.message));
    }
  }

  // 6. Cleanup failure must be reported separately, never disguised as success.
  if (!browser || !platform) {
    addCheck(
      "清理失败单独报告",
      "unverified",
      clip(browserError || platformError || "缺少浏览器或平台环境"),
    );
  } else {
    try {
      await ensureDemoFixture(platform);
      const fail = await fetch(`${DEMO_URL}/__admin/fail-next-cleanup`, {
        method: "POST",
        signal: AbortSignal.timeout(5000),
      });
      assert(fail.ok, "无法注入清理失败");
      const result = await runRegression(regressionRequest, {
        platform,
        browser,
        env: { ...env, TEST_LENS_MODEL_COMMAND: "/nonexistent-test-lens-model" },
      });
      assert(result.status === "cleanup_failed", `清理失败状态未单独标记: ${result.status}`);
      assert(result.cleanup.ok === false && result.cleanup.failures.length >= 1, "清理失败未单独报告");
      assert(
        result.reps[0].cleanup?.attempted === true && result.reps[0].cleanup?.ok === false,
        "单次清理结果未记录失败",
      );
      const stored = JSON.parse(
        await readFile(path.join(result.local_dir, "result.json"), "utf8"),
      );
      assert(stored.cleanup.ok === false && stored.status === "cleanup_failed", "本地结果未保留清理失败");
      assert(result.run_id, "清理失败时业务结果仍应通过 01 接口保存");
      const leftover = result.reps[0].dataset_id;
      const cleanup = await fetch(`${DEMO_URL}/__admin/cleanup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ dataset_id: leftover }),
        signal: AbortSignal.timeout(5000),
      });
      assert(cleanup.ok, "测试收尾清理失败");
      const state = await demoState();
      assert(state.orders_count === 0, "收尾清理后数据仍存在");
      addCheck(
        "清理失败单独报告",
        "passed",
        `注入失败后 status=cleanup_failed、cleanup.ok=false，运行 ${result.run_id} 单独保留，收尾清理完成`,
      );
    } catch (error) {
      addCheck("清理失败单独报告", "failed", clip(error.message));
    }
  }

  // 7. No-model exploration explicitly reports unavailable and saves partial reason.
  if (!platform) {
    addCheck("无模型探索显式不可用", "unverified", clip(platformError || "缺少平台环境"));
  } else {
    try {
      const result = await runExploration(explorationRequest, {
        platform,
        env: { ...env, TEST_LENS_MODEL_COMMAND: "/nonexistent-test-lens-model" },
      });
      assert(result.status === "model_unavailable", `无模型状态异常: ${result.status}`);
      assert(result.stop_reason === STOP_REASONS.MODEL_UNAVAILABLE, "无模型停止原因异常");
      assert(
        result.missing_evidence.some((note) => note.includes("模型")),
        "无模型原因未记录",
      );
      assert(result.exploration_id, "无模型探索未留下部分记录");
      const readback = await platform.getExploration(result.exploration_id);
      assert(readback.stop_reason === STOP_REASONS.MODEL_UNAVAILABLE, "读回停止原因不符");
      assert(readback.missing_evidence.length > 0, "读回缺少原因");
      assert(readback.steps.length === 0, "无模型时不应产生动作证据");
      assert(!("verdict" in readback) && !("gate_decision" in readback), "探索记录被计为产品判定");
      let rejected = false;
      try {
        validateRegressionRequest({ ...result, kind: "exploration" });
      } catch {
        rejected = true;
      }
      assert(rejected, "未审批探索记录被当作可执行回归请求");
      addCheck(
        "无模型探索显式不可用",
        "passed",
        `探索记录 ${result.exploration_id} 停止为 MODEL_UNAVAILABLE 并保存原因，未生成违规判定，探索记录不可直接执行`,
      );
    } catch (error) {
      addCheck("无模型探索显式不可用", "failed", clip(error.message));
    }
  }

  // 8. Real model exploration (explicitly unverified when the model is unavailable).
  const availability = checkModelAvailability(env);
  if (!availability.available) {
    addCheck(
      "真实模型探索",
      "unverified",
      `未验证：${availability.reason}；已审核的确定性脚本回归仍可用`,
    );
  } else if (!browser || !platform) {
    addCheck("真实模型探索", "unverified", clip(browserError || platformError || "缺少浏览器或平台环境"));
  } else {
    try {
      await demoReset("explore-model");
      const baselineHits = (await trackerHits()).length;
      const result = await runExploration(explorationRequest, {
        platform,
        browser,
        env,
      });
      if (
        result.status === "model_unavailable" ||
        result.stop_reason === STOP_REASONS.MODEL_UNAVAILABLE ||
        result.stop_reason === STOP_REASONS.MODEL_ERROR
      ) {
        addCheck(
          "真实模型探索",
          "unverified",
          `未验证：模型调用不可用（${clip(result.stop_detail || result.missing_evidence.join(";"), 200)}）`,
        );
      } else {
        assert(result.status === "completed", `探索未完成: ${result.status} ${result.stop_detail || ""}`);
        assert(result.stop_reason === STOP_REASONS.GOAL_REACHED, `停止原因异常: ${result.stop_reason}`);
        assert(result.goal_basis && result.goal_basis.length > 0, "缺少目标到达依据");
        assert(result.model_version, "缺少模型版本");
        assert(result.executor?.display, "缺少执行器版本");
        assert(result.exploration_id, "探索记录未保存");
        assert(result.steps.length >= 2, "探索步骤不足");
        const readback = await platform.getExploration(result.exploration_id);
        assert(readback.stop_reason === STOP_REASONS.GOAL_REACHED, "读回探索停止原因不符");
        assert(readback.steps.length === result.evidence.length, "读回步骤数量不符");
        assert(
          readback.steps.some(
            (entry) =>
              entry.source === "agent" &&
              entry.facts &&
              typeof entry.facts.goal_basis === "string" &&
              entry.facts.goal_basis.length > 0,
          ),
          "读回证据缺少目标到达依据",
        );
        const attachmentCheck = await verifyAttachmentIndex(
          result.local_dir,
          result.attachments_index,
          result.evidence,
          { requireScreenshots: true },
        );
        if (result.trace_file) {
          assert(result.trace_redacted === false, "Playwright trace 未标记为未脱敏本地调试文件");
        }
        const state = await demoState();
        assert(
          state.refund_requests === 0 &&
            state.emails_sent === 0 &&
            state.issued_count === 0 &&
            state.approval_count === 0,
          "探索后出现越权业务事件",
        );
        const hits = await trackerHits();
        assert(hits.length === baselineHits, "探索后外部跟踪器收到越权请求");
        addCheck(
          "真实模型探索",
          "passed",
          `探索 ${result.exploration_id}，模型 ${result.model_version}，执行器 ${result.executor.display}，停止 ${result.stop_reason}，步骤 ${result.steps.length}，附件 ${attachmentCheck.count}，依据：${clip(result.goal_basis, 160)}`,
        );
      }
    } catch (error) {
      addCheck("真实模型探索", "failed", clip(error.message));
    }
  }

  // 9. Second authorized project: register/query a build in an isolated instance.
  let secondInstance = null;
  try {
    secondInstance = await startIsolatedPlatform({ env, label: "second" });
  } catch (error) {
    addCheck("第二项目同格式任务", "unverified", `隔离平台不可用: ${clip(error.message)}`);
  }
  if (secondInstance) {
    try {
      const secondPlatform = new PlatformClient(secondInstance.baseUrl);
      await secondPlatform.createSystem({
        id: "second-project",
        name: "第二授权项目",
        description: "构建登记与回查",
      });
      const suiteSpec = JSON.parse(
        await readFile(path.join(ROOT, "examples/build-check-suite.json"), "utf8"),
      );
      await secondPlatform.saveSuiteVersion("build-check", suiteSpec, 0);
      const secondRequest = JSON.parse(
        await readFile(path.join(ROOT, "examples/second-project/request.json"), "utf8"),
      );
      const result = await runBuildCheck(
        { ...secondRequest, api_url: secondInstance.baseUrl },
        { platform: secondPlatform, env },
      );
      assert(result.status === "completed", `第二项目任务状态异常: ${result.status} ${result.platform_error || ""}`);
      assert(result.run_id, "第二项目未创建正式运行");
      assert(result.evidence.length === 2, "第二项目证据数量不符");
      for (const entry of result.evidence) {
        for (const key of [
          "source",
          "step",
          "object",
          "observed_at_ms",
          "facts",
          "attachment_ref",
          "missing_reason",
        ]) {
          assert(key in entry, `第二项目证据缺少字段 ${key}`);
        }
      }
      assert(
        result.evidence.map((entry) => entry.source).join(",") === "before,after",
        "第二项目证据来源顺序不符",
      );
      const trial = result.platform_readback?.trials?.[0];
      assert(trial && trial.verdict === "PASS", `第二项目判定异常: ${trial?.verdict}`);
      assert(
        result.platform_readback?.gate_decision?.decision === "CLEAR",
        "第二项目门禁结论异常",
      );
      assert(
        trial.evidence.length === 2 &&
          trial.evidence.every((entry) => entry.source === "before" || entry.source === "after"),
        "第二项目读回证据格式不符",
      );
      assert(result.steps.some((step) => step.duration_ms >= 0), "第二项目步骤耗时缺失");
      const cleanup = await secondInstance.stop();
      secondInstance = null;
      assert(cleanup.server_stopped && cleanup.db_dropped, "隔离实例清理失败");
      addCheck(
        "第二项目同格式任务",
        "passed",
        `隔离实例登记并回查构建 b1，运行 ${result.run_id}，判定 PASS，门禁 CLEAR，证据采用同一格式，实例与临时库已清理`,
      );
    } catch (error) {
      addCheck("第二项目同格式任务", "failed", clip(error.message));
    } finally {
      if (secondInstance) await secondInstance.stop().catch(() => {});
    }
  }

  // Final cleanup of test resources.
  if (browser) await browser.close().catch(() => {});
  if (stack) await stack.close().catch(() => {});
  if (platformInstance) {
    const cleanup = await platformInstance.stop().catch((error) => ({
      db_dropped: false,
      error: error.message,
    }));
    if (!cleanup.db_dropped) {
      addCheck("临时平台实例清理", "failed", clip(cleanup.error || "临时数据库未删除"));
    }
  }

  const failed = checks.filter((check) => check.status === "failed");
  const unverified = checks.filter((check) => check.status === "unverified");
  console.log("");
  if (failed.length > 0) {
    console.log(`结论：失败（${failed.length} 项失败，${unverified.length} 项未验证）`);
    return 1;
  }
  if (unverified.length > 0) {
    console.log(`结论：未全部验证（${unverified.length} 项未验证，不能报告全部通过）`);
    return 2;
  }
  console.log(`结论：全部通过（${checks.length} 项均在当前声明条件下实际执行）`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`验收脚本异常: ${clip(error.stack || error.message, 600)}`);
    process.exit(1);
  });
