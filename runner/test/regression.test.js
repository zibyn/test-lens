import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import test from "node:test";

import { launchChromium } from "../lib/browser.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";
import { PlatformClient } from "../lib/platform.js";
import { PROJECT_ROOT, runRegression, validateRegressionRequest } from "../lib/regression.js";
import { startTestSite } from "../testsite/site.mjs";

const REGRESSION_BIN = path.join(import.meta.dirname, "support", "regression-process.mjs");

function runRegressionCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [REGRESSION_BIN, ...args], {
      cwd: PROJECT_ROOT,
      env: { ...process.env, ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => resolve({ code: null, stdout, stderr: `${stderr}${error.message}` }));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function countingRunFixture(t, { key = "submission-key-0001" } = {}) {
  const api = await startIsolatedPlatform({ label: "identity" });
  t.after(() => api.stop());
  const platform = new PlatformClient(api.baseUrl);
  await platform.createSystem({ id: task.system_id, name: "Test Lens" });
  await platform.createBuild(task.system_id, { build: task.build });
  const suiteSpec = {
    name: "执行身份回查",
    cases: [{
      id: pair.case_id,
      name: "被测构建号",
      rows: [{ id: pair.row_id, values: {} }],
      sources: { build: { name: "str" } },
      checks: [{ id: "name", actual: "facts.build.name", op: "eq", expected: task.build, block: true }],
    }],
  };
  await platform.saveSuiteVersion(task.suite_id, suiteSpec);
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const root = path.join(PROJECT_ROOT, "runner", ".runs");
  await mkdir(root, { recursive: true });
  const runRoot = await mkdtemp(path.join(root, "identity-"));
  t.after(() => rm(runRoot, { recursive: true, force: true }));
  const countLog = path.join(runRoot, "count.log");
  await writeFile(countLog, "");
  const script = path.join(runRoot, "counting.mjs");
  await writeFile(script, `import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(countLog)};
appendFileSync(log, "load\\n");
export default async function(ctx) {
  appendFileSync(log, "execute\\n");
  await new Promise((resolve) => setTimeout(resolve, 500));
  ctx.recordEvidence({ source: "build", facts: { name: ctx.build.build } });
}
`);
  const request = {
    version: 1,
    kind: "regression",
    idempotency_key: key,
    api_url: api.baseUrl,
    approved_task: task,
    selection: { kind: "all" },
    target: {
      url: `${site.origin}/`,
      authorized_origins: [site.origin],
      audit_origin: site.origin,
      reset_url: `${site.origin}/reset`,
      cleanup_url: `${site.origin}/cleanup`,
    },
    policy: { authorized_grants: [task.suite_id], budget: { max_steps: 30, max_duration_ms: 120_000 } },
    script: path.relative(PROJECT_ROOT, script),
  };
  const requestPath = path.join(runRoot, "request.json");
  await writeFile(requestPath, JSON.stringify(request, null, 2));
  const countLines = async () => {
    const text = await readFile(countLog, "utf8");
    return text.split("\n").filter(Boolean);
  };
  const spawnSubmission = (overrides = {}) => {
    const file = path.join(runRoot, `request-${overrides.name || "same"}.json`);
    const body = { ...request, ...overrides.request };
    return writeFile(file, JSON.stringify(body, null, 2)).then(() =>
      runRegressionCli(
        ["--request", file, "--api-url", overrides.apiUrl || api.baseUrl, "--json"],
        { TEST_LENS_RUN_ROOT: runRoot, ...overrides.env },
      ),
    );
  };
  return {
    api, platform, site, runRoot, countLog, script, request, requestPath, countLines,
    spawnSubmission, suiteSpec,
  };
}

async function submissionRecords(runRoot) {
  const dir = path.join(runRoot, "regressions", "submissions");
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  return Promise.all(names.map((name) => readFile(path.join(dir, name), "utf8")));
}

async function startApiProxy(t, targetBaseUrl) {
  const requests = [];
  let handler = () => "forward";
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    const entry = {
      method: req.method,
      path: req.url,
      headers: req.headers,
      rawBody,
      bodyText: rawBody.toString("utf8"),
      forwarded: false,
      action: null,
      upstreamStatus: null,
    };
    requests.push(entry);
    const action = (await handler(entry)) || "forward";
    entry.action = action;
    if (action === "drop-before") {
      req.socket.destroy();
      return;
    }
    const headers = {};
    for (const name of ["authorization", "content-type", "accept", "idempotency-key"]) {
      if (typeof req.headers[name] === "string") headers[name] = req.headers[name];
    }
    let upstream;
    try {
      upstream = await fetch(`${targetBaseUrl}${req.url}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : rawBody,
      });
    } catch (error) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ code: "PROXY_UPSTREAM_ERROR", message: error.message }));
      return;
    }
    entry.forwarded = true;
    entry.upstreamStatus = upstream.status;
    const buffer = Buffer.from(await upstream.arrayBuffer());
    if (action === "drop-after") {
      res.socket.destroy();
      return;
    }
    res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "application/json",
    });
    res.end(buffer);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    importRequests: () =>
      requests.filter((entry) => entry.method === "POST" && entry.path === "/api/v1/runs/import"),
    setHandler(fn) {
      handler = fn;
    },
  };
}

async function listPlatformRuns(platform) {
  const response = await platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] });
  return response.data;
}

test("并发提交同一文件只启动一轮", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t);
  const { platform, site, countLines } = fixture;
  const args = ["--request", fixture.requestPath, "--api-url", fixture.api.baseUrl, "--json"];
  const env = { TEST_LENS_RUN_ROOT: fixture.runRoot };
  const [first, second] = await Promise.all([
    runRegressionCli(args, env),
    runRegressionCli(args, env),
  ]);
  const lines = await countLines();
  const loads = lines.filter((line) => line === "load").length;
  const executions = lines.filter((line) => line === "execute").length;
  assert.equal(loads, 1, `顶层脚本加载应只发生 1 次，实际 ${loads} 次`);
  assert.equal(executions, 1, `脚本执行应只发生 1 次，实际 ${executions} 次`);
  assert.equal(site.resets.length, 1, `重置应只发生 1 次，实际 ${site.resets.length} 次`);
  assert.equal(site.cleanups.length, 1, `清理应只发生 1 次，实际 ${site.cleanups.length} 次`);
  const runs = await platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] });
  assert.equal(runs.data.total, 1, `正式运行应只有 1 个，实际 ${runs.data.total} 个`);
  const succeeded = [first, second].filter((child) => child.code === 0);
  assert.ok(succeeded.length >= 1, `至少一个进程应正常完成: ${JSON.stringify([first, second])}`);
  const results = succeeded.map((child) => JSON.parse(child.stdout));
  for (const result of results) {
    assert.equal(result.status, "completed");
    assert.equal(result.run_id, runs.data.items[0].id);
  }
  const failed = [first, second].filter((child) => child.code !== 0);
  for (const child of failed) {
    assert.match(`${child.stdout}${child.stderr}`, /仍在执行|未确认结束|同一提交/);
  }
});

test("同键同体返回已完成记录，同键不同目标、任务或参数在执行前拒绝", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "keyed-replay-0001" });
  const args = ["--request", fixture.requestPath, "--api-url", fixture.api.baseUrl, "--json"];
  const env = { TEST_LENS_RUN_ROOT: fixture.runRoot };
  const first = await runRegressionCli(args, env);
  assert.equal(first.code, 0, first.stderr || first.stdout);
  const firstResult = JSON.parse(first.stdout);
  const before = {
    lines: (await fixture.countLines()).length,
    resets: fixture.site.resets.length,
    cleanups: fixture.site.cleanups.length,
    runs: (await fixture.platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] })).data.total,
  };

  const replay = await runRegressionCli(args, env);
  assert.equal(replay.code, 0, replay.stderr || replay.stdout);
  const replayResult = JSON.parse(replay.stdout);
  assert.equal(replayResult.run_id, firstResult.run_id);
  assert.equal(replayResult.local_run_id, firstResult.local_run_id);
  assert.equal(replayResult.status, "completed");

  for (const conflict of [
    { name: "api", apiUrl: "http://127.0.0.1:1" },
    { name: "task", request: { approved_task: { ...task, suite_version: 2 } } },
    { name: "params", request: { approved_task: { ...task, repeats: 2 } } },
  ]) {
    const result = await fixture.spawnSubmission(conflict);
    assert.notEqual(result.code, 0, `同键不同请求应被拒绝: ${conflict.name}`);
    assert.match(`${result.stdout}${result.stderr}`, /不同的回归请求|目标 API|执行参数或任务/);
  }

  assert.equal((await fixture.countLines()).length, before.lines);
  assert.equal(fixture.site.resets.length, before.resets);
  assert.equal(fixture.site.cleanups.length, before.cleanups);
  assert.equal(
    (await fixture.platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] })).data.total,
    before.runs,
  );
});

test("同一提交执行期间再次调用明确说明仍在执行", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "running-submission-0001" });
  await writeFile(fixture.script, `import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(fixture.countLog)};
appendFileSync(log, "load\\n");
export default async function(ctx) {
  appendFileSync(log, "execute\\n");
  await new Promise((resolve) => setTimeout(resolve, 2500));
  ctx.recordEvidence({ source: "build", facts: { name: ctx.build.build } });
}
`);
  const firstPromise = fixture.spawnSubmission({ name: "in-progress" });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if ((await readFile(fixture.countLog, "utf8")).includes("execute")) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok((await readFile(fixture.countLog, "utf8")).includes("execute"), "首轮执行未开始");
  const second = await fixture.spawnSubmission({ name: "while-running" });
  assert.notEqual(second.code, 0);
  assert.match(`${second.stdout}${second.stderr}`, /仍在执行|尚未确认结束|未确认结束/);
  const first = await firstPromise;
  assert.equal(first.code, 0, first.stderr || first.stdout);
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1);
  assert.equal(lines.filter((line) => line === "execute").length, 1);
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(fixture.site.cleanups.length, 1);
  assert.equal(
    (await fixture.platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] })).data.total,
    1,
  );
});

test("平台已写入但响应丢失时重试只得到原运行", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "response-loss-0001" });
  const proxy = await startApiProxy(t, fixture.api.baseUrl);
  let importsSeen = 0;
  proxy.setHandler((entry) => {
    if (entry.method === "POST" && entry.path === "/api/v1/runs/import") {
      importsSeen += 1;
      return importsSeen === 1 ? "drop-after" : "forward";
    }
    return "forward";
  });
  const submit = (name = "loss", request = {}) =>
    fixture.spawnSubmission({ name, apiUrl: proxy.origin, request });

  const first = await submit();
  assert.notEqual(first.code, 0, "首次响应丢失时进程不应报告成功");
  const runsAfterFirst = await listPlatformRuns(fixture.platform);
  assert.equal(runsAfterFirst.total, 1, "隔离平台应已写入正式运行");
  const platformRunId = runsAfterFirst.items[0].id;
  const forwarded = proxy.importRequests();
  assert.equal(forwarded.length, 1);
  assert.equal(forwarded[0].forwarded, true);
  assert.equal(forwarded[0].action, "drop-after");

  const retry = await submit();
  assert.equal(retry.code, 0, retry.stderr || retry.stdout);
  const result = JSON.parse(retry.stdout);
  assert.equal(result.status, "completed");
  assert.equal(result.run_id, platformRunId);

  const imports = proxy.importRequests();
  assert.equal(imports.length, 2, "重试应只再发送一次导入请求");
  for (const entry of imports) {
    assert.equal(entry.headers["idempotency-key"], "response-loss-0001");
    assert.equal(entry.action === "drop-after" || entry.forwarded, true);
  }
  assert.equal(imports[1].action, "forward");
  assert.equal(imports[1].upstreamStatus, 202);
  assert.equal(imports[1].bodyText, imports[0].bodyText, "重试必须发送原始导入体");

  const body = JSON.parse(imports[0].bodyText);
  assert.deepEqual(JSON.parse(imports[1].bodyText), body);
  assert.equal(body.observations.length, result.reps.length);
  const observation = body.observations[0];
  assert.equal(observation.case_id, pair.case_id);
  assert.equal(observation.row_id, pair.row_id);
  assert.equal(observation.source_id, `browser-regression-${result.local_run_id}-rep-1`);
  const observedMs = observation.evidence[0].observed_at_ms;
  assert.ok(Number.isInteger(observedMs) && observedMs > 0);
  assert.deepEqual(result.import_payload.observations[0], observation);

  const readbackRun = await fixture.platform.getRun(platformRunId);
  assert.equal(readbackRun.id, platformRunId);
  const readbackTrials = await fixture.platform.listTrials(platformRunId);
  assert.equal(readbackTrials.items.length, 1);
  const readbackTrial = await fixture.platform.getTrial(readbackTrials.items[0].id);
  assert.equal(readbackTrial.evidence[0].observed_at_ms, observedMs, "恢复后应保留原始观测时间");
  assert.equal(readbackTrial.evidence[0].source, "build");
  assert.equal(result.platform_readback.run.id, platformRunId);
  assert.equal(result.platform_readback.trials[0].evidence[0].observed_at_ms, observedMs);
  assert.equal((await listPlatformRuns(fixture.platform)).total, 1, "重试不应创建第二个运行");

  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1, "恢复不应重新载入项目脚本");
  assert.equal(lines.filter((line) => line === "execute").length, 1, "恢复不应再次执行脚本");
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(fixture.site.cleanups.length, 1);

  const retest = await submit("retest", { idempotency_key: "response-loss-retest-0001" });
  assert.equal(retest.code, 0, retest.stderr || retest.stdout);
  const retestResult = JSON.parse(retest.stdout);
  assert.notEqual(retestResult.run_id, platformRunId, "换键重测应创建新的正式运行");
  const linesAfterRetest = await fixture.countLines();
  assert.equal(linesAfterRetest.filter((line) => line === "load").length, 2);
  assert.equal(linesAfterRetest.filter((line) => line === "execute").length, 2);
  assert.equal(fixture.site.resets.length, 2);
  assert.equal(fixture.site.cleanups.length, 2);
  assert.equal((await listPlatformRuns(fixture.platform)).total, 2);
});

test("相对或带尾斜杠的运行目录在响应丢失后可恢复原运行", { timeout: 120_000 }, async (t) => {
  for (const [label, key, toEnv] of [
    ["相对路径", "relative-run-root-0001", (root) => path.relative(PROJECT_ROOT, root)],
    ["尾斜杠路径", "trailing-run-root-0001", (root) => `${root}${path.sep}`],
  ]) {
    await t.test(label, async (st) => {
      const fixture = await countingRunFixture(st, { key });
      const proxy = await startApiProxy(st, fixture.api.baseUrl);
      let importsSeen = 0;
      proxy.setHandler((entry) => {
        if (entry.method === "POST" && entry.path === "/api/v1/runs/import") {
          importsSeen += 1;
          return importsSeen === 1 ? "drop-after" : "forward";
        }
        return "forward";
      });
      const runRootEnv = toEnv(fixture.runRoot);
      const submit = (name) => fixture.spawnSubmission({
        name, apiUrl: proxy.origin, env: { TEST_LENS_RUN_ROOT: runRootEnv },
      });

      const first = await submit("first");
      assert.notEqual(first.code, 0, "首次响应丢失时进程不应报告成功");
      const runsAfterFirst = await listPlatformRuns(fixture.platform);
      assert.equal(runsAfterFirst.total, 1, "隔离平台应已写入正式运行");

      const retry = await submit("retry");
      assert.equal(retry.code, 0, retry.stderr || retry.stdout);
      const result = JSON.parse(retry.stdout);
      assert.equal(result.status, "completed");
      assert.equal(result.run_id, runsAfterFirst.items[0].id);
      assert.equal((await listPlatformRuns(fixture.platform)).total, 1, "恢复不应创建第二个运行");
      const imports = proxy.importRequests();
      assert.equal(imports.length, 2, "恢复应只再发送一次导入请求");
      assert.equal(imports[1].bodyText, imports[0].bodyText, "恢复必须重送原始导入体");
      const lines = await fixture.countLines();
      assert.equal(lines.filter((line) => line === "load").length, 1, "恢复不应重新载入项目脚本");
      assert.equal(lines.filter((line) => line === "execute").length, 1, "恢复不应再次执行脚本");
    });
  }
});

test("提交前断网时保留完整原始载荷，恢复只重送原键原体", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "network-down-0001" });
  const proxy = await startApiProxy(t, fixture.api.baseUrl);
  let importsSeen = 0;
  proxy.setHandler((entry) => {
    if (entry.method === "POST" && entry.path === "/api/v1/runs/import") {
      importsSeen += 1;
      return importsSeen === 1 ? "drop-before" : "forward";
    }
    return "forward";
  });
  const submit = () => fixture.spawnSubmission({ name: "down", apiUrl: proxy.origin });

  const first = await submit();
  assert.notEqual(first.code, 0, "断网时进程不应报告成功");
  const blocked = proxy.importRequests();
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].action, "drop-before");
  assert.equal(blocked[0].forwarded, false);
  assert.equal((await listPlatformRuns(fixture.platform)).total, 0, "断网时平台不应收到提交");

  const regressionsDir = path.join(fixture.runRoot, "regressions");
  const runDirs = (await readdir(regressionsDir)).filter((name) => name !== "submissions");
  assert.equal(runDirs.length, 1);
  const storedPath = path.join(regressionsDir, runDirs[0], "result.json");
  const stored = JSON.parse(await readFile(storedPath, "utf8"));
  assert.equal(stored.import_idempotency_key, "network-down-0001");
  assert.equal(typeof stored.import_body, "string");
  assert.ok(stored.import_body.length > 0);
  assert.equal(stored.import_body_sha256.length, 64);
  assert.equal(stored.execution_status, "completed");
  assert.equal(stored.reps.length, 1);
  assert.equal(stored.reps[0].evidence[0].facts.name, task.build);
  assert.equal(stored.reps[0].cleanup.ok, true);
  assert.equal(stored.cleanup.ok, true);
  assert.equal(stored.import_payload.observations[0].source_id.includes(stored.local_run_id), true);
  assert.equal(stored.platform_readback, null);
  assert.equal(stored.run_id, null);

  const retry = await submit();
  assert.equal(retry.code, 0, retry.stderr || retry.stdout);
  const result = JSON.parse(retry.stdout);
  assert.equal(result.status, "completed");
  const runs = await listPlatformRuns(fixture.platform);
  assert.equal(runs.total, 1);
  assert.equal(result.run_id, runs.items[0].id);
  const imports = proxy.importRequests();
  assert.equal(imports.length, 2);
  assert.equal(imports[0].forwarded, false);
  assert.equal(imports[1].forwarded, true);
  assert.equal(imports[1].upstreamStatus, 202);
  assert.equal(imports[0].headers["idempotency-key"], "network-down-0001");
  assert.equal(imports[1].headers["idempotency-key"], "network-down-0001");
  assert.equal(imports[1].bodyText, imports[0].bodyText, "恢复必须重送原始导入体");
  assert.equal(imports[1].bodyText, stored.import_body);
  const body = JSON.parse(imports[1].bodyText);
  assert.equal(
    result.platform_readback.trials[0].evidence[0].observed_at_ms,
    body.observations[0].evidence[0].observed_at_ms,
  );
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1);
  assert.equal(lines.filter((line) => line === "execute").length, 1);
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(fixture.site.cleanups.length, 1);
});

test("取得正式编号后回读失败时只按原编号回读，不再重送导入", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "readback-fail-0001" });
  const proxy = await startApiProxy(t, fixture.api.baseUrl);
  let failedReport = false;
  proxy.setHandler((entry) => {
    if (
      !failedReport &&
      entry.method === "GET" &&
      /^\/api\/v1\/runs\/[^/]+\/reports\/test$/.test(entry.path)
    ) {
      failedReport = true;
      return "drop-before";
    }
    return "forward";
  });
  const submit = () => fixture.spawnSubmission({ name: "readback", apiUrl: proxy.origin });

  const first = await submit();
  assert.notEqual(first.code, 0, "回读失败时进程不应报告成功");
  const runs = await listPlatformRuns(fixture.platform);
  assert.equal(runs.total, 1);
  const runId = runs.items[0].id;
  const firstImports = proxy.importRequests();
  assert.equal(firstImports.length, 1);
  assert.equal(firstImports[0].upstreamStatus, 202);

  const [recordText] = await submissionRecords(fixture.runRoot);
  const record = JSON.parse(recordText);
  assert.equal(record.run_id, runId, "取得编号后应立即写入身份记录");
  const stored = JSON.parse(await readFile(path.join(record.local_dir, "result.json"), "utf8"));
  assert.equal(stored.run_id, runId, "取得编号后应立即写入结果文件");
  assert.equal(stored.platform_readback, null);
  assert.ok(stored.platform_error, "首次回读失败应被记录");

  const beforeRetry = proxy.requests.length;
  proxy.setHandler(() => "forward");
  const retry = await submit();
  assert.equal(retry.code, 0, retry.stderr || retry.stdout);
  const result = JSON.parse(retry.stdout);
  assert.equal(result.status, "completed");
  assert.equal(result.run_id, runId);
  assert.equal(result.platform_error, null);
  assert.equal(result.platform_readback.run.id, runId);
  assert.equal(result.platform_readback.gate_decision.decision, "CLEAR");
  assert.ok(result.platform_readback.reports.test.length > 0, "恢复后应能按原编号回读测试报告");
  assert.ok(result.platform_readback.reports.analysis.length > 0, "恢复后应能按原编号回读分析报告");
  assert.equal((await listPlatformRuns(fixture.platform)).total, 1);
  assert.equal(proxy.importRequests().length, 1, "已有正式编号时不得再次发送导入请求");

  const retryRequests = proxy.requests.slice(beforeRetry);
  assert.ok(retryRequests.length > 0);
  for (const entry of retryRequests) {
    assert.match(
      entry.path,
      new RegExp(`^/(api/v1/runs/${runId}|api/v1/trials/)`),
      `恢复回读只能按原编号请求，实际 ${entry.method} ${entry.path}`,
    );
  }
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1, "恢复不应重新载入项目脚本");
  assert.equal(lines.filter((line) => line === "execute").length, 1, "恢复不应再次执行脚本");
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(fixture.site.cleanups.length, 1);
});

test("脚本执行中强制终止且无完整载荷时重启报告执行效果待确认", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "killed-pending-0001" });
  await writeFile(fixture.script, `import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(fixture.countLog)};
appendFileSync(log, "load\\n");
export default async function(ctx) {
  appendFileSync(log, "execute\\n");
  await new Promise(() => {});
}
`);
  const requestFile = path.join(fixture.runRoot, "killed-request.json");
  await writeFile(requestFile, JSON.stringify(fixture.request, null, 2));
  const child = spawn(process.execPath, [
    REGRESSION_BIN, "--request", requestFile, "--api-url", fixture.api.baseUrl, "--json",
  ], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, TEST_LENS_RUN_ROOT: fixture.runRoot },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if ((await readFile(fixture.countLog, "utf8")).includes("execute")) break;
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const beforeKill = await readFile(fixture.countLog, "utf8");
  assert.ok(beforeKill.includes("execute"), "脚本执行未开始，无法模拟执行中终止");
  child.kill("SIGKILL");
  await once(child, "close");
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(fixture.site.cleanups.length, 0);

  const retry = await fixture.spawnSubmission({ name: "killed-retry" });
  assert.notEqual(retry.code, 0, "执行中终止后恢复不应报告成功");
  const output = `${retry.stdout}${retry.stderr}`;
  assert.match(output, /执行效果待确认/);
  assert.equal(output.includes("未创建"), false, "不得声明未创建正式运行");
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1, "不得自动重跑项目脚本");
  assert.equal(lines.filter((line) => line === "execute").length, 1, "不得再次执行脚本");
  assert.equal(fixture.site.resets.length, 1, "不得再次执行重置");
  assert.equal(fixture.site.cleanups.length, 0, "不得再次执行清理");
  assert.equal((await listPlatformRuns(fixture.platform)).total, 0);
});

test("恢复载荷损坏、不完整或身份冲突时停止并说明原因", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "broken-artifact-0001" });
  const proxy = await startApiProxy(t, fixture.api.baseUrl);
  let importsSeen = 0;
  proxy.setHandler((entry) => {
    if (entry.method === "POST" && entry.path === "/api/v1/runs/import") {
      importsSeen += 1;
      return importsSeen === 1 ? "drop-after" : "forward";
    }
    return "forward";
  });
  const submit = () => fixture.spawnSubmission({ name: "broken", apiUrl: proxy.origin });
  const first = await submit();
  assert.notEqual(first.code, 0);

  const dir = path.join(fixture.runRoot, "regressions", "submissions");
  const [recordName] = await readdir(dir);
  const recordPath = path.join(dir, recordName);
  const recordText = await readFile(recordPath, "utf8");
  const record = JSON.parse(recordText);
  const resultPath = path.join(record.local_dir, "result.json");
  const resultText = await readFile(resultPath, "utf8");
  const result = JSON.parse(resultText);
  const runsBefore = await listPlatformRuns(fixture.platform);
  assert.equal(runsBefore.total, 1);

  const expectStopped = async (mutate, pattern) => {
    const requestCount = proxy.requests.length;
    await mutate();
    const attempt = await submit();
    assert.notEqual(attempt.code, 0, "异常恢复文件应停止执行");
    assert.match(`${attempt.stdout}${attempt.stderr}`, pattern);
    assert.equal(proxy.requests.length, requestCount, "异常恢复文件不应发起平台请求");
    const lines = await fixture.countLines();
    assert.equal(lines.filter((line) => line === "load").length, 1);
    assert.equal(lines.filter((line) => line === "execute").length, 1);
    assert.equal(fixture.site.resets.length, 1);
    assert.equal(fixture.site.cleanups.length, 1);
  };

  await expectStopped(
    () => writeFile(resultPath, "{not valid json"),
    /结果记录损坏/,
  );
  await writeFile(resultPath, resultText);

  await expectStopped(
    async () => {
      const incomplete = { ...result };
      delete incomplete.import_body;
      await writeFile(resultPath, JSON.stringify(incomplete, null, 2));
    },
    /载荷不完整/,
  );
  await writeFile(resultPath, resultText);

  await expectStopped(
    async () => {
      const tampered = { ...result, import_body: `${result.import_body} ` };
      await writeFile(resultPath, JSON.stringify(tampered, null, 2));
    },
    /载荷不完整或已损坏/,
  );
  await writeFile(resultPath, resultText);

  await expectStopped(
    () => writeFile(recordPath, JSON.stringify({ ...record, import_idempotency_key: "other-key-0001" }, null, 2)),
    /身份记录与结果文件冲突/,
  );
  await writeFile(recordPath, recordText);

  const runs = await listPlatformRuns(fixture.platform);
  assert.equal(runs.total, 1);
  const recovered = await submit();
  assert.equal(recovered.code, 0, recovered.stderr || recovered.stdout);
  const recoveredResult = JSON.parse(recovered.stdout);
  assert.equal(recoveredResult.run_id, runs.items[0].id);
  assert.equal(recoveredResult.status, "completed");
  assert.equal(proxy.importRequests().length, 2);
});

test("并发重入恢复只得到原运行且不增加脚本动作", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "concurrent-recovery-0001" });
  const proxy = await startApiProxy(t, fixture.api.baseUrl);
  let importsSeen = 0;
  proxy.setHandler((entry) => {
    if (entry.method === "POST" && entry.path === "/api/v1/runs/import") {
      importsSeen += 1;
      return importsSeen === 1 ? "drop-after" : "forward";
    }
    return "forward";
  });
  const submit = () => fixture.spawnSubmission({ name: "concurrent", apiUrl: proxy.origin });
  const first = await submit();
  assert.notEqual(first.code, 0);
  const runs = await listPlatformRuns(fixture.platform);
  assert.equal(runs.total, 1);
  const runId = runs.items[0].id;

  proxy.setHandler(() => "forward");
  const [left, right] = await Promise.all([submit(), submit()]);
  assert.equal(left.code, 0, left.stderr || left.stdout);
  assert.equal(right.code, 0, right.stderr || right.stdout);
  const leftResult = JSON.parse(left.stdout);
  const rightResult = JSON.parse(right.stdout);
  assert.equal(leftResult.run_id, runId);
  assert.equal(rightResult.run_id, runId);
  assert.equal(leftResult.status, "completed");
  assert.equal(rightResult.status, "completed");
  assert.equal(leftResult.platform_readback.run.id, runId);
  assert.equal(rightResult.platform_readback.run.id, runId);

  const imports = proxy.importRequests();
  assert.ok(imports.length >= 2 && imports.length <= 3, `重入请求数异常: ${imports.length}`);
  for (const entry of imports) {
    assert.equal(entry.headers["idempotency-key"], "concurrent-recovery-0001");
    assert.equal(entry.bodyText, imports[0].bodyText);
  }
  assert.equal((await listPlatformRuns(fixture.platform)).total, 1);
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1, "并发恢复不应重新载入脚本");
  assert.equal(lines.filter((line) => line === "execute").length, 1, "并发恢复不应再次执行脚本");
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(fixture.site.cleanups.length, 1);
});

test("完整产物迁移到新目录后仍可按原键原体恢复", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "relocated-artifact-0001" });
  const proxy = await startApiProxy(t, fixture.api.baseUrl);
  let importsSeen = 0;
  proxy.setHandler((entry) => {
    if (entry.method === "POST" && entry.path === "/api/v1/runs/import") {
      importsSeen += 1;
      return importsSeen === 1 ? "drop-after" : "forward";
    }
    return "forward";
  });
  const first = await fixture.spawnSubmission({ name: "reloc-first", apiUrl: proxy.origin });
  assert.notEqual(first.code, 0);
  const runs = await listPlatformRuns(fixture.platform);
  assert.equal(runs.total, 1);
  const runId = runs.items[0].id;

  const oldRegressions = path.join(fixture.runRoot, "regressions");
  const newRoot = await mkdtemp(path.join(PROJECT_ROOT, "runner", ".runs", "recovered-"));
  t.after(() => rm(newRoot, { recursive: true, force: true }));
  await cp(oldRegressions, path.join(newRoot, "regressions"), { recursive: true });
  await rm(oldRegressions, { recursive: true, force: true });

  proxy.setHandler(() => "forward");
  const relocated = await fixture.spawnSubmission({
    name: "reloc-restore",
    apiUrl: proxy.origin,
    env: { TEST_LENS_RUN_ROOT: newRoot },
  });
  assert.equal(relocated.code, 0, relocated.stderr || relocated.stdout);
  const result = JSON.parse(relocated.stdout);
  assert.equal(result.run_id, runId);
  assert.equal(result.status, "completed");
  assert.equal(result.local_dir.startsWith(`${newRoot}${path.sep}`), true, result.local_dir);
  assert.equal(await readFile(path.join(result.local_dir, "result.json"), "utf8").then((text) => JSON.parse(text).run_id), runId);
  assert.equal(result.platform_readback.run.id, runId);
  const imports = proxy.importRequests();
  assert.equal(imports.length, 2);
  assert.equal(imports[1].bodyText, imports[0].bodyText);
  assert.equal(imports[1].headers["idempotency-key"], "relocated-artifact-0001");
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1);
  assert.equal(lines.filter((line) => line === "execute").length, 1);
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(fixture.site.cleanups.length, 1);

  const replay = await fixture.spawnSubmission({
    name: "reloc-replay",
    apiUrl: proxy.origin,
    env: { TEST_LENS_RUN_ROOT: newRoot },
  });
  assert.equal(replay.code, 0, replay.stderr || replay.stdout);
  const replayResult = JSON.parse(replay.stdout);
  assert.equal(replayResult.run_id, runId);
  assert.equal(replayResult.local_dir, result.local_dir);
  assert.equal(proxy.importRequests().length, 2, "已完成产物重放不应再次导入");
  assert.equal((await fixture.countLines()).length, lines.length, "已完成产物重放不应再次执行脚本");
});

test("恢复后原脚本失败、清理失败和局部范围语义不变", { timeout: 180_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "semantics-0001" });
  const proxy = await startApiProxy(t, fixture.api.baseUrl);
  const lostKeys = new Set();
  proxy.setHandler((entry) => {
    if (entry.method === "POST" && entry.path === "/api/v1/runs/import") {
      const key = entry.headers["idempotency-key"];
      if (!lostKeys.has(key)) {
        lostKeys.add(key);
        return "drop-after";
      }
    }
    return "forward";
  });
  const failingScript = path.join(fixture.runRoot, "failing.mjs");
  await writeFile(failingScript, `import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(fixture.countLog)};
appendFileSync(log, "fail-load\\n");
export default async function(ctx) {
  appendFileSync(log, "fail-execute\\n");
  ctx.recordEvidence({ source: "build", facts: { name: ctx.build.build } });
  throw new Error("synthetic script failure");
}
`);
  const runRecovered = async (name, request, expectedCode) => {
    const first = await fixture.spawnSubmission({ name, apiUrl: proxy.origin, request });
    assert.notEqual(first.code, 0, `${name} 首次响应丢失应非零退出`);
    const countsBefore = {
      lines: await fixture.countLines(),
      resets: fixture.site.resets.length,
      cleanups: fixture.site.cleanups.length,
    };
    const retry = await fixture.spawnSubmission({ name, apiUrl: proxy.origin, request });
    assert.equal(retry.code, expectedCode, retry.stderr || retry.stdout);
    assert.deepEqual(await fixture.countLines(), countsBefore.lines, `${name} 恢复不应再次执行脚本`);
    assert.equal(fixture.site.resets.length, countsBefore.resets, `${name} 恢复不应再次重置`);
    assert.equal(fixture.site.cleanups.length, countsBefore.cleanups, `${name} 恢复不应再次清理`);
    return JSON.parse(retry.stdout);
  };
  const keyFor = (result) => result.import_idempotency_key;
  const importBodies = (result) => {
    const key = keyFor(result);
    return proxy.importRequests()
      .filter((entry) => entry.headers["idempotency-key"] === key)
      .map((entry) => entry.bodyText);
  };

  const failed = await runRecovered("script-fail", {
    idempotency_key: "semantics-script-fail-0001",
    script: path.relative(PROJECT_ROOT, failingScript),
  }, 1);
  assert.equal(failed.status, "error");
  assert.equal(failed.stop_reason, "EXECUTION_ERROR");
  assert.equal(failed.reps[0].status, "error");
  assert.match(failed.reps[0].error.message, /synthetic script failure/);
  assert.equal(failed.reps[0].cleanup.attempted, true);
  assert.equal(failed.platform_error, null);
  assert.equal(failed.platform_readback.run.id, failed.run_id);
  const failedBodies = importBodies(failed);
  assert.equal(failedBodies.length, 2);
  assert.equal(failedBodies[0], failedBodies[1]);
  assert.equal(JSON.parse(failedBodies[0]).observations[0].execution_failed, true);

  const cleanupFailed = await runRecovered("cleanup-fail", {
    idempotency_key: "semantics-cleanup-fail-0001",
    target: {
      ...fixture.request.target,
      cleanup_url: `${fixture.site.origin}/cleanup?fail=503`,
    },
  }, 1);
  assert.equal(cleanupFailed.status, "cleanup_failed");
  assert.equal(cleanupFailed.stop_reason, "CLEANUP_FAILED");
  assert.equal(cleanupFailed.cleanup.ok, false);
  assert.equal(cleanupFailed.cleanup.failures.length, 1);
  assert.equal(cleanupFailed.reps[0].cleanup.status, 503);
  assert.equal(cleanupFailed.platform_error, null);
  assert.equal(cleanupFailed.platform_readback.run.id, cleanupFailed.run_id);
  const cleanupBodies = importBodies(cleanupFailed);
  assert.equal(cleanupBodies.length, 2);
  assert.equal(cleanupBodies[0], cleanupBodies[1]);
  assert.equal(JSON.parse(cleanupBodies[0]).observations[0].execution_failed, false);

  const partial = await runRecovered("partial", {
    idempotency_key: "semantics-partial-0001",
    selection: { kind: "selected", pairs: [pair] },
  }, 0);
  assert.equal(partial.status, "completed");
  assert.deepEqual(partial.selection, { kind: "selected", pairs: [pair] });
  assert.deepEqual(partial.platform_readback.run.selection, { kind: "selected", pairs: [pair] });
  assert.equal(partial.platform_error, null);
  const partialBodies = importBodies(partial);
  assert.equal(partialBodies.length, 2);
  assert.equal(partialBodies[0], partialBodies[1]);
  assert.deepEqual(JSON.parse(partialBodies[0]).selection, { kind: "selected", pairs: [pair] });

  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 2);
  assert.equal(lines.filter((line) => line === "execute").length, 2);
  assert.equal(lines.filter((line) => line === "fail-load").length, 1);
  assert.equal(lines.filter((line) => line === "fail-execute").length, 1);
  assert.equal(fixture.site.resets.length, 3);
  assert.equal(fixture.site.cleanups.length, 3);
  const runs = await listPlatformRuns(fixture.platform);
  assert.equal(runs.total, 3);
  assert.equal(new Set([failed.run_id, cleanupFailed.run_id, partial.run_id]).size, 3);
});

test("请求身份记录不包含明文凭据", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "credential-content-0001" });
  const secret = "plain-secret-pw";
  const target = fixture.request.target;
  const { host } = new URL(target.url);
  const result = await fixture.spawnSubmission({
    name: "credentials",
    env: { TEST_LENS_CLI_TOKEN: "cli-token-secret-value" },
    request: {
      target: {
        ...target,
        url: `http://alice:${secret}@${host}/`,
      },
    },
  });
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const records = await submissionRecords(fixture.runRoot);
  assert.ok(records.length > 0);
  const parsed = JSON.parse(result.stdout);
  const storedResult = await readFile(path.join(parsed.local_dir, "result.json"), "utf8");
  for (const text of [...records, storedResult]) {
    assert.equal(text.includes(secret), false, "恢复文件泄露了明文密码");
    assert.equal(text.includes("alice:"), false, "恢复文件泄露了账号信息");
    assert.equal(text.includes("cli-token-secret-value"), false, "恢复文件泄露了 CLI 令牌");
  }
  assert.equal(storedResult.includes("plain-secret-pw"), false);
});

