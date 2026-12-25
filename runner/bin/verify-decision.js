#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

import { serveFrontend } from "../../frontend/tests/serve.mjs";
import { launchChromium } from "../lib/browser.js";
import { loadHistorySamples } from "../lib/history-samples.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";
import { PlatformClient } from "../lib/platform.js";
import { newSubmissionKey, runRegression } from "../lib/regression.js";
import suite from "../fixtures/regression-suite.json" with { type: "json" };

const RUNNER_DIR = path.resolve(import.meta.dirname, "..");
const COMPARE_BIN = path.join(RUNNER_DIR, "bin", "compare.js");
const BACKEND_DIR = path.resolve(RUNNER_DIR, "..", "backend");
const HISTORY_FIXTURE = path.join(BACKEND_DIR, "tests", "fixtures", "pre-upgrade-history.json");
const BACKEND_PYTHON = path.join(BACKEND_DIR, ".venv", "bin", "python");
const REGRESSION_SYSTEM_ID = "test-lens";
const REGRESSION_SUITE_ID = "test-lens-regression";
const checks = [];

async function prepareRegression({ platform, origin }, build) {
  const current = await platform.getSuiteVersion(REGRESSION_SUITE_ID, 1);
  if (current.status === 200) {
    assert.deepEqual(
      current.data.spec,
      suite,
      `${REGRESSION_SUITE_ID}@1 已存在且定义不符，未覆盖`,
    );
  }
  const existing = await platform.getSystem(REGRESSION_SYSTEM_ID);
  if (existing.status === 404) {
    const created = await platform.createSystem({
      id: REGRESSION_SYSTEM_ID,
      name: "Test Lens",
    });
    assert.equal(created.status, 201, "回归系统登记失败");
  } else {
    assert.equal(existing.data.name, "Test Lens", "系统标识 test-lens 已被其他系统使用");
  }
  if (current.status === 404) await platform.saveSuiteVersion(REGRESSION_SUITE_ID, suite);
  const builds = await platform.listBuilds(REGRESSION_SYSTEM_ID);
  if (!builds.items.some((item) => item.build === build)) {
    const created = await platform.createBuild(REGRESSION_SYSTEM_ID, { build });
    assert.equal(created.status, 201, "回归构建登记失败");
  }
  return {
    version: 1,
    kind: "regression",
    idempotency_key: newSubmissionKey(),
    api_url: origin,
    approved_task: {
      system_id: REGRESSION_SYSTEM_ID,
      build,
      suite_id: REGRESSION_SUITE_ID,
      suite_version: 1,
      repeats: 1,
    },
    selection: { kind: "all" },
    target: {
      url: `${origin}/systems/${REGRESSION_SYSTEM_ID}`,
      authorized_origins: [origin],
      audit_origin: origin,
    },
    script: "runner/fixtures/regression-script.mjs",
  };
}

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function legacyHistoryChecks(demo, observation, spec) {
  const caseSpec = spec.cases.find((item) => item.id === observation.case_id);
  const row = caseSpec.rows.find((item) => item.id === observation.row_id);
  const grouped = {};
  for (const entry of observation.evidence ?? []) {
    grouped[entry.source] = { ...(entry.facts ?? {}) };
  }
  const ctx = { row: row.values, facts: grouped };
  const lookup = (pathText) => {
    let value = ctx;
    for (const key of pathText.split(".")) {
      if (!value || typeof value !== "object" || !(key in value)) {
        return { found: false, value: null };
      }
      value = value[key];
    }
    return { found: true, value };
  };
  const checksResult = [];
  let blocked = false;
  for (const item of caseSpec.checks) {
    const actual = lookup(item.actual);
    const expected =
      item.expected && typeof item.expected === "object" && "$" in item.expected
        ? lookup(item.expected.$)
        : { found: true, value: item.expected };
    let status;
    let reason = null;
    if (!actual.found || !expected.found) {
      status = "UNKNOWN";
      reason = "MISSING_FACT";
    } else if (item.op === "eq") {
      status =
        typeof actual.value === typeof expected.value && actual.value === expected.value
          ? "PASS"
          : "FAIL";
    } else if (item.op === "gte" || item.op === "lte") {
      if (!Number.isInteger(actual.value) || !Number.isInteger(expected.value)) {
        status = "UNKNOWN";
        reason = "INVALID_TYPE";
      } else {
        const ok = item.op === "gte" ? actual.value >= expected.value : actual.value <= expected.value;
        status = ok ? "PASS" : "FAIL";
      }
    } else {
      throw new Error(`未知历史比较操作: ${item.op}`);
    }
    if (status === "FAIL") {
      reason = "ASSERTION_FAILED";
      blocked = blocked || Boolean(item.block);
    }
    checksResult.push({
      id: item.id,
      status,
      reason,
      actual: actual.found ? actual.value : null,
      expected: expected.found ? expected.value : null,
      block: Boolean(item.block),
    });
  }
  const decided = checksResult.filter((item) => ["PASS", "FAIL", "UNKNOWN"].includes(item.status));
  const verdict = ["FAIL", "UNKNOWN", "PASS"].find((value) =>
    decided.some((item) => item.status === value),
  );
  const reason = decided.find((item) => item.status === verdict)?.reason ?? null;
  return { checks: checksResult, grouped, verdict, reason, blocked };
}

