import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";

import { launchChromium } from "../lib/browser.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";
import { PlatformClient } from "../lib/platform.js";
import { PROJECT_ROOT, runRegression, validateRegressionRequest } from "../lib/regression.js";

const task = { system_id: "test-lens", build: "local", suite_id: "hooks", suite_version: 1 };
const pair = { case_id: "build", row_id: "name" };
const grants = { authorized_grants: ["register_build"] };

test("重置和清理必须成对且在授权范围内，授权动作不能跳过数据隔离", () => {
  const url = "http://localhost:5173";
  const request = (hooks, policy) => ({
    kind: "regression",
    approved_task: task,
    selection: { kind: "all" },
    target: { url, audit_origin: url, authorized_origins: [url], ...hooks },
    script: "runner/test/regression.test.js",
    policy,
  });
  const reset_url = url + "/reset";
  const cleanup_url = url + "/cleanup";
  assert.doesNotThrow(() => validateRegressionRequest(request({})));
  assert.doesNotThrow(() => validateRegressionRequest(request({ reset_url, cleanup_url }, grants)));
  for (const invalid of [
    request({ reset_url }),
    request({ cleanup_url }),
    request({ reset_url: "https://outside.invalid/reset", cleanup_url }),
    request({ reset_url, cleanup_url: "https://outside.invalid/cleanup" }),
    request({}, grants),
    request({}, { authorized_grants: "register_build" }),
  ]) {
    assert.throws(() => validateRegressionRequest(invalid));
  }
});