test("无键旧请求首次建身份后不静默重跑，不同版本、重复和新键重测各自执行", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: null });
  const legacy = (overrides = {}) => fixture.spawnSubmission({
    ...overrides,
    request: { idempotency_key: undefined, ...(overrides.request || {}) },
  });
  const legacyPath = path.join(fixture.runRoot, "legacy-request.json");
  const legacyRequest = { ...fixture.request };
  delete legacyRequest.idempotency_key;
  await writeFile(legacyPath, JSON.stringify(legacyRequest, null, 2));
  const legacyArgs = [
    "--request", legacyPath, "--api-url", fixture.api.baseUrl, "--json",
  ];
  const legacyEnv = { TEST_LENS_RUN_ROOT: fixture.runRoot };
  const first = await runRegressionCli(legacyArgs, legacyEnv);
  assert.equal(first.code, 0, first.stderr || first.stdout);
  const firstResult = JSON.parse(first.stdout);
  const records = await submissionRecords(fixture.runRoot);
  assert.equal(records.length, 1);
  const record = JSON.parse(records[0]);
  assert.equal(record.key_source, "legacy-content");
  assert.equal(record.submission_key, null);
  assert.equal(record.state, "finished");
  assert.equal(record.run_id, firstResult.run_id);

  const repeat = await runRegressionCli(legacyArgs, legacyEnv);
  assert.notEqual(repeat.code, 0, "同一无键旧请求不应静默执行第二次");
  assert.match(`${repeat.stdout}${repeat.stderr}`, /idempotency_key|重新导出/);
  const replicated = await fixture.countLines();
  assert.equal(replicated.filter((line) => line === "load").length, 1);
  assert.equal(replicated.filter((line) => line === "execute").length, 1);
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(
    (await fixture.platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] })).data.total,
    1,
  );

  await fixture.platform.saveSuiteVersion(task.suite_id, fixture.suiteSpec, 1);
  const version2 = await legacy({
    name: "legacy-v2",
    request: { approved_task: { ...task, suite_version: 2 } },
  });
  assert.equal(version2.code, 0, version2.stderr || version2.stdout);
  const repeats = await legacy({
    name: "legacy-repeats",
    request: { approved_task: { ...task, repeats: 2 } },
  });
  assert.equal(repeats.code, 0, repeats.stderr || repeats.stdout);
  assert.equal(JSON.parse(repeats.stdout).reps.length, 2);

  const retest = await fixture.spawnSubmission({
    name: "intentional-retest",
    request: { idempotency_key: "intentional-retest-0001" },
  });
  assert.equal(retest.code, 0, retest.stderr || retest.stdout);
  const retestResult = JSON.parse(retest.stdout);
  assert.notEqual(retestResult.run_id, firstResult.run_id);
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 4);
  assert.equal(lines.filter((line) => line === "execute").length, 5);
  assert.equal(fixture.site.resets.length, 5);
  assert.equal(fixture.site.cleanups.length, 5);
  assert.equal(
    (await fixture.platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] })).data.total,
    4,
  );
});

