#!/usr/bin/env node
// Independent-process verification of the comparison API and CI decision CLI:
// exit statuses 0/1/2, sealed vs comparison conclusions, partial reruns,
// incompatible conditions, exploration rejection and evidence locations.
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startDemoStack } from "../../examples/demo-site/server.js";
import { runBuildCheck } from "../../examples/second-project/build-check.js";
import { launchChromium } from "../lib/browser.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";
import { runRegression } from "../lib/regression.js";

const RUNNER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT_DIR = path.resolve(RUNNER_DIR, "..");
const COMPARE_BIN = path.join(RUNNER_DIR, "bin", "compare.js");
const checks = [];

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function check(name, fn) {
  try {
    const detail = fn();
    checks.push({ name, status: "passed", detail });
    console.log(`[通过] ${name}${detail ? `：${detail}` : ""}`);
  } catch (error) {
    checks.push({ name, status: "failed", detail: error.message });
    console.log(`[失败] ${name}：${error.message}`);
  }
}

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

function decisionSuite() {
  return {
    name: "版本决策",
    cases: [
      {
        id: "refund",
        name: "退款审批",
        rows: [{ id: "sample", values: { before: 0, after: 1 } }],
        sources: { before: { count: "int" }, after: { count: "int" } },
        checks: [
          {
            id: "before_no_issue",
            actual: "facts.before.count",
            op: "eq",
            expected: { $: "row.before" },
            block: true,
          },
          {
            id: "after_issued_once",
            actual: "facts.after.count",
            op: "eq",
            expected: { $: "row.after" },
            block: true,
          },
        ],
      },
    ],
  };
}

function observation(rep, { fail = false, missing = false, prefix = "tmp-order" } = {}) {
  const evidence = [];
  if (!missing) {
    evidence.push({
      source: "before",
      step: 1,
      object: `${prefix}-${rep}`,
      observed_at_ms: 1760000000000 + rep,
      facts: { count: fail ? 1 : 0 },
    });
  }
  evidence.push({
    source: "after",
    step: 2,
    object: `${prefix}-${rep}`,
    observed_at_ms: 1760000001000 + rep,
    facts: { count: 1 },
  });
  return { case_id: "refund", row_id: "sample", rep, evidence };
}

