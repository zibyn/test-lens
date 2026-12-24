#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { serveFrontend } from "../../frontend/tests/serve.mjs";
import { prepareRegression } from "../../selftest/run.mjs";
import suite from "../../selftest/suite.json" with { type: "json" };
import { launchChromium } from "../lib/browser.js";
import { loadHistorySamples } from "../lib/history-samples.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";
import { PlatformClient } from "../lib/platform.js";
import { runRegression } from "../lib/regression.js";

const RUNNER_DIR = path.resolve(import.meta.dirname, "..");
const COMPARE_BIN = path.join(RUNNER_DIR, "bin", "compare.js");
const checks = [];

async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    checks.push({ name, status: "passed", detail });
    console.log(`[通过] ${name}${detail ? `：${detail}` : ""}`);
  } catch (error) {
    checks.push({ name, status: "failed", detail: error.message });
    console.log(`[失败] ${name}：${error.message}`);
  }
}

function runCompare(args) {
  const result = spawnSync(process.execPath, [COMPARE_BIN, ...args, "--json"], {
    cwd: RUNNER_DIR,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) {
    return { status: null, stdout: result.stdout || "", stderr: result.stderr || "", json: null, error: result.error.message };
  }
  let json = null;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    json = null;
  }
  return {
    status: result.status,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    json,
    error: null,
  };
}