test("无键旧请求响应丢失后按原体恢复，完成后仍要求新键重测", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: null });
  const proxy = await startApiProxy(t, fixture.api.baseUrl);
  let importsSeen = 0;
  proxy.setHandler((entry) => {
    if (entry.method === "POST" && entry.path === "/api/v1/runs/import") {
      importsSeen += 1;
      return importsSeen === 1 ? "drop-after" : "forward";
    }
    return "forward";
  });
  const submit = () => fixture.spawnSubmission({
    name: "legacy-loss",
    apiUrl: proxy.origin,
    request: { idempotency_key: undefined },
  });
  const first = await submit();
  assert.notEqual(first.code, 0);
  const runs = await listPlatformRuns(fixture.platform);
  assert.equal(runs.total, 1);
  const retry = await submit();
  assert.equal(retry.code, 0, retry.stderr || retry.stdout);
  const result = JSON.parse(retry.stdout);
  assert.equal(result.run_id, runs.items[0].id);
  assert.equal(result.status, "completed");
  const imports = proxy.importRequests();
  assert.equal(imports.length, 2);
  assert.equal(imports[0].bodyText, imports[1].bodyText);
  assert.equal(imports[0].headers["idempotency-key"], imports[1].headers["idempotency-key"]);
  assert.match(imports[0].headers["idempotency-key"], /^browser-regression-/);
  const again = await submit();
  assert.notEqual(again.code, 0);
  assert.match(`${again.stdout}${again.stderr}`, /idempotency_key|重新导出/);
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1);
  assert.equal(lines.filter((line) => line === "execute").length, 1);
  assert.equal((await listPlatformRuns(fixture.platform)).total, 1);
});

