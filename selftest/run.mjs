import assert from "node:assert/strict";
import { readFile, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { serveFrontend } from "../frontend/tests/serve.mjs";
import { captureScreenshot, createIsolatedSession, executeAction, launchChromium, stopSession } from "../runner/lib/browser.js";
import { sha256Hex } from "../runner/lib/evidence.js";
import { startIsolatedPlatform } from "../runner/lib/isolated-platform.js";
import { PlatformClient } from "../runner/lib/platform.js";
import { defaultPolicy } from "../runner/lib/policy.js";
import { newSubmissionKey, runRegression } from "../runner/lib/regression.js";
import suite from "./suite.json" with { type: "json" };
import { collectDetailTargets, collectListTargets, observeReports } from "./ui-probe.mjs";
import { writeUiReview } from "../runner/analysis/lib/ui-review.js";
import { verifySelftest } from "./verification.mjs";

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
    idempotency_key: newSubmissionKey(),
    api_url: origin,
    approved_task: { system_id: systemId, build, suite_id: suiteId, suite_version: 1, repeats: 1 },
    selection: { kind: "all" },
    target: { url: `${origin}/systems/${systemId}`, authorized_origins: [origin], audit_origin: origin },
    script: "selftest/regression.mjs",
  };
}

async function realPathWithin(baseDir, relative) {
  if (typeof relative !== "string" || relative.length === 0 || path.isAbsolute(relative)) {
    return null;
  }
  let base;
  try {
    base = await realpath(baseDir);
  } catch {
    return null;
  }
  const resolved = path.resolve(base, relative);
  if (resolved === base || !resolved.startsWith(base + path.sep)) return null;
  let real;
  try {
    real = await realpath(resolved);
  } catch {
    return null;
  }
  if (real === base || !real.startsWith(base + path.sep)) return null;
  return real;
}

