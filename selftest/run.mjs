import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { serveFrontend } from "../frontend/tests/serve.mjs";
import { captureScreenshot, createIsolatedSession, executeAction, launchChromium, stopSession } from "../runner/lib/browser.js";
import { sha256Hex } from "../runner/lib/evidence.js";
import { startIsolatedPlatform } from "../runner/lib/isolated-platform.js";
import { PlatformClient } from "../runner/lib/platform.js";
import { defaultPolicy } from "../runner/lib/policy.js";
import { runRegression } from "../runner/lib/regression.js";
import suite from "./suite.json" with { type: "json" };

const systemId = "test-lens";
const suiteId = "test-lens-selftest";

export async function openProject(resources, url) {
  const isolated = !url;
  if (isolated) {
    const api = await startIsolatedPlatform({ label: "selftest" });
    resources.defer(async () => {
      const cleanup = await api.stop();
      assert.ok(cleanup.db_dropped, cleanup.error || "自测数据库清理失败");
    });
    const server = await serveFrontend(api.baseUrl);
    resources.defer(() => server.close());
    url = server.resolvedUrls.local[0];
  }
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol) || target.href !== target.origin + "/") {
    throw new Error("--url 请填写前端根地址，不附带路径、凭据或查询参数");
  }
  const { origin } = target;
  const { browser } = await launchChromium();
  resources.defer(() => browser.close());
  return { origin, platform: new PlatformClient(origin), browser, isolated };
}

export async function prepareRegression({ platform, origin }, build) {
  const current = await platform.getSuiteVersion(suiteId, 1);
  if (current.status === 200) {
    assert.deepEqual(current.data.spec, suite, `${suiteId}@1 已存在且定义不符，未覆盖`);
  }
  const existing = await platform.getSystem(systemId);
  if (existing.status === 404) {
    const created = await platform.createSystem({ id: systemId, name: "Test Lens" });
    assert.equal(created.status, 201, "自测系统登记失败");
  } else {
    assert.equal(existing.data.name, "Test Lens", "系统标识 test-lens 已被其他系统使用");
  }
  if (current.status === 404) await platform.saveSuiteVersion(suiteId, suite);
  const builds = await platform.listBuilds(systemId);
  if (!builds.items.some((item) => item.build === build)) {
    const created = await platform.createBuild(systemId, { build });
    assert.equal(created.status, 201, "自测构建登记失败");
  }
  return {
    version: 1,
    kind: "regression",
    api_url: origin,
    approved_task: { system_id: systemId, build, suite_id: suiteId, suite_version: 1, repeats: 1 },
    selection: { kind: "all" },
    target: { url: `${origin}/systems/${systemId}`, authorized_origins: [origin], audit_origin: origin },
    script: "selftest/regression.mjs",
  };
}

export async function verifyScreenshots(result) {
  const index = JSON.parse(await readFile(path.join(result.local_dir, result.attachments_index), "utf8"));
  const refs = new Set();
  assert.ok(index.items.length > 0 && index.items.length <= 20, "本地截图索引为空或超过限制");
  for (const item of index.items) {
    assert.ok(item.ref && !refs.has(item.ref) && item.redacted && item.kind === "screenshot");
    refs.add(item.ref);
    const file = path.resolve(result.local_dir, item.file);
    assert.ok(file.startsWith(path.resolve(result.local_dir) + path.sep));
    const bytes = await readFile(file);
    assert.ok(bytes.length > 0 && bytes.length <= 5 * 1024 * 1024);
    assert.equal(bytes.length, item.bytes);
    assert.equal(sha256Hex(bytes), item.sha256);
  }
  for (const entry of result.evidence) {
    assert.ok(refs.has(entry.attachment_ref), `${entry.source} 缺少可核对的截图`);
  }
  if (result.trace_file) assert.equal(result.trace_redacted, false);
}