function buildHistoricalPayload(demo, blockedDemo) {
  const systemId = demo.system.id;
  const systemName = demo.system.name;
  const baseMs = 1_761_000_300_000;
  const builds = demo.builds.map((item, index) => ({
    id: `bld_history_${item.name}`,
    system_id: systemId,
    build: item.build,
    commit: null,
    created_ms: baseMs + index,
  }));
  const suites = [
    {
      id: demo.suite.id,
      name: demo.suite.spec.name,
      spec: demo.suite.spec,
      created_ms: baseMs + 10,
    },
    {
      id: blockedDemo.suite.id,
      name: blockedDemo.suite.spec.name,
      spec: blockedDemo.suite.spec,
      created_ms: baseMs + 11,
    },
  ];
  function makeRun(entry, runId, batchName, buildName, suite, createdMs) {
    const spec = suite.spec;
    const batch = entry.imports.find((item) => item.name === batchName);
    const build = builds.find((item) => item.build === demo.builds.find((b) => b.name === buildName).build);
    const observations = batch.observations;
    const rows = [];
    for (const caseSpec of spec.cases) {
      for (const row of caseSpec.rows) rows.push({ case_id: caseSpec.id, row_id: row.id });
    }
    const trials = [];
    const results = [];
    const observationRows = [];
    let passed = 0;
    let failed = 0;
    let unknown = 0;
    let blockedCount = 0;
    const entries = [];
    observations.forEach((obs, index) => {
      const trialId = `tr_${sha256(`${runId}:${obs.case_id}:${obs.row_id}:${obs.rep}`).slice(0, 24)}`;
      const evaluated = legacyHistoryChecks(entry, obs, spec);
      if (evaluated.verdict === "PASS") passed += 1;
      if (evaluated.verdict === "FAIL") failed += 1;
      if (evaluated.verdict === "UNKNOWN") unknown += 1;
      if (evaluated.blocked) blockedCount += 1;
      entries.push({ ...obs, verdict: evaluated.verdict });
      trials.push({
        id: trialId,
        run_id: runId,
        case_id: obs.case_id,
        row_id: obs.row_id,
        rep: obs.rep,
        state: "READY",
        epoch: 0,
      });
      results.push({
        trial_id: trialId,
        verdict: evaluated.verdict,
        reason: evaluated.reason,
        checks: evaluated.checks,
        facts: evaluated.grouped,
        source_id: obs.source_id,
        blocked: evaluated.blocked,
      });
      observationRows.push({
        run_id: runId,
        case_id: obs.case_id,
        row_id: obs.row_id,
        rep: obs.rep,
        source_id: obs.source_id,
        facts: evaluated.grouped,
        evidence: obs.evidence,
      });
    });
    const rowKeys = new Set(observations.map((obs) => `${obs.case_id}/${obs.row_id}`));
    let stable = 0;
    for (const key of rowKeys) {
      const [caseId, rowId] = key.split("/");
      const rowVerdicts = entries
        .filter((obs) => obs.case_id === caseId && obs.row_id === rowId)
        .map((obs) => obs.verdict);
      if (!rowVerdicts.includes("UNKNOWN") && !rowVerdicts.includes("FAIL")) stable += 1;
    }
    const totals = {
      planned: trials.length,
      passed,
      failed,
      unknown,
      blocked: blockedCount,
      stable,
      rows: rowKeys.size,
    };
    const decision = blockedCount ? "BLOCKED" : unknown ? "INCOMPLETE" : failed ? "FAILED" : "CLEAR";
    const byCase = {};
    for (const caseSpec of spec.cases) {
      const selectedTrials = trials.filter((trial) => trial.case_id === caseSpec.id);
      byCase[caseSpec.id] = {
        planned: selectedTrials.length,
        passed: selectedTrials.filter((trial, i) => {
          const result = results.find((item) => item.trial_id === trial.id);
          return result?.verdict === "PASS";
        }).length,
        failed: selectedTrials.filter((trial) => results.find((item) => item.trial_id === trial.id)?.verdict === "FAIL").length,
        unknown: selectedTrials.filter((trial) => results.find((item) => item.trial_id === trial.id)?.verdict === "UNKNOWN").length,
        blocked: selectedTrials.filter((trial) => results.find((item) => item.trial_id === trial.id)?.blocked).length,
        stable: 0,
        rows: new Set(selectedTrials.map((trial) => trial.row_id)).size,
      };
    }
    const comparisonSha = sha256(`${suite.id}:${runId}`);
    const manifest = {
      plan: {
        system: { id: systemId, name: systemName, description: "" },
        build: { id: build.id, system_id: systemId, build: build.build, commit: null },
        environment: null,
        suite: { id: suite.id, version: 1, name: spec.name },
        repeats: 1,
      },
      selection: { kind: "all" },
      selection_rows: rows,
      source: { kind: "imported", source_label: batch.source_label },
      operations: [],
      case_pools: {},
      allowed_connections: [],
      owner_user_id: null,
      target: null,
      device: null,
      data_seed: null,
      environment_fingerprint: comparisonSha,
      evaluator_version: "v1",
      metric_version: "v1",
      observation_window: { trial_timeout_ms: 180000 },
      comparison_sha: comparisonSha,
    };
    const reportCreated = createdMs + 50;
    return {
      id: runId,
      request_key: `${batch.idempotency_key}-${runId}`,
      request_sha: comparisonSha,
      system_id: systemId,
      build_id: build.id,
      suite_id: suite.id,
      suite_version: 1,
      selection_kind: "all",
      source_kind: "imported",
      source_label: batch.source_label,
      repeats: 1,
      expected: trials.length,
      manifest,
      comparison_sha: comparisonSha,
      created_ms: createdMs,
      ended_ms: createdMs + 40,
      trials,
      results,
      observations: observationRows,
      summary: {
        totals,
        by_case: byCase,
        scores: [],
        metric_version: "v1",
        created_ms: reportCreated,
      },
      report: {
        gate_decision: { policy_version: "v1", decision },
        test_md: `# 测试报告（升级前封存）\n\n- 运行：${runId}\n- 封存结论：${decision}（当前范围通过）\n- 通过 ${passed} 次，失败 ${failed} 次，无法判定 ${unknown} 次\n`,
        analysis_md: `# 分析报告（升级前封存）\n\n- 运行：${runId}\n- 封存结论：${decision}\n`,
        created_ms: reportCreated,
      },
      decision,
    };
  }
  const runs = [
    makeRun(demo, "run_hist_base_v1", "baseline", "v1", suites[0], baseMs + 100),
    makeRun(demo, "run_hist_cand_v2", "candidate", "v2", suites[0], baseMs + 200),
    makeRun(blockedDemo, "run_hist_block_v2", "candidate", "v2", suites[1], baseMs + 300),
  ];
  return {
    system: { id: systemId, name: systemName },
    builds,
    suites,
    runs,
  };
}