async function main() {
  let instance = null;
  let keySeq = 0;
  try {
    instance = await startIsolatedPlatform({ label: "decision" });
  } catch (error) {
    console.error(`[失败] 无法启动隔离 API（需要后端虚拟环境与 make infra）: ${error.message}`);
    process.exit(1);
  }
  try {
    const baseUrl = instance.baseUrl;
    const { PlatformClient } = await import("../lib/platform.js");
    const platform = new PlatformClient(baseUrl);
    await platform.createSystem({ id: "decision-demo", name: "版本决策演示", description: "对比验收" });
    const builds = {};
    for (const name of ["v1", "v2", "v3"]) {
      const created = await platform.createBuild("decision-demo", { build: name });
      assert(created.status === 201, `创建构建 ${name} 失败: ${created.status}`);
      builds[name] = created.data.id;
    }
    const savedSuite = await platform.saveSuiteVersion("decision", decisionSuite(), 0);
    assert(savedSuite.status === 201, `保存测试集失败: ${savedSuite.status}`);

    async function importRun({ build, label, observations, repeats = 5, suiteVersion = 1, selection, device, data_seed } = {}) {
      keySeq += 1;
      const payload = {
        system_id: "decision-demo",
        build_id: builds[build],
        suite: { id: "decision", version: suiteVersion },
        repeats,
        selection: selection || { kind: "all" },
        source_label: label,
        observations,
      };
      if (device !== undefined) payload.device = device;
      if (data_seed !== undefined) payload.data_seed = data_seed;
      return platform.importRun(payload, `decision-import-${keySeq}-${label}`);
    }

    function fiveObs(options = {}, overrides = {}) {
      return [1, 2, 3, 4, 5].map((rep) =>
        observation(rep, { ...options, ...(overrides[rep] || {}) }),
      );
    }

    const baselineBlocked = await importRun({
      build: "v1",
      label: "baseline-v1",
      observations: fiveObs({ prefix: "base" }, { 5: { fail: true } }),
    });
    // Candidate has 1 pass (rep 1) and 4 failures.
    const candidateOnePass = await importRun({
      build: "v2",
      label: "candidate-v2-one-pass",
      observations: [1, 2, 3, 4, 5].map((rep) =>
        observation(rep, { fail: rep !== 1, prefix: "cand" }),
      ),
    });
    const fixed = await importRun({
      build: "v3",
      label: "fixed-v3",
      observations: fiveObs({ prefix: "fix" }),
    });
    const unknownRun = await importRun({
      build: "v2",
      label: "unknown-v2",
      observations: [1, 2, 3, 4, 5].map((rep) =>
        observation(rep, { missing: rep === 1, prefix: "unk" }),
      ),
    });
    const mixedRun = await importRun({
      build: "v2",
      label: "mixed-v2",
      observations: [1, 2, 3, 4, 5].map((rep) =>
        observation(rep, {
          fail: rep === 1,
          missing: rep === 2,
          prefix: "mix",
        }),
      ),
    });
    const partialPass = await importRun({
      build: "v3",
      label: "partial-v3",
      observations: fiveObs({ prefix: "part" }),
      selection: { kind: "selected", pairs: [{ case_id: "refund", row_id: "sample" }] },
    });
    const shorter = await importRun({
      build: "v2",
      label: "shorter-v2",
      observations: [1, 2, 3].map((rep) => observation(rep, { prefix: "short" })),
      repeats: 3,
    });
    await platform.saveSuiteVersion("decision", { ...decisionSuite(), name: "版本决策 v2" }, 1);
    const otherVersion = await importRun({
      build: "v2",
      label: "version2-v2",
      observations: fiveObs({ prefix: "ver2" }),
      suiteVersion: 2,
    });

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
            entry.check_id === "before_no_issue" &&
            entry.case_id === "refund" &&
            entry.row_id === "sample" &&
            entry.trial_id &&
            (entry.sources || []).includes("before"),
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
      assert(result.json.summary_zh.includes("未知 0"), "摘要未另列未知次数");
      return "候选 1/5 对照基线 4/5 显示阻断";
    });

    await checkAsync("退出码 2：缺证不得计为通过", async () => {
      const result = runCompare(["--run", unknownRun.id, "--baseline", baselineBlocked.id, "--api-url", baseUrl]);
      assert(result.status === 2, `期望退出码 2，实际 ${result.status}: ${result.stdout} ${result.stderr}`);
      assert(result.json && result.json.exit_code === 2, "JSON exit_code 不为 2");
      assert(result.json.comparison_decision === "INCOMPLETE", "缺证时对比结论应为 INCOMPLETE");
      assert(
        (result.json.comparison?.rule_evidence || []).some(
          (entry) => entry.side === "candidate" && entry.status === "UNKNOWN" && entry.check_id === "before_no_issue",
        ),
        "缺证摘要未定位到检查项",
      );
      return "未知试验保留为 UNKNOWN";
    });

    await checkAsync("基线同次试验既失败又缺证时，候选全通过仍不可放行", async () => {
      const observations = fiveObs({}, { 1: { fail: true } });
      observations[0].evidence.pop();
      const baseline = await importRun({ build: "v1", label: "incomplete-baseline", observations });
      const result = runCompare(["--run", fixed.id, "--baseline", baseline.id, "--api-url", baseUrl]);
      assert(result.status === 2, `基线缺证应返回 2，实际 ${result.status}`);
      assert(result.json.sealed_decision === "CLEAR", "候选单次封存结论应为 CLEAR");
      assert(result.json.comparison_decision === "INCOMPLETE", "基线缺证必须阻止放行");
      assert(result.json.summary_zh.includes("基线存在缺证"), "摘要应指出基线缺证");
      return "候选 CLEAR，基线存在缺证，对比 INCOMPLETE";
    });

    await checkAsync("混合情形先列关键阻断再列缺证缺口", async () => {
      const result = runCompare(["--run", mixedRun.id, "--baseline", baselineBlocked.id, "--api-url", baseUrl]);
      assert(result.status === 1, `混合阻断应返回 1，实际 ${result.status}`);
      assert(result.json && result.json.comparison_decision === "BLOCKED", "混合情形应保留阻断优先级");
      const summary = result.json.summary_zh;
      const blockingIndex = summary.indexOf("关键阻断");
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
      assert(repeats.json.error.message.includes("重复数"), "重复数不兼容未解释原因");
      const version = runCompare(["--run", otherVersion.id, "--baseline", baselineBlocked.id, "--api-url", baseUrl]);
      assert(version.status === 2, `任务版本不兼容应返回 2，实际 ${version.status}`);
      assert(version.json && version.json.error.message.includes("任务版本"), "任务版本不兼容未解释原因");
      return "重复数与任务版本不兼容均解释原因";
    });

    await checkAsync("实际执行器运行全量范围可放行（02→03）", async () => {
      const demoPort = await freePort();
      const trackerPort = await freePort();
      const stack = await startDemoStack({ port: demoPort, trackerPort });
      let browser = null;
      try {
        browser = (await launchChromium({ env: process.env })).browser;
        const demoUrl = `http://127.0.0.1:${demoPort}`;
        await platform.createSystem({
          id: "browser-demo",
          name: "浏览器演示站点",
          description: "回归与对比验收",
        });
        for (const name of ["v1", "v2"]) {
          const created = await platform.createBuild("browser-demo", { build: name });
          assert(created.status === 201, `创建构建 ${name} 失败: ${created.status}`);
        }
        const suiteSpec = JSON.parse(
          await readFile(path.join(ROOT_DIR, "examples/refund-task-suite.json"), "utf8"),
        );
        const saved = await platform.saveSuiteVersion("refund-browser", suiteSpec, 0);
        assert(saved.status === 201, `保存浏览器回归测试集失败: ${saved.status}`);
        const template = JSON.parse(
          await readFile(path.join(ROOT_DIR, "examples/refund-regression.json"), "utf8"),
        );
        const regressionRequest = {
          ...template,
          api_url: baseUrl,
          target: {
            ...template.target,
            url: `${demoUrl}/orders`,
            authorized_origins: [demoUrl],
            audit_origin: demoUrl,
            reset_url: `${demoUrl}/__admin/reset`,
            cleanup_url: `${demoUrl}/__admin/cleanup`,
          },
        };
        const runWithBuild = async (build) => {
          const result = await runRegression(
            {
              ...regressionRequest,
              approved_task: { ...template.approved_task, build },
            },
            { platform, browser, env: process.env },
          );
          assert(
            result.status === "completed",
            `回归执行异常（${build}）: ${result.status} ${result.platform_error || ""}`,
          );
          assert(
            result.platform_readback?.run?.selection?.kind === "all",
            `回归运行未按全量范围导入: ${JSON.stringify(result.platform_readback?.run?.selection)}`,
          );
          return result;
        };
        const baselineRun = await runWithBuild("v1");
        const candidateRun = await runWithBuild("v2");
        const result = runCompare([
          "--run",
          candidateRun.run_id,
          "--baseline",
          baselineRun.run_id,
          "--api-url",
          baseUrl,
        ]);
        assert(
          result.status === 0,
          `全量干净运行应退出 0，实际 ${result.status}: ${result.stdout} ${result.stderr}`,
        );
        assert(result.json?.sealed_decision === "CLEAR", "候选封存结论应为 CLEAR");
        assert(result.json?.comparison_decision === "CLEAR", "对比结论应为 CLEAR");
        const retest = await runRegression(
          {
            ...regressionRequest,
            selection: { kind: "selected", pairs: [{ case_id: "refund", row_id: "threshold" }] },
          },
          { platform, browser },
        );
        assert(retest.status === "completed", "单行复测应执行成功");
        const retestDecision = runCompare([
          "--run", retest.run_id, "--baseline", baselineRun.run_id, "--api-url", baseUrl,
        ]);
        assert(retestDecision.status === 2, `单行复测不可全量放行，实际退出码 ${retestDecision.status}`);
        assert(retestDecision.json?.comparison_decision === "INCOMPLETE", "复测必须保留局部范围");
        await platform.createSystem({
          id: "second-project",
          name: "第二授权项目",
          description: "构建登记与回查",
        });
        const buildSuite = JSON.parse(
          await readFile(path.join(ROOT_DIR, "examples/build-check-suite.json"), "utf8"),
        );
        const savedBuildSuite = await platform.saveSuiteVersion("build-check", buildSuite, 0);
        assert(savedBuildSuite.status === 201, `保存第二项目测试集失败: ${savedBuildSuite.status}`);
        const secondRequest = JSON.parse(
          await readFile(path.join(ROOT_DIR, "examples/second-project/request.json"), "utf8"),
        );
        const invalidBuild = await runBuildCheck(
          { ...secondRequest, build: "wrong-build" },
          { platform },
        );
        assert(invalidBuild.status === "error", "构建名与任务输入不一致时应拒绝执行");
        assert((await platform.listBuilds("second-project")).total === 0, "无效请求不能登记构建");
        const buildCheck = await runBuildCheck(
          { ...secondRequest, api_url: baseUrl },
          { platform, env: process.env },
        );
        assert(
          buildCheck.status === "completed",
          `第二项目构建检查异常: ${buildCheck.status} ${buildCheck.platform_error || ""}`,
        );
        assert(
          buildCheck.platform_readback?.run?.selection?.kind === "all",
          `第二项目运行未按全量范围导入: ${JSON.stringify(buildCheck.platform_readback?.run?.selection)}`,
        );
        return `基线 ${baselineRun.run_id.slice(0, 8)} / 候选 ${candidateRun.run_id.slice(0, 8)} 全量 CLEAR；第二项目 ${buildCheck.run_id.slice(0, 8)}`;
      } finally {
        if (browser) await browser.close().catch(() => {});
        await stack.close().catch(() => {});
      }
    });

    await checkAsync("探索记录不能作为发布依据", async () => {
      const res = await platform.request("POST", "/api/v1/explorations", {
        body: {
          url: "http://127.0.0.1:4310/orders",
          goal: "找到退款入口",
          stop_reason: "goal_reached",
          steps: [],
          missing_evidence: [],
        },
        headers: { "Idempotency-Key": "decision-exploration-01" },
        expect: [201],
      });
      const result = runCompare([
        "--run",
        res.data.id,
        "--baseline",
        baselineBlocked.id,
        "--api-url",
        baseUrl,
      ]);
      assert(result.status === 2, `探索记录应返回 2，实际 ${result.status}`);
      assert(result.json && result.json.summary_zh.includes("探索"), "摘要未说明探索记录不能作为发布依据");
      return `探索 ${res.data.id} 被拒绝为发布依据`;
    });

  } finally {
    const cleanup = await instance.stop().catch((error) => ({
      server_stopped: false,
      db_dropped: false,
      error: error.message,
    }));
    if (!cleanup.server_stopped || !cleanup.db_dropped) {
      check("隔离实例清理", () => {
        throw new Error(cleanup.error || "临时实例或数据库未清理");
      });
    } else {
      checks.push({ name: "隔离实例清理", status: "passed", detail: "临时服务与数据库已清理" });
      console.log("[通过] 隔离实例清理：临时服务与数据库已清理");
    }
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