async function checkRunPage({ browser, origin, isolated }, result) {
  const { run_id: runId, local_dir: dir, platform_readback: { run, trials } } = result;
  const partial = run.selection.kind === "selected";
  const policy = defaultPolicy({ allowedOrigins: [origin] });
  const session = await createIsolatedSession(browser, policy);
  try {
    const usage = { steps: 0 };
    const { page } = session;
    page.setDefaultTimeout(6000);
    async function act(action) {
      const outcome = await executeAction(session, policy, usage, action);
      assert.ok(outcome.ok, outcome.detail);
    }
    await act({ type: "navigate", url: origin + "/runs?view=history" });
    const link = `a[href="/runs/${runId}"]`;
    const row = page.locator("tbody tr").filter({ has: page.locator(link) });
    await row.getByText("通过", { exact: true }).waitFor();
    assert.ok((await row.innerText()).includes(`${trials.length}/${trials.length} 通过`));
    await row.getByText(partial ? "选定行（1 行）" : "全量", { exact: true }).waitFor();
    const reminder = row.getByText("仍需全量回归", { exact: true });
    if (partial) await reminder.waitFor();
    else assert.equal(await reminder.count(), 0);
    if (isolated) await writeFile(path.join(dir, "run-list.png"), await captureScreenshot(page));

    await act({ type: "click", selector: link, href: origin + "/runs/" + runId });
    await page.getByText("本次封存结论（单次报告）").locator("..").getByText("通过").waitFor();
    assert.equal(new URL(page.url()).pathname, "/runs/" + runId);
    await page.getByText(partial ? "范围 选定行（1 行）" : "范围 全量", { exact: true }).waitFor();
    const warning = page.getByText("局部复测通过后仍需全量回归", { exact: true });
    if (partial) await warning.waitFor();
    else assert.equal(await warning.count(), 0);
    if (isolated) await writeFile(path.join(dir, "run-detail.png"), await captureScreenshot(page));
    for (const kind of ["test", "analysis"]) {
      await page.locator(`a[download][href="/api/v1/runs/${runId}/reports/${kind}"]`).waitFor();
    }
    await act({
      type: "click", selector: 'tr[aria-expanded]:has(td:text-is("test_lens"))', viewSafe: true,
    });
    await page.getByText("观测证据", { exact: true }).waitFor();
    const buildRow = page.getByRole("cell", { name: "builds", exact: true }).locator("..");
    await buildRow.getByRole("cell", { name: systemId, exact: true }).waitFor();
    await buildRow.getByRole("cell", { name: "build", exact: true }).waitFor();
    if (isolated) {
      await buildRow.scrollIntoViewIfNeeded();
      await writeFile(path.join(dir, "run-evidence.png"), await captureScreenshot(page));
    }
    console.log(`页面核对通过 · ${partial ? "局部复测，仍需全量回归" : "全量"} · 运行列表 → 详情 → 构建证据`);
  } finally {
    await stopSession(session);
  }
}