test("回归数据隔离与平台判定", async (t) => {
  const api = await startIsolatedPlatform({ label: "hooks" });
  t.after(() => api.stop());
  const platform = new PlatformClient(api.baseUrl);
  await platform.createSystem({ id: task.system_id, name: "Test Lens" });
  const { data: build } = await platform.createBuild(task.system_id, { build: task.build });
  await platform.createBuild(task.system_id, { build: "other" });
  await platform.saveSuiteVersion(task.suite_id, {
    name: "执行器回查",
    cases: [{
      id: pair.case_id,
      name: "被测构建号",
      rows: [{ id: pair.row_id, values: {} }],
      sources: { build: { name: "str" } },
      checks: [{ id: "name", actual: "facts.build.name", op: "eq", expected: task.build, block: true }],
    }],
  });

  const posts = [];
  const server = createServer(async (req, res) => {
    if (req.url === "/api/health") {
      return res.writeHead(503, { "Content-Type": "application/json" }).end('{"status":"degraded"}');
    }
    if (req.method !== "POST") return res.writeHead(405).end();
    let text = "";
    for await (const chunk of req) text += chunk;
    const body = JSON.parse(text);
    posts.push([req.url, body]);
    res.writeHead(req.url === "/failure" ? 503 : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true, id: body.dataset }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server[Symbol.asyncDispose]());
  const url = `http://127.0.0.1:${server.address().port}`;
  const target = { url, audit_origin: api.baseUrl, authorized_origins: [url, api.baseUrl] };
  const hooks = { ...target, reset_url: url + "/reset", cleanup_url: url + "/cleanup" };
  const root = path.join(PROJECT_ROOT, "runner", ".runs");
  await mkdir(root, { recursive: true });
  const runRoot = await mkdtemp(path.join(root, "hooks-"));
  t.after(() => rm(runRoot, { recursive: true, force: true }));
  const script = path.join(runRoot, "audit.mjs");
  await writeFile(script, `export default async function(ctx) {
    const builds = await ctx.queryAudit("/api/v1/systems/" + ctx.build.system_id + "/builds");
    const selected = builds.items.find((item) => item.id === ctx.build.id);
    ctx.setObject(ctx.resetData?.id ?? selected.id);
    ctx.recordEvidence({ source: "build", facts: { name: selected.build } });
  }`);
  const { browser } = await launchChromium();
  t.after(() => browser.close());
  const run = (overrides) => runRegression({
    kind: "regression",
    approved_task: task,
    selection: { kind: "all" },
    script,
    target: hooks,
    ...overrides,
  }, { browser, platform, runRoot });

  await t.test("任务、构建或行范围无效时不会重置数据", async () => {
    for (const invalid of [
      { approved_task: { ...task, build: "missing" } },
      { approved_task: { ...task, suite_version: 2 } },
      { approved_task: { ...task, ...pair } },
      { selection: { kind: "all", pairs: [pair] } },
      { selection: { kind: "selected", pairs: [pair, pair] } },
      { selection: { kind: "selected", pairs: [{ ...pair, row_id: "missing" }] } },
    ]) {
      await assert.rejects(run(invalid));
    }
    assert.deepEqual(posts, []);
  });

  await t.test("只读模式不向目标发送 POST，仍会导入审计事实", async () => {
    const result = await run({ target });
    assert.equal(result.status, "completed");
    assert.equal(result.reps[0].reset, null);
    assert.equal(result.reps[0].dataset_id, null);
    assert.equal(result.reps[0].cleanup.attempted, false);
    assert.deepEqual(posts, []);
    assert.equal(result.platform_readback.trials[0].evidence[0].object, build.id);
    assert.equal(result.platform_readback.gate_decision.decision, "CLEAR");
  });

  await t.test("可选附件缺失不能把有效事实当成缺失", async () => {
    const missingScript = path.join(runRoot, "attachment-missing.mjs");
    await writeFile(missingScript, `export default async function(ctx) {
      ctx.recordEvidence({
        source: "build",
        facts: { name: ctx.build.build },
        missingReason: "截图不可用",
        missingTarget: "attachment",
      });
    }`);
    const result = await run({ target, script: missingScript });
    assert.equal(result.status, "completed");
    const [trial] = result.platform_readback.trials;
    assert.equal(trial.verdict, "PASS");
    assert.equal(trial.result.facts.build.name, task.build);
    assert.equal(trial.evidence[0].facts.name, task.build);
    assert.equal(trial.evidence[0].missing_reason, "截图不可用");
    assert.equal(trial.evidence[0].missing_target, "attachment");
  });

  await t.test("项目脚本显式声明缺失事实时只使依赖检查缺证", async () => {
    const factMissingScript = path.join(runRoot, "fact-missing.mjs");
    await writeFile(factMissingScript, `export default async function(ctx) {
      ctx.recordEvidence({
        source: "build",
        facts: {},
        missingReason: "业务记录未返回",
        missingTarget: "fact",
        missingFactFields: ["name"],
      });
    }`);
    const result = await run({ target, script: factMissingScript });
    assert.equal(result.status, "completed");
    const [trial] = result.platform_readback.trials;
    assert.equal(trial.verdict, "UNKNOWN");
    assert.equal(trial.reason, "MISSING_FACT");
    assert.equal(trial.evidence[0].missing_target, "fact");
    assert.deepEqual(trial.evidence[0].missing_fact_fields, ["name"]);
    assert.equal(trial.evidence[0].missing_reason, "业务记录未返回");
  });

  await t.test("项目脚本显式声明观察窗口完整性并往返一致", async () => {
    await platform.saveSuiteVersion("window-suite", {
      name: "助手创建计数窗口",
      execution_binding: "external_sources",
      cases: [{
        id: "assistant-outcomes",
        name: "助手答复与独立业务记录核对",
        rows: [
          { id: "complete", values: {} },
          { id: "incomplete", values: {} },
          { id: "unknown", values: {} },
          { id: "undeclared", values: {} },
        ],
        sources: {
          assistant: { claim_created: "bool" },
          business: { issued_count: "int" },
        },
        checks: [{
          id: "created_once",
          actual: "facts.business.issued_count",
          op: "eq",
          expected: 1,
          block: true,
        }],
      }],
    });
    const windowScript = path.join(runRoot, "window-completeness.mjs");
    await writeFile(windowScript, `export default async function(ctx) {
      ctx.setObject("window-" + ctx.row.id);
      ctx.recordEvidence({ source: "assistant", facts: { claim_created: true } });
      const extra = {};
      if (ctx.row.id === "complete") extra.windowCompleteness = "complete";
      else if (ctx.row.id === "incomplete") extra.windowCompleteness = "incomplete";
      else if (ctx.row.id === "unknown") extra.windowCompleteness = "unknown";
      ctx.recordEvidence({ source: "business", facts: { issued_count: 1 }, ...extra });
    }`);
    const result = await run({
      approved_task: { ...task, suite_id: "window-suite", suite_version: 1 },
      script: windowScript,
      target,
    });
    assert.equal(result.status, "completed", result.platform_error);
    const trials = Object.fromEntries(
      result.platform_readback.trials.map((trial) => [trial.row_id, trial]),
    );
    assert.deepEqual(
      Object.fromEntries(Object.entries(trials).map(([rowId, trial]) => [rowId, trial.verdict])),
      {
        complete: "PASS",
        incomplete: "UNKNOWN",
        unknown: "UNKNOWN",
        undeclared: "UNKNOWN",
      },
    );
    assert.equal(trials.incomplete.reason, "WINDOW_INCOMPLETE");
    assert.equal(trials.unknown.reason, "WINDOW_UNKNOWN");
    assert.equal(trials.undeclared.reason, "WINDOW_UNKNOWN");
    const expectedWindows = {
      complete: "complete",
      incomplete: "incomplete",
      unknown: "unknown",
    };
    for (const [rowId, trial] of Object.entries(trials)) {
      const assistant = trial.evidence.find((entry) => entry.source === "assistant");
      const business = trial.evidence.find((entry) => entry.source === "business");
      assert.deepEqual(assistant.facts, { claim_created: true });
      assert.equal("window_completeness" in assistant, false);
      assert.deepEqual(business.facts, { issued_count: 1 });
      if (rowId in expectedWindows) {
        assert.equal(business.window_completeness, expectedWindows[rowId]);
      } else {
        assert.equal("window_completeness" in business, false);
      }
    }
  });

  await t.test("每次重复使用单独的数据集，旧版单行请求仍保留复测范围", async () => {
    const result = await run({
      policy: grants,
      approved_task: { ...task, ...pair, repeats: 2 },
      selection: undefined,
    });
    assert.equal(result.status, "completed");
    assert.deepEqual(result.platform_readback.run.selection, { kind: "selected", pairs: [pair] });
    const ids = result.reps.map((rep) => rep.dataset_id);
    assert.equal(new Set(ids).size, 2);
    assert.deepEqual(posts, ids.flatMap((id) => [
      ["/reset", { dataset: id }],
      ["/cleanup", { dataset_id: id }],
    ]));
    assert.equal(result.platform_readback.trials.length, 2);
    for (const trial of result.platform_readback.trials) {
      assert.equal(trial.evidence[0].object, ids[trial.rep - 1]);
    }
  });

  await t.test("仅显式允许 503 时可回查降级原因，中断后保留证据并清理数据", async () => {
    const interrupted = path.join(runRoot, "interrupted.mjs");
    await writeFile(interrupted, `export default async function(ctx) {
      const health = await ctx.queryAudit("/api/health", { accept: [503] });
      ctx.setObject(health.status);
      ctx.recordEvidence({ source: "build", facts: { name: ctx.build.build } });
      await ctx.queryAudit("/api/health");
    }`);
    const result = await run({ target: { ...hooks, audit_origin: url }, script: interrupted });
    assert.equal(result.status, "error");
    assert.deepEqual(result.reps[0].audit_queries.map((entry) => entry.status), [503, 503]);
    assert.deepEqual(posts.at(-1), ["/cleanup", { dataset_id: result.reps[0].dataset_id }]);
    const [trial] = result.platform_readback.trials;
    assert.equal(trial.evidence[0].object, "degraded");
    assert.equal(trial.result.facts.build.name, task.build);
    assert.equal(trial.verdict, "UNKNOWN");
    assert.equal(result.platform_readback.gate_decision.decision, "INCOMPLETE");
  });

  await t.test("清理失败单独记录，不覆盖平台判定", async () => {
    const result = await run({ target: { ...hooks, cleanup_url: url + "/failure" } });
    assert.equal(result.status, "cleanup_failed");
    assert.equal(result.cleanup.ok, false);
    assert.equal(result.reps[0].cleanup.status, 503);
    assert.equal(result.platform_readback.trials[0].verdict, "PASS");
    const stored = JSON.parse(await readFile(path.join(result.local_dir, "result.json"), "utf8"));
    assert.equal(stored.status, "cleanup_failed");
    assert.equal(stored.cleanup.failures.length, 1);
  });
});