export async function verifyScreenshots(result) {
  const indexPath = await realPathWithin(result.local_dir, result.attachments_index);
  assert.ok(indexPath, `附件索引路径未授权: ${result.attachments_index}`);
  const index = JSON.parse(await readFile(indexPath, "utf8"));
  const refs = new Set();
  assert.ok(index.items.length > 0 && index.items.length <= 20, "本地截图索引为空或超过限制");
  for (const item of index.items) {
    assert.ok(item.ref && !refs.has(item.ref) && item.redacted && item.kind === "screenshot");
    refs.add(item.ref);
    const file = await realPathWithin(result.local_dir, item.file);
    assert.ok(file, `附件路径未授权: ${item.file}`);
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

async function checkRunPage({ browser, origin, isolated }, result, { testReport = null, analysisReport = null } = {}) {
  const { run_id: runId, local_dir: dir, platform_readback: { run, trials } } = result;
  const partial = run.selection.kind === "selected";
  const scope = partial ? "selected" : "all";
  const policy = defaultPolicy({ allowedOrigins: [origin] });
  const outcome = {
    run_id: runId,
    local_run_id: result.local_run_id,
    scope,
    status: "PASS",
    failure: null,
    viewport: null,
    browser_version: result.executor?.browser_version ?? null,
    files: [],
  };
  const observations = {
    version: 1,
    kind: "selftest-ui-observations",
    run_id: runId,
    local_run_id: result.local_run_id,
    scope,
    viewport: null,
    browser_version: outcome.browser_version ?? (browser ? `chromium ${browser.version()}` : null),
    captured_ms: null,
    targets: {},
    reports: observeReports({ test: testReport, analysis: analysisReport }, { runId, scope }),
    errors: [],
    error: null,
  };
  let step = "session";
  let session = null;
  try {
    session = await createIsolatedSession(browser, policy);
    const usage = { steps: 0 };
    const { page } = session;
    outcome.viewport = page.viewportSize();
    observations.viewport = outcome.viewport;
    observations.browser_version ??= `chromium ${browser.version()}`;
    const captureFile = async (name) => {
      const bytes = await captureScreenshot(page);
      await writeFile(path.join(dir, name), bytes);
      outcome.files.push({ name, bytes: bytes.length, sha256: sha256Hex(bytes) });
    };
    page.setDefaultTimeout(6000);
    async function act(action) {
      const done = await executeAction(session, policy, usage, action);
      assert.ok(done.ok, done.detail);
    }
    step = "list-row";
    await act({ type: "navigate", url: origin + "/runs?view=history" });
    const link = `a[href="/runs/${runId}"]`;
    const row = page.locator("tbody tr").filter({ has: page.locator(link) });
    await row.getByText("当前范围通过", { exact: true }).waitFor();
    assert.ok((await row.innerText()).includes(`${trials.length}/${trials.length} 通过`));
    step = "list-scope";
    await row.getByText(partial ? "指定样例（1 个样例）" : "全量测试", { exact: true }).waitFor();
    const reminder = row.getByText("指定样例仍需全量测试", { exact: true });
    if (partial) await reminder.waitFor();
    else assert.equal(await reminder.count(), 0);
    if (isolated) {
      step = "list-screenshot";
      await captureFile("run-list.png");
    }
    step = "list-observations";
    Object.assign(
      observations.targets,
      await collectListTargets(page, {
        runId,
        viewport: outcome.viewport,
        screenshotFile: isolated ? "run-list.png" : null,
        captureScreenshotFile: isolated ? captureFile : null,
      }),
    );

    step = "detail-conclusion";
    await act({ type: "click", selector: link, href: origin + "/runs/" + runId });
    await page.getByText("单次结论", { exact: true }).locator("..").getByText("当前范围通过").waitFor();
    assert.equal(new URL(page.url()).pathname, "/runs/" + runId);
    step = "detail-scope";
    await page.getByText(partial ? "范围 指定样例（1 个样例）" : "范围 全量测试", { exact: true }).waitFor();
    step = "detail-warning";
    const warning = page.getByText("指定样例属于局部范围", { exact: true });
    if (partial) await warning.waitFor();
    else assert.equal(await warning.count(), 0);
    if (isolated) {
      step = "detail-screenshot";
      await captureFile("run-detail.png");
    }
    step = "report-links";
    for (const kind of ["test", "analysis"]) {
      await page.locator(`a[download][href="/api/v1/runs/${runId}/reports/${kind}"]`).waitFor();
    }
    step = "detail-observations";
    Object.assign(
      observations.targets,
      await collectDetailTargets(page, {
        runId,
        viewport: outcome.viewport,
        screenshotFile: isolated ? "run-detail.png" : null,
        captureScreenshotFile: isolated ? captureFile : null,
      }),
    );
    step = "evidence-expand";
    await act({
      type: "click", selector: 'tr[aria-expanded]:has(td:text-is("test_lens"))', viewSafe: true,
    });
    step = "evidence-build";
    await page.getByText("观测证据", { exact: true }).waitFor();
    const buildRow = page.getByRole("cell", { name: "builds", exact: true }).locator("..");
    await buildRow.getByRole("cell", { name: systemId, exact: true }).waitFor();
    await buildRow.getByRole("cell", { name: "build", exact: true }).waitFor();
    if (isolated) {
      step = "evidence-screenshot";
      await buildRow.scrollIntoViewIfNeeded();
      const bytes = await captureScreenshot(page);
      await writeFile(path.join(dir, "run-evidence.png"), bytes);
      outcome.files.push({ name: "run-evidence.png", bytes: bytes.length, sha256: sha256Hex(bytes) });
    }
    console.log(`页面核对通过 · ${partial ? "指定样例，仍需全量测试" : "全量测试"} · 运行列表 → 详情 → 被测版本证据`);
  } catch (error) {
    outcome.status = "FAIL";
    outcome.failure = { step, message: error.message || String(error) };
    observations.errors.push(`${step}: ${error.message || String(error)}`);
  } finally {
    if (session) await stopSession(session);
    observations.captured_ms = Date.now();
    await writeFile(
      path.join(dir, "ui-observations.json"),
      `${JSON.stringify(observations, null, 2)}\n`,
      "utf8",
    );
  }
  return outcome;
}

async function checkRegression(project, request, showLink) {
  const result = await runRegression(request, project);
  const { local_dir: dir, run_id: runId, platform_readback: readback } = result;
  console.log(`自测记录和截图保存在 ${dir}`);
  await writeFile(path.join(dir, "request.json"), JSON.stringify(request, null, 2) + "\n");
  let test = null;
  let analysis = null;
  let failure = null;
  try {
    if (runId) {
      const scope = request.selection.kind === "all" ? "全量测试" : "指定样例，仅限局部";
      console.log(`运行 ${runId}（${scope}），单次结论 ${readback?.gate_decision?.decision ?? "未读取"}`);
      if (showLink) console.log(`查看运行详情 ${project.origin}/runs/${runId}`);
      test = await project.platform.getReport(runId, "test");
      analysis = await project.platform.getReport(runId, "analysis");
      await writeFile(path.join(dir, "test.md"), test);
      await writeFile(path.join(dir, "analysis.md"), analysis);
      assert.ok(test.includes(runId) && analysis.includes(runId), "报告的运行 ID 不符");
      const partial = request.selection.kind === "selected";
      const selection = partial ? "selected（指定样例）" : "all（全量测试）";
      for (const report of [test, analysis]) {
        assert.ok(report.includes("`" + selection + "`"), "报告中的运行范围不符");
        assert.equal(report.includes("不能代替全量测试"), partial, "报告的局部提示与范围不符");
      }
      if (readback?.gate_decision) {
        assert.ok(test.includes("运行状态：已结束（`" + readback.run.state + "`）"), "测试报告与运行终态不符");
        assert.ok(analysis.includes("单次结论：") && analysis.includes("（`" + readback.gate_decision.decision + "`）"), "分析报告与发布检查不符");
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
  } catch (error) {
    failure = error;
  }
  let pageCheck;
  try {
    pageCheck = await checkRunPage(project, result, { testReport: test, analysisReport: analysis });
  } catch (error) {
    pageCheck = {
      run_id: runId ?? null,
      local_run_id: result.local_run_id,
      scope: request.selection.kind === "all" ? "all" : "selected",
      status: "FAIL",
      failure: { step: "page-check", message: error.message || String(error) },
      viewport: null,
      browser_version: result.executor?.browser_version ?? null,
      files: [],
    };
    failure ??= error;
  }
  return { result, pageCheck, failure };
}

function pageFailure(pageCheck) {
  const detail = pageCheck.failure;
  return new Error(`页面核对失败（${detail?.step ?? "unknown"}）：${detail?.message ?? "未记录失败点"}`);
}

function printVerification(verification, outputDir) {
  console.log(`核对清单 ${path.join(outputDir, "verification.json")}`);
  const pages = verification.page_checks.filter((item) => item.status === "PASS").length;
  console.log(
    `覆盖：${verification.coverage.runs} 次运行，${verification.coverage.distinct_input_rows} 个不同输入行，${verification.coverage.trials} 次试验；封存结果 ${verification.sealed.status}；页面核对单列 ${pages}/${verification.page_checks.length}；完整度 ${verification.coverage.complete ? "完整" : "不完整"}`,
  );
  for (const run of verification.runs) {
    const viewport = run.viewport ? `${run.viewport.width}x${run.viewport.height}` : "未记录";
    const verified = run.trials.filter((trial) => trial.evidence_status === "verified").length;
    console.log(
      `  ${run.run_id} · ${run.local_run_id} · ${run.scope === "all" ? "全量" : "局部"} · ${run.system.id}/${run.build.version}/${run.task.suite_id}@${run.task.suite_version} · ${run.browser_version} · 视口 ${viewport} · 证据 ${verified}/${run.trials.length}`,
    );
  }
  const untested = Object.values(verification.dimensions).filter(
    (item) => item.status === "not_collected",
  );
  if (untested.length) {
    console.log(`未采集（不显示通过）：${untested.map((item) => item.label).join("、")}`);
  }
  for (const pageCheck of verification.page_checks) {
    if (pageCheck.status !== "PASS") {
      const failure = pageCheck.failure;
      console.log(
        `页面核对失败 ${pageCheck.run_id} ${failure?.step ?? "unknown"}：${failure?.message ?? "未记录失败点"}`,
      );
    }
  }
  if (verification.evidence.missing.length) {
    console.log(`缺证：${verification.evidence.missing.join("；")}`);
  }
}

function verificationFailure(verification) {
  const reasons = [];
  if (verification.sealed.status !== "PASS") reasons.push("封存结果不一致或未通过");
  if (!verification.coverage.complete) reasons.push("输入行覆盖不完整");
  if (verification.evidence.missing.length) {
    reasons.push(`缺证：${verification.evidence.missing.join("；")}`);
  } else if (verification.evidence.status !== "PASS") {
    reasons.push("本地证据未核对通过");
  }
  if (verification.page_checks.some((item) => item.status !== "PASS")) {
    reasons.push("页面核对未通过");
  }
  const checks = verification.runs.flatMap((run) =>
    run.checks.filter((check) => check.status !== "PASS"),
  );
  if (checks.length) {
    reasons.push(`核对失败：${checks.map((check) => check.id).join("、")}`);
  }
  return new Error(`核对清单未通过：${reasons.join("，") || "未知原因"}`);
}

function printUiReviews(reviews) {
  for (const { review, dir } of reviews) {
    console.log(review.summary_zh);
    console.log(`界面核对文件 ${path.join(dir, "ui-review.json")}`);
  }
}

export async function selfTest(project, build, { showLink = false } = {}) {
  const request = await prepareRegression(project, build);
  const results = [];
  const pageChecks = [];
  let failure = null;
  try {
    const full = await checkRegression(project, request, showLink);
    results.push(full.result);
    pageChecks.push(full.pageCheck);
    if (full.failure) throw full.failure;
    if (full.pageCheck.status !== "PASS") throw pageFailure(full.pageCheck);
    // Only create the additional partial run in a disposable instance.
    if (project.isolated) {
      const partial = await checkRegression(project, {
        ...request,
        idempotency_key: newSubmissionKey(),
        selection: { kind: "selected", pairs: [{ case_id: "catalog", row_id: "test_lens" }] },
      }, false);
      results.push(partial.result);
      pageChecks.push(partial.pageCheck);
      if (partial.failure) throw partial.failure;
      if (partial.pageCheck.status !== "PASS") throw pageFailure(partial.pageCheck);
    }
  } catch (error) {
    failure = error;
  }
  let verification = null;
  const uiReviews = [];
  if (results.length > 0) {
    verification = await verifySelftest({
      runDirs: results.map((result) => result.local_dir),
      pageChecks,
      outputDir: results[0].local_dir,
    });
    printVerification(verification, results[0].local_dir);
    for (const result of results) {
      const dir = result.local_dir;
      const observations = JSON.parse(
        await readFile(path.join(dir, "ui-observations.json"), "utf8"),
      );
      const review = await writeUiReview({
        verification,
        observations,
        outputPath: path.join(dir, "ui-review.json"),
      });
      uiReviews.push({ review, dir });
    }
    printUiReviews(uiReviews);
  }
  if (failure) throw failure;
  if (verification.status !== "PASS") throw verificationFailure(verification);
  const uiFailures = uiReviews.filter(({ review }) => review.dimensions.ui.status !== "PASS");
  if (uiFailures.length) {
    throw new Error(
      `界面判定未通过：${uiFailures
        .map(({ review }) => `${review.run_id} ${review.dimensions.ui.status}`)
        .join("，")}`,
    );
  }
  console.log("以上仅验证所列功能、界面与证据。真人理解、产品价值和模型探索未测。");
  return results[0];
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