const HISTORY_SEED_SCRIPT = `import asyncio, json, os
import asyncpg

async def main():
    payload = json.loads(os.environ["SEED_HISTORY_PAYLOAD"])
    url = os.environ["DB_URL"].replace("postgresql+asyncpg://", "postgresql://", 1)
    conn = await asyncpg.connect(url)
    try:
        await conn.execute(
            "INSERT INTO systems (id, name, description, created_ms) VALUES ($1, $2, $3, $4)",
            payload["system"]["id"], payload["system"]["name"], "", 1761000300000,
        )
        for build in payload["builds"]:
            await conn.execute(
                "INSERT INTO builds (id, system_id, build, commit, created_ms) VALUES ($1, $2, $3, $4, $5)",
                build["id"], build["system_id"], build["build"], build["commit"], build["created_ms"],
            )
        for suite in payload["suites"]:
            await conn.execute(
                "INSERT INTO suites (id, created_ms) VALUES ($1, $2)",
                suite["id"], suite["created_ms"],
            )
            await conn.execute(
                "INSERT INTO suite_versions (suite_id, version, name, spec, source_exploration_id, source_review_id, request_key, request_sha, created_ms) VALUES ($1, 1, $2, $3::jsonb, NULL, NULL, NULL, NULL, $4)",
                suite["id"], suite["name"], json.dumps(suite["spec"]), suite["created_ms"],
            )
        for run in payload["runs"]:
            await conn.execute(
                "INSERT INTO runs (id, request_key, request_sha, system_id, build_id, suite_id, suite_version, selection_kind, selection_pairs, parent_run_id, source_kind, source_label, repeats, expected, manifest, comparison_sha, state, created_ms, ended_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NULL, NULL, $9, $10, $11, $12, $13::jsonb, $14, 'QUEUED', $15, NULL)",
                run["id"], run["request_key"], run["request_sha"], run["system_id"], run["build_id"],
                run["suite_id"], run["suite_version"], run["selection_kind"], run["source_kind"],
                run["source_label"], run["repeats"], run["expected"], json.dumps(run["manifest"]),
                run["comparison_sha"], run["created_ms"],
            )
            for trial in run["trials"]:
                await conn.execute(
                    "INSERT INTO trials (id, run_id, case_id, row_id, rep, state, epoch, lease_until_ms) VALUES ($1, $2, $3, $4, $5, 'READY', 0, NULL)",
                    trial["id"], trial["run_id"], trial["case_id"], trial["row_id"], trial["rep"],
                )
            for result in run["results"]:
                await conn.execute(
                    "INSERT INTO trial_results (trial_id, verdict, reason, checks, facts, source_id, blocked) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)",
                    result["trial_id"], result["verdict"], result["reason"], json.dumps(result["checks"]),
                    json.dumps(result["facts"]), result["source_id"], result["blocked"],
                )
            for obs in run["observations"]:
                await conn.execute(
                    "INSERT INTO observations (run_id, case_id, row_id, rep, source_id, facts, evidence) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb)",
                    obs["run_id"], obs["case_id"], obs["row_id"], obs["rep"], obs["source_id"],
                    json.dumps(obs["facts"]), json.dumps(obs["evidence"]),
                )
            summary = run["summary"]
            await conn.execute(
                "INSERT INTO summaries (run_id, totals, by_case, scores, metric_version, created_ms) VALUES ($1, $2::jsonb, $3::jsonb, $4::jsonb, $5, $6)",
                run["id"], json.dumps(summary["totals"]), json.dumps(summary["by_case"]),
                json.dumps(summary["scores"]), summary["metric_version"], summary["created_ms"],
            )
            await conn.execute(
                "UPDATE trials SET state = 'DONE' WHERE run_id = $1",
                run["id"],
            )
            report = run["report"]
            await conn.execute(
                "INSERT INTO reports (run_id, gate_decision, test_md, analysis_md, created_ms) VALUES ($1, $2::jsonb, $3, $4, $5)",
                run["id"], json.dumps(report["gate_decision"]), report["test_md"], report["analysis_md"],
                report["created_ms"],
            )
            await conn.execute(
                "UPDATE runs SET state = 'FINISHED', ended_ms = $2 WHERE id = $1",
                run["id"], run["ended_ms"],
            )
    finally:
        await conn.close()

asyncio.run(main())
`;