async function main() {
  const instance = await startIsolatedPlatform({
    label: "decision",
    env: {
      ...process.env,
      BROWSER_TARGETS: "[]",
      HOSTED_BROWSER_ENABLED: "false",
      EXPLORATION_MODEL_BASE_URL: "",
      EXPLORATION_MODEL_NAME: "",
      EXPLORATION_MODEL_API_KEY: "",
      TEST_LENS_MODEL_COMMAND: "",
      TEST_LENS_WORKER_LOOP: "",
    },
  });
  try {
    const { baseUrl } = instance;
    const platform = new PlatformClient(baseUrl);
    const systemId = "test-lens";
    const catalog = suite.cases.find((item) => item.id === "catalog");
    const pair = { case_id: catalog.id, row_id: catalog.rows[0].id };
    const decisionSuite = { name: "系统与构建对比", cases: [catalog] };
    await platform.createSystem({ id: systemId, name: "Test Lens" });
    const builds = {};
    for (const build of ["v1", "v2", "v3"]) {
      const created = await platform.createBuild(systemId, { build });
      assert.equal(created.status, 201);
      builds[build] = created.data.id;
    }
    await platform.saveSuiteVersion("decision", decisionSuite);

    async function importRun({
      build, label, repeats = 5, suiteVersion = 1, selection = { kind: "all" },
      renamed = [], missingName = [], missingBuild = [],
    }) {
      const observations = [];
      for (let rep = 1; rep <= repeats; rep++) {
        const name = renamed.includes(rep) ? "Test Lens Preview" : "Test Lens";
        await platform.request("PATCH", `/api/v1/systems/${systemId}`, { body: { name } });
        const system = await platform.getSystem(systemId);
        const history = await platform.listBuilds(systemId);
        const item = history.items.find((entry) => entry.id === builds[build]);
        const evidence = [];
        if (!missingName.includes(rep)) {
          evidence.push({
            source: "system", step: 1, object: system.data.id, observed_at_ms: Date.now(),
            facts: { name: system.data.name },
          });
        }
        if (!missingBuild.includes(rep)) {
          evidence.push({
            source: "build", step: 2, object: item.system_id, observed_at_ms: Date.now(),
            facts: { id: item.id, version: item.build, matches: item.build === build },
          });
        }
        observations.push({ ...pair, rep, evidence });
      }
      return platform.importRun({
        system_id: systemId,
        build_id: builds[build],
        suite: { id: "decision", version: suiteVersion },
        repeats,
        selection,
        source_label: label,
        observations,
      }, `decision-import-${label}`);
    }

    const baselineBlocked = await importRun({ build: "v1", label: "baseline", renamed: [5] });
    const candidateOnePass = await importRun({ build: "v2", label: "changed", renamed: [2, 3, 4, 5] });
    const fixed = await importRun({ build: "v3", label: "fixed" });
    const unknownRun = await importRun({ build: "v2", label: "unknown", missingName: [1] });
    const mixedRun = await importRun({ build: "v2", label: "mixed", renamed: [1], missingName: [2] });
    const partialPass = await importRun({
      build: "v3", label: "partial", selection: { kind: "selected", pairs: [pair] },
    });
    const shorter = await importRun({ build: "v2", label: "shorter", repeats: 3 });
    await platform.saveSuiteVersion("decision", { ...decisionSuite, name: "系统与构建对比 v2" }, 1);
    const otherVersion = await importRun({ build: "v2", label: "version2", suiteVersion: 2 });

    await checkAsync("退出码 0：修复版对照基线可放行", async () => {
      const result = runCompare([
        "--run",
        fixed.id,
        "--baseline",
        baselineBlocked.id,
        "--api-url",
        baseUrl,
      ]);
      assert(result.error === null, `子进程错误: ${result.error}`);
      assert(result.status === 0, `期望退出码 0，实际 ${result.status}: ${result.stdout} ${result.stderr}`);
      assert(result.json, "未输出机器可读 JSON");
      assert(result.json.exit_code === 0, "JSON exit_code 不为 0");
      assert(result.json.sealed_decision === "CLEAR", "候选封存结论应为 CLEAR");
      assert(result.json.comparison_decision === "CLEAR", "对比结论应为 CLEAR");
      assert(!result.stdout.includes("已解决"), "无验证修复时不应输出“已解决”");
      const evidence = result.json.comparison?.rule_evidence || [];
      assert(
        evidence.some(
          (entry) =>
            entry.side === "baseline" &&
            entry.check_id === "system_name" &&
            entry.case_id === pair.case_id &&
            entry.row_id === pair.row_id &&
            entry.trial_id &&
            (entry.sources || []).includes("system"),
        ),
        "摘要缺少规则/样本/试验/来源定位",
      );
      assert(
        result.json.comparison?.changes?.[0]?.before_counts?.passed === 4 &&
          result.json.comparison?.changes?.[0]?.after_counts?.passed === 5,
        "修复版逐行计数变化不符",
      );
      const cleanCompare = runCompare([
        "--run",
        baselineBlocked.id,
        "--baseline",
        baselineBlocked.id,
        "--api-url",
        baseUrl,
      ]);
      assert(cleanCompare.status === 2, "对比自身应作为条件不足返回 2");
      return `基线 ${baselineBlocked.id.slice(0, 8)} 4/5 → 修复版 ${fixed.id.slice(0, 8)} 5/5`;
    });

    await checkAsync("退出码 1：候选明确阻断且显示 4/5 → 1/5", async () => {
      const result = runCompare([
        "--run",
        candidateOnePass.id,
        "--baseline",
        baselineBlocked.id,
        "--api-url",
        baseUrl,
      ]);
      assert(result.status === 1, `期望退出码 1，实际 ${result.status}: ${result.stdout} ${result.stderr}`);
      assert(result.json && result.json.exit_code === 1, "JSON exit_code 不为 1");
      assert(result.json.comparison_decision === "BLOCKED", "候选阻断时对比结论应为 BLOCKED");
      assert(result.json.summary_zh.includes("4/5"), "摘要未显示基线 4/5");
      assert(result.json.summary_zh.includes("1/5"), "摘要未显示候选 1/5");
      assert(result.json.summary_zh.includes("失败 1") && result.json.summary_zh.includes("失败 4"), "摘要未另列失败次数");
      assert(result.json.summary_zh.includes("无法判定 0"), "摘要未另列无法判定次数");
      return "候选 1/5 对照基线 4/5 显示阻断";
    });

    await checkAsync("退出码 2：缺证不得计为通过", async () => {
      const result = runCompare(["--run", unknownRun.id, "--baseline", baselineBlocked.id, "--api-url", baseUrl]);
      assert(result.status === 2, `期望退出码 2，实际 ${result.status}: ${result.stdout} ${result.stderr}`);
      assert(result.json && result.json.exit_code === 2, "JSON exit_code 不为 2");
      assert(result.json.comparison_decision === "INCOMPLETE", "缺证时对比结论应为 INCOMPLETE");
      assert(
        (result.json.comparison?.rule_evidence || []).some(
          (entry) => entry.side === "candidate" && entry.status === "UNKNOWN" && entry.check_id === "system_name",
        ),
        "缺证摘要未定位到检查项",
      );
      return "未知试验保留为 UNKNOWN";
    });

    await checkAsync("基线同次试验既失败又缺证时，候选全通过仍不可放行", async () => {
      const baseline = await importRun({
        build: "v1", label: "incomplete-baseline", renamed: [1], missingBuild: [1],
      });
      const result = runCompare(["--run", fixed.id, "--baseline", baseline.id, "--api-url", baseUrl]);
      assert(result.status === 2, `基线缺证应返回 2，实际 ${result.status}`);
      assert(result.json.sealed_decision === "CLEAR", "候选单次封存结论应为 CLEAR");
      assert(result.json.comparison_decision === "INCOMPLETE", "基线缺证必须阻止放行");
      assert(result.json.summary_zh.includes("对照运行存在缺证"), "摘要应指出对照运行缺证");
      return "候选 CLEAR，基线存在缺证，对比 INCOMPLETE";
    });

    await checkAsync("混合情形先列关键阻断再列缺证缺口", async () => {
      const result = runCompare(["--run", mixedRun.id, "--baseline", baselineBlocked.id, "--api-url", baseUrl]);
      assert(result.status === 1, `混合阻断应返回 1，实际 ${result.status}`);
      assert(result.json && result.json.comparison_decision === "BLOCKED", "混合情形应保留阻断优先级");
      const summary = result.json.summary_zh;
      const blockingIndex = summary.indexOf("关键项阻断");
      const gapIndex = summary.indexOf("缺证");
      assert(blockingIndex >= 0 && gapIndex >= 0 && blockingIndex < gapIndex, "摘要未先列关键阻断再列缺口");
      return "阻断优先并保留缺口说明";
    });

    await checkAsync("局部复测通过不能放行全量", async () => {
      const result = runCompare(["--run", partialPass.id, "--baseline", baselineBlocked.id, "--api-url", baseUrl]);
      assert(result.status === 2, `局部复测应返回 2，实际 ${result.status}: ${result.stdout}`);
      assert(result.json && result.json.sealed_decision === "CLEAR", "候选封存结论应为 CLEAR");
      assert(result.json.comparison_decision === "INCOMPLETE", "局部范围对比结论不得为 CLEAR");
      assert(result.json.summary_zh.includes("局部"), "摘要未提示局部范围");
      return "封存 CLEAR 与对比 INCOMPLETE 分开呈现";
    });

    await checkAsync("不可比条件解释原因并返回 2", async () => {
      const repeats = runCompare(["--run", shorter.id, "--baseline", baselineBlocked.id, "--api-url", baseUrl]);
      assert(repeats.status === 2, `重复数不兼容应返回 2，实际 ${repeats.status}`);
      assert(repeats.json && repeats.json.error, "不可比响应缺少机器可读错误");
      assert(repeats.json.error.message.includes("重复次数"), "重复次数不兼容未解释原因");
      const version = runCompare(["--run", otherVersion.id, "--baseline", baselineBlocked.id, "--api-url", baseUrl]);
      assert(version.status === 2, `测试集版本不兼容应返回 2，实际 ${version.status}`);
      assert(version.json && version.json.error.message.includes("测试集版本"), "测试集版本不兼容未解释原因");
      return "重复次数与测试集版本不兼容均解释原因";
    });

    await checkAsync("浏览器全量自测可放行，单行复测不可替代全量", async () => {
      await using resources = new AsyncDisposableStack();
      const server = await serveFrontend(baseUrl);
      resources.defer(() => server.close());
      const { browser } = await launchChromium();
      resources.defer(() => browser.close());
      const project = { platform, browser, origin: new URL(server.resolvedUrls.local[0]).origin };
      const baseline = await runRegression(await prepareRegression(project, "v1"), project);
      const request = await prepareRegression(project, "v2");
      const candidate = await runRegression(request, project);
      for (const result of [baseline, candidate]) {
        assert.equal(result.status, "completed", result.platform_error || result.reps.find((r) => r.error)?.error.message);
        assert.equal(result.platform_readback.run.selection.kind, "all");
      }
      const compare = (id) => runCompare([
        "--run", id, "--baseline", baseline.run_id, "--api-url", baseUrl,
      ]);
      const full = compare(candidate.run_id);
      assert.equal(full.status, 0, full.stdout || full.stderr);
      assert.equal(full.json.sealed_decision, "CLEAR");
      assert.equal(full.json.comparison_decision, "CLEAR");
      const retest = await runRegression({
        ...request, selection: { kind: "selected", pairs: [pair] },
      }, project);
      assert.equal(retest.status, "completed");
      assert.equal(retest.reps.length, 1);
      const partial = compare(retest.run_id);
      assert.equal(partial.status, 2);
      assert.equal(partial.json.error?.code, "BASIS_MISMATCH");
      assert.match(partial.json.error.message, /样例/);
      return `对照运行 ${baseline.run_id}，候选 ${candidate.run_id}，全量 CLEAR，单行与全量的样例范围不同`;
    });

    await checkAsync("探索记录不能作为发布依据", async () => {
      const exploration = await loadHistorySamples({
        databaseUrl: instance.databaseUrl,
        url: baseUrl + "/docs",
        goal: "查看系统登记接口",
        stop_reason: "goal_reached",
        steps: [],
        missing_evidence: [],
      });
      const result = runCompare([
        "--run",
        exploration.exploration_id,
        "--baseline",
        baselineBlocked.id,
        "--api-url",
        baseUrl,
      ]);
      assert(result.status === 2, `探索记录应返回 2，实际 ${result.status}`);
      assert(result.json && result.json.summary_zh.includes("探索"), "摘要未说明探索记录不能作为发布依据");
      return `探索 ${exploration.exploration_id} 被拒绝为发布依据`;
    });

  } finally {
    const cleanup = await instance.stop();
    assert.ok(cleanup.db_dropped && cleanup.server_stopped, cleanup.error || "隔离实例清理失败");
    console.log("[通过] 临时服务与数据库已清理");
  }

  const failed = checks.filter((item) => item.status === "failed");
  if (failed.length > 0 || checks.length === 0) {
    console.error(`结论：失败（${failed.length} 项失败）`);
    process.exit(1);
  }
  console.log(`结论：全部通过（${checks.length} 项）`);
}

main().catch((error) => {
  console.error(`决策验收异常: ${error.message}`);
  process.exit(1);
});