async function checkRegression(project, request, showLink) {
  const result = await runRegression(request, project);
  const { local_dir: dir, run_id: runId, platform_readback: readback } = result;
  console.log(`自测记录和截图保存在 ${dir}`);
  await writeFile(path.join(dir, "request.json"), JSON.stringify(request, null, 2) + "\n");
  if (runId) {
    const scope = request.selection.kind === "all" ? "全量" : "选定行，仅限局部";
    console.log(`运行 ${runId}（${scope}），单次结论 ${readback?.gate_decision?.decision ?? "未读取"}`);
    if (showLink) console.log(`查看运行详情 ${project.origin}/runs/${runId}`);
    const test = await project.platform.getReport(runId, "test");
    const analysis = await project.platform.getReport(runId, "analysis");
    await writeFile(path.join(dir, "test.md"), test);
    await writeFile(path.join(dir, "analysis.md"), analysis);
    assert.ok(test.includes(runId) && analysis.includes(runId), "报告的运行 ID 不符");
    const partial = request.selection.kind === "selected";
    const selection = partial ? "selected（选定行）" : "all（全量）";
    for (const report of [test, analysis]) {
      assert.ok(report.includes("`" + selection + "`"), "报告中的运行范围不符");
      assert.equal(report.includes("不能代替全量回归"), partial, "报告的局部提示与范围不符");
    }
    if (readback?.gate_decision) {
      assert.ok(test.includes("运行状态：`" + readback.run.state + "`"), "测试报告与运行终态不符");
      assert.ok(analysis.includes("本次封存结论：`" + readback.gate_decision.decision + "`"), "分析报告与门禁不符");
    }
  }
  for (const rep of result.reps) {
    if (rep.error) console.error(`${rep.case_id}/${rep.row_id}  ${rep.error.message}`);
  }
  assert.equal(result.status, "completed", result.platform_error ?? result.stop_reason);
  assert.equal(result.model_calls, 0);
  assert.equal(readback.run.state, "FINISHED");
  assert.equal(readback.run.system.id, systemId);
  assert.equal(readback.run.suite.id, suiteId);
  assert.equal(readback.run.suite.version, request.approved_task.suite_version);
  assert.equal(readback.run.build.build, request.approved_task.build);
  assert.equal(readback.run.build.id, result.import_payload.build_id);
  assert.deepEqual(readback.run.selection, request.selection);
  const rows = request.selection.kind === "all"
    ? suite.cases.flatMap((item) => item.rows.map((row) => item.id + "/" + row.id))
    : request.selection.pairs.map(({ case_id, row_id }) => case_id + "/" + row_id);
  assert.deepEqual(readback.trials.map((t) => t.case_id + "/" + t.row_id).sort(), rows.sort());
  for (const trial of readback.trials) {
    console.log(`${trial.case_id}/${trial.row_id}  ${trial.verdict}`);
    assert.equal(trial.verdict, "PASS", trial.reason || trial.row_id);
    const rep = result.reps.find((r) => r.case_id === trial.case_id && r.row_id === trial.row_id);
    assert.deepEqual(trial.evidence, rep.evidence);
    const task = suite.cases.find((item) => item.id === trial.case_id);
    assert.deepEqual(trial.evidence.map((e) => e.source).sort(), Object.keys(task.sources).sort());
    assert.ok(trial.evidence.every((e) => !e.missing_reason), "自测证据存在缺口");
    if (trial.case_id === "catalog") {
      const build = trial.evidence.find((e) => e.source === "build");
      assert.equal(build.object, systemId);
      assert.equal(build.facts.id, readback.run.build.id);
      assert.equal(build.facts.version, request.approved_task.build);
    }
    await verifyScreenshots(rep);
  }
  assert.equal(readback.summary.totals.passed, rows.length);
  assert.equal(readback.gate_decision.decision, "CLEAR");
  await checkRunPage(project, result);
  return result;
}

export async function selfTest(project, build, { showLink = false } = {}) {
  const request = await prepareRegression(project, build);
  const full = await checkRegression(project, request, showLink);
  // Only create the additional partial run in a disposable instance.
  if (project.isolated) {
    await checkRegression(project, {
      ...request,
      selection: { kind: "selected", pairs: [{ case_id: "catalog", row_id: "test_lens" }] },
    }, false);
  }
  console.log("以上仅验证所列功能、界面与证据。真人理解、产品价值和模型探索未测。");
  return full;
}

async function main() {
  const { values: { url, build, help } } = parseArgs({
    options: {
      url: { type: "string" },
      build: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (help) {
    console.log(`在临时实例自测，结束后保留本地证据和报告
  make self-test
在已有测试实例登记自测资产并保存运行，构建号请替换为实际值
  node selftest/run.mjs --url http://localhost:5180 --build local`);
    return;
  }
  if ((url !== undefined || build !== undefined) && (!url || !build?.trim())) {
    throw new Error("请指定前端根地址 --url 和当前部署的构建号 --build");
  }
  await using resources = new AsyncDisposableStack();
  const project = await openProject(resources, url);
  await selfTest(project, build ?? "worktree", { showLink: Boolean(url) });
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`自测失败，${error.message}`);
    process.exitCode = 1;
  });
}