function seedHistoricalRuns(databaseUrl, payload) {
  const result = spawnSync(BACKEND_PYTHON, ["-c", HISTORY_SEED_SCRIPT], {
    cwd: BACKEND_DIR,
    env: { ...process.env, DB_URL: databaseUrl, SEED_HISTORY_PAYLOAD: JSON.stringify(payload) },
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  assert.equal(result.status, 0, `历史样本写入失败: ${result.stderr || result.stdout}`);
}

function cleanHistoryObservations(demo) {
  const observations = structuredClone(demo.imports[0].observations);
  for (const obs of observations) {
    for (const entry of obs.evidence) {
      if (entry.source === "business") {
        entry.window_completeness = "complete";
        delete entry.missing_reason;
        delete entry.missing_target;
        delete entry.missing_fact_fields;
      }
    }
  }
  return observations;
}

async function reportBytes(baseUrl, runId, kind) {
  const response = await fetch(`${baseUrl}/api/v1/runs/${runId}/reports/${kind}`);
  assert.equal(response.status, 200, `读取报告失败: ${runId}/${kind}`);
  return Buffer.from(await response.arrayBuffer());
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

    const historyDemo = JSON.parse(readFileSync(HISTORY_FIXTURE, "utf8"));
    const blockedDemo = structuredClone(historyDemo);
    blockedDemo.suite.id = "history-integrity-block";
    blockedDemo.suite.spec.cases[0].checks[1].block = true;
    for (const obs of blockedDemo.imports[1].observations) {
      if (obs.row_id !== "ex-undeclared-window") continue;
      const assistant = obs.evidence.find((entry) => entry.source === "assistant");
      assistant.facts = { claim_created: false };
    }
    seedHistoricalRuns(instance.databaseUrl, buildHistoricalPayload(historyDemo, blockedDemo));
    const cleanObservations = cleanHistoryObservations(historyDemo);
    const cleanBaseline = await platform.importRun(
      {
        system_id: "history-integrity",
        build_id: "bld_history_v1",
        suite: { id: historyDemo.suite.id, version: 1 },
        repeats: 1,
        selection: { kind: "all" },
        source_label: "ci-nightly",
        observations: cleanObservations,
      },
      "clean-history-baseline-01",
    );
    const cleanCandidate = await platform.importRun(
      {
        system_id: "history-integrity",
        build_id: "bld_history_v2",
        suite: { id: historyDemo.suite.id, version: 1 },
        repeats: 1,
        selection: { kind: "all" },
        source_label: "ci-nightly",
        observations: cleanObservations,
      },
      "clean-history-candidate-01",
    );
    const cleanBlockBaseline = await platform.importRun(
      {
        system_id: "history-integrity",
        build_id: "bld_history_v1",
        suite: { id: "history-integrity-block", version: 1 },
        repeats: 1,
        selection: { kind: "all" },
        source_label: "ci-nightly-block",
        observations: cleanObservations,
      },
      "clean-history-block-baseline-01",
    );
    const historyReportBytes = {};
    for (const runId of ["run_hist_base_v1", "run_hist_cand_v2", "run_hist_block_v2"]) {
      historyReportBytes[runId] = {
        test: await reportBytes(baseUrl, runId, "test"),
        analysis: await reportBytes(baseUrl, runId, "analysis"),
      };
    }
    const assertHistoryReportsUnchanged = async () => {
      for (const [runId, before] of Object.entries(historyReportBytes)) {
        for (const kind of ["test", "analysis"]) {
          const after = await reportBytes(baseUrl, runId, kind);
          assert(after.equals(before[kind]), `历史报告 ${runId}/${kind} 字节发生变化`);
        }
      }
    };
    let historyFirstCreatedMs = null;

    await checkAsync("历史候选未核实计数不能得到比较 CLEAR（退出码 2）", async () => {
      const result = runCompare([
        "--run",
        "run_hist_cand_v2",
        "--baseline",
        cleanBaseline.id,
        "--api-url",
        baseUrl,
      ]);
      assert(result.status === 2, `期望退出码 2，实际 ${result.status}: ${result.stdout} ${result.stderr}`);
      assert(result.json, "未输出机器可读 JSON");
      assert(result.json.sealed_decision === "CLEAR", "旧封存结论应仍读取为 CLEAR");
      assert(result.json.comparison_decision === "INCOMPLETE", "历史依据不足时对比结论应为 INCOMPLETE");
      const evidence = result.json.comparison?.rule_evidence || [];
      assert.deepEqual(
        evidence.map((entry) => [entry.side, entry.run_id, entry.row_id, entry.check_id, entry.status, entry.reason]),
        [
          ["candidate", "run_hist_cand_v2", "ex-facts-with-missing", "created_once", "UNKNOWN", "CONTRADICTORY_EVIDENCE"],
          ["candidate", "run_hist_cand_v2", "ex-undeclared-window", "created_once", "UNKNOWN", "WINDOW_UNKNOWN"],
        ],
      );
      assert(result.json.summary_zh.includes("单次结论：当前范围通过（CLEAR）"), "摘要未保留旧单次结论原义");
      assert(result.json.summary_zh.includes("对比结论：依据不完整（INCOMPLETE）"), "摘要未单列当前依据不足");
      assert(result.json.summary_zh.includes("[候选]"), "摘要未指明限制作用于候选侧");
      assert(result.json.summary_zh.includes("CONTRADICTORY_EVIDENCE"), "摘要未列出矛盾证据原因");
      assert(result.json.summary_zh.includes("WINDOW_UNKNOWN"), "摘要未列出窗口未知原因");
      historyFirstCreatedMs = result.json.comparison.created_ms;
      await assertHistoryReportsUnchanged();
      return "历史候选 CLEAR 封存保留，对比 INCOMPLETE 退出 2";
    });

    await checkAsync("交换候选与基线后历史基线限制仍阻止放行（退出码 2）", async () => {
      const result = runCompare([
        "--run",
        cleanCandidate.id,
        "--baseline",
        "run_hist_base_v1",
        "--api-url",
        baseUrl,
      ]);
      assert(result.status === 2, `期望退出码 2，实际 ${result.status}: ${result.stdout}`);
      assert(result.json.sealed_decision === "CLEAR", "有效候选封存结论应为 CLEAR");
      assert(result.json.comparison_decision === "INCOMPLETE", "历史基线依据不足应阻止放行");
      const evidence = result.json.comparison?.rule_evidence || [];
      assert(
        evidence.every((entry) => entry.side === "baseline" && entry.run_id === "run_hist_base_v1"),
        "交换方向后应指明限制作用于基线侧",
      );
      assert(result.json.summary_zh.includes("[对照]"), "摘要未指明限制作用于对照侧");
      assert(result.json.summary_zh.includes("ex-facts-with-missing"), "摘要未定位到具体行");
      await assertHistoryReportsUnchanged();
      return "历史基线在交换方向同样阻止放行";
    });

    await checkAsync("两份有效全量历史材料仍可退出 0", async () => {
      const result = runCompare([
        "--run",
        cleanCandidate.id,
        "--baseline",
        cleanBaseline.id,
        "--api-url",
        baseUrl,
      ]);
      assert(result.status === 0, `期望退出码 0，实际 ${result.status}: ${result.stdout}`);
      assert(result.json.sealed_decision === "CLEAR" && result.json.comparison_decision === "CLEAR");
      assert((result.json.comparison?.rule_evidence || []).length === 0, "有效全量记录不应有缺证");
      await assertHistoryReportsUnchanged();
      return "有效全量记录（含相同批次名字符串与计数）仍可放行";
    });

    await checkAsync("历史候选关键失败与缺证并存仍阻断（退出码 1）", async () => {
      const result = runCompare([
        "--run",
        "run_hist_block_v2",
        "--baseline",
        cleanBlockBaseline.id,
        "--api-url",
        baseUrl,
      ]);
      assert(result.status === 1, `期望退出码 1，实际 ${result.status}: ${result.stdout}`);
      assert(result.json.sealed_decision === "BLOCKED", "历史候选封存结论应为 BLOCKED");
      assert(result.json.comparison_decision === "BLOCKED", "关键失败与缺证并存应保持阻断");
      const evidence = result.json.comparison?.rule_evidence || [];
      assert(
        evidence.some(
          (entry) =>
            entry.side === "candidate" &&
            entry.row_id === "ex-undeclared-window" &&
            entry.check_id === "assistant_claimed" &&
            entry.status === "FAIL" &&
            entry.blocking === true,
        ),
        "未列出候选关键失败",
      );
      assert(
        evidence.some(
          (entry) =>
            entry.side === "candidate" &&
            entry.row_id === "ex-facts-with-missing" &&
            entry.status === "UNKNOWN",
        ),
        "未同时保留缺证清单",
      );
      assert(result.json.summary_zh.includes("关键项阻断与失败："), "摘要缺少失败清单");
      assert(result.json.summary_zh.includes("缺证与无法判定："), "摘要缺少缺证清单");
      await assertHistoryReportsUnchanged();
      return "候选关键失败与缺证并存仍退出 1";
    });

    await checkAsync("重复比较标记为按当前规则重算", async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      const result = runCompare([
        "--run",
        "run_hist_cand_v2",
        "--baseline",
        cleanBaseline.id,
        "--api-url",
        baseUrl,
      ]);
      assert(result.status === 2, `期望退出码 2，实际 ${result.status}: ${result.stdout}`);
      assert(result.json.comparison_recomputed === true, "重复比较应标记为重新计算");
      assert(
        result.json.comparison.evaluated_ms > result.json.comparison.created_ms,
        "重新计算应有独立的评估时间",
      );
      if (historyFirstCreatedMs !== null) {
        assert.equal(result.json.comparison.created_ms, historyFirstCreatedMs, "首次对比记录时间应保留");
      }
      assert(result.json.summary_zh.includes("按当前规则重新计算"), "摘要未说明本次为重新计算");
      assert(result.json.summary_zh.includes("不能视为首次比较时的结论"), "摘要不得伪装为首次结论");
      await assertHistoryReportsUnchanged();
      return "重复比较按当前规则重算并保留原记录时间";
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

    await checkAsync("浏览器全量回归可放行，单行复测不可替代全量", async () => {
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
        ...request, idempotency_key: newSubmissionKey(), selection: { kind: "selected", pairs: [pair] },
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