test("崩溃留下的未决身份禁止按经过时间自动解锁重跑", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "crash-identity-0001" });
  await writeFile(fixture.script, `import { appendFileSync } from "node:fs";
const log = ${JSON.stringify(fixture.countLog)};
appendFileSync(log, "load\\n");
export default async function(ctx) {
  appendFileSync(log, "execute\\n");
  await new Promise(() => {});
}
`);
  const requestFile = path.join(fixture.runRoot, "crash-request.json");
  await writeFile(requestFile, JSON.stringify(fixture.request, null, 2));
  const child = spawn(process.execPath, [
    REGRESSION_BIN, "--request", requestFile, "--api-url", fixture.api.baseUrl, "--json",
  ], {
    cwd: PROJECT_ROOT,
    env: { ...process.env, TEST_LENS_RUN_ROOT: fixture.runRoot },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const deadline = Date.now() + 30_000;
  let loaded = false;
  while (Date.now() < deadline) {
    if ((await readFile(fixture.countLog, "utf8")).includes("load")) {
      loaded = true;
      break;
    }
    if (child.exitCode !== null) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill("SIGKILL");
  await once(child, "close");
  assert.ok(loaded, "脚本加载未开始，无法模拟崩溃");

  const dir = path.join(fixture.runRoot, "regressions", "submissions");
  const [name] = await readdir(dir);
  const recordPath = path.join(dir, name);
  const record = JSON.parse(await readFile(recordPath, "utf8"));
  assert.equal(record.state, "started");
  record.started_ms = 1;
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`);

  const retry = await fixture.spawnSubmission({ name: "crash-retry" });
  assert.notEqual(retry.code, 0, "未决身份不应被自动解锁重跑");
  assert.match(`${retry.stdout}${retry.stderr}`, /仍在执行|尚未确认结束|未确认结束/);
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1);
  assert.equal(lines.filter((line) => line === "execute").length, 0);
  assert.equal(fixture.site.resets.length, 0);
  assert.equal(fixture.site.cleanups.length, 0);
  assert.equal(
    (await fixture.platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] })).data.total,
    0,
  );
});

test("执行前正常校验或任务解析失败可用同一键纠正后执行", { timeout: 120_000 }, async (t) => {
  const fixture = await countingRunFixture(t, { key: "correction-key-0001" });
  const invalidScript = await fixture.spawnSubmission({
    name: "invalid-script",
    request: { script: "runner/test/missing-script.mjs" },
  });
  assert.notEqual(invalidScript.code, 0);
  assert.equal((await submissionRecords(fixture.runRoot)).length, 0);

  const missingVersion = await fixture.spawnSubmission({
    name: "missing-version",
    request: { approved_task: { ...task, suite_version: 9 } },
  });
  assert.notEqual(missingVersion.code, 0);
  assert.equal((await submissionRecords(fixture.runRoot)).length, 0);
  assert.equal((await fixture.countLines()).length, 0);
  assert.equal(fixture.site.resets.length, 0);
  assert.equal(
    (await fixture.platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] })).data.total,
    0,
  );

  const corrected = await fixture.spawnSubmission({ name: "corrected" });
  assert.equal(corrected.code, 0, corrected.stderr || corrected.stdout);
  assert.equal(JSON.parse(corrected.stdout).status, "completed");
  const lines = await fixture.countLines();
  assert.equal(lines.filter((line) => line === "load").length, 1);
  assert.equal(lines.filter((line) => line === "execute").length, 1);
  assert.equal(fixture.site.resets.length, 1);
  assert.equal(fixture.site.cleanups.length, 1);
  assert.equal(
    (await fixture.platform.request("GET", "/api/v1/runs?limit=100", { expect: [200] })).data.total,
    1,
  );
});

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
