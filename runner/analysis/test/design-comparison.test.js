import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildDesignComparison, writeDesignComparison } from "../lib/design-comparison.js";

const ANALYSIS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const COMPARE_BIN = path.join(ANALYSIS_DIR, "bin", "compare-design.js");
const VIEWPORT = { width: 1280, height: 720 };

async function withTempDir(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "test-lens-design-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function runCompareDesign(args) {
  return spawnSync(process.execPath, [COMPARE_BIN, ...args], {
    cwd: ANALYSIS_DIR,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

function trial({ verdict = "PASS", facts = { name: "Test Lens" }, sha = "sha-baseline" } = {}) {
  return {
    case_id: "catalog",
    row_id: "test_lens",
    rep: 1,
    input_row: "catalog/test_lens",
    verdict,
    state: "DONE",
    evidence_status: "verified",
    missing_evidence: [],
    evidence: [
      {
        source: "system",
        step: 1,
        object: "test-lens",
        observed_at_ms: 1,
        facts,
        attachment_ref: "system",
        missing_reason: null,
        file: "rep-1/attachments/001-system.png",
        bytes: 100,
        sha256: sha,
        status: "verified",
      },
    ],
  };
}

function verification({
  runId = "run_base_001",
  localRunId = "regression-base-001",
  build = { id: "bld_same", version: "v1", commit: "commit-1" },
  suiteVersion = 1,
  scope = "all",
  selection = { kind: "all" },
  viewport = VIEWPORT,
  browserVersion = "chromium 156.0.0.0",
  gateDecision = "CLEAR",
  trials = [trial()],
} = {}) {
  const passed = trials.filter((item) => item.verdict === "PASS").length;
  const failed = trials.filter((item) => item.verdict === "FAIL").length;
  const unknown = trials.filter((item) => item.verdict === "UNKNOWN").length;
  return {
    version: 1,
    kind: "selftest-verification",
    status: "PASS",
    sealed: {
      status: "PASS",
      runs: [{ run_id: runId, local_run_id: localRunId, state: "FINISHED", gate_decision: gateDecision }],
      trials: trials.length,
      passed,
      failed,
      unknown,
      pass_rate: trials.length ? passed / trials.length : null,
    },
    evidence: { status: "PASS", trials: trials.length, verified_trials: trials.length, missing: [] },
    dimensions: {
      functional: { status: "checked", trials: trials.length, passed, failed },
      ui: { status: "checked", page_checks: 1, passed: 1, failed: 0 },
      human_understanding: { label: "真人理解", status: "not_collected", passed: null },
      model_exploration: { label: "模型探索", status: "not_collected", passed: null },
      product_effect: { label: "产品效果", status: "not_collected", passed: null },
    },
    runs: [
      {
        local_run_id: localRunId,
        run_id: runId,
        system: { id: "test-lens", name: "Test Lens" },
        build,
        task: {
          suite_id: "test-lens-selftest",
          suite_version: suiteVersion,
          suite_name: "Test Lens 自测",
        },
        selection,
        scope,
        executor: {
          name: "playwright",
          version: "playwright 1.66.1",
          browser_version: browserVersion,
          display: `playwright 1.66.1 / ${browserVersion}`,
        },
        browser_version: browserVersion,
        viewport,
        state: "FINISHED",
        gate_decision: gateDecision,
        trials,
        files: { result: "result.json", request: "request.json", test_report: "test.md", analysis_report: "analysis.md" },
        missing_evidence: [],
        checks: [],
      },
    ],
  };
}

async function writeSide(dir, name, data) {
  const sideDir = path.join(dir, name);
  await mkdir(sideDir, { recursive: true });
  const file = path.join(sideDir, "verification.json");
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return file;
}

test("同一实际构建的两次自测输出按维度对比且不能推断设计改善", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeSide(dir, "baseline", verification());
    const candidateFile = await writeSide(
      dir,
      "candidate",
      verification({ runId: "run_cand_001", localRunId: "regression-cand-001" }),
    );
    const baselineBytes = await readFile(baselineFile);
    const candidateBytes = await readFile(candidateFile);
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineFile,
      "--candidate-verification",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.error, undefined, `子进程错误: ${result.error}`);
    assert.equal(result.status, 0, `比较命令失败（${result.status}）: ${result.stderr}`);

    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    assert.equal(report.kind, "design-comparison");
    assert.equal(report.read_only, true);
    assert.equal(report.mutates_state, false);
    assert.equal(report.dimensions.functional.status, "compared");
    assert.equal(report.dimensions.functional.comparable, true);
    assert.equal(report.dimensions.functional.attribution.improvement_inferred, false);
    assert.equal(report.dimensions.functional.attribution.inference_status, "same_actual_build");
    assert.match(report.dimensions.functional.attribution.reason, /同一实际构建/);
    assert.deepEqual(report.dimension_summary.not_connected, ["ui", "ux", "product_value"]);
    assert.equal(report.dimension_summary.denominator, 1);
    assert.equal(report.sealed.baseline.gate_decision, "CLEAR");
    assert.equal(report.sealed.candidate.gate_decision, "CLEAR");
    for (const input of report.inputs) assert.equal(input.unchanged, true);

    const markdown = await readFile(path.join(outputDir, "design-comparison.md"), "utf8");
    assert.match(markdown, /设计对比/);
    assert.match(markdown, /不能推断设计改善/);
    assert.match(markdown, /未接入/);
    assert.deepEqual(await readFile(baselineFile), baselineBytes);
    assert.deepEqual(await readFile(candidateFile), candidateBytes);
  });
});

test("真实构建变化时功能维度定位变化步骤并保持非因果归因", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeSide(
      dir,
      "baseline",
      verification({
        gateDecision: "BLOCKED",
        trials: [trial({ verdict: "FAIL", facts: { name: "Old" }, sha: "sha-1" })],
      }),
    );
    const candidateFile = await writeSide(
      dir,
      "candidate",
      verification({
        runId: "run_cand_002",
        localRunId: "regression-cand-002",
        build: { id: "bld_new", version: "v2", commit: "commit-2" },
        trials: [trial({ verdict: "PASS", facts: { name: "New" }, sha: "sha-2" })],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineFile,
      "--candidate-verification",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    assert.equal(report.build.relation, "different");
    const functional = report.dimensions.functional;
    assert.equal(functional.comparable, true);
    assert.equal(functional.status, "compared");
    assert.equal(functional.baseline.counts.failed, 1);
    assert.equal(functional.candidate.counts.passed, 1);
    assert.equal(functional.changes.length, 1);
    const change = functional.changes[0];
    assert.equal(change.id, "catalog/test_lens#1");
    assert.equal(change.baseline.verdict, "FAIL");
    assert.equal(change.candidate.verdict, "PASS");
    assert.equal(change.observation, "candidate_better");
    assert.equal(functional.changed_steps.length, 1);
    const step = functional.changed_steps[0];
    assert.equal(step.source, "system");
    assert.equal(step.step, 1);
    assert.deepEqual(step.baseline.facts, { name: "Old" });
    assert.deepEqual(step.candidate.facts, { name: "New" });
    assert.ok(step.changed_fields.includes("facts"));
    assert.deepEqual(
      step.evidence_refs.map((ref) => [ref.side, ref.run_id]),
      [
        ["baseline", "run_base_001"],
        ["candidate", "run_cand_002"],
      ],
    );
    assert(functional.condition_differences.some((item) => item.code === "BUILD_CHANGED"));
    assert.equal(functional.attribution.inference_status, "condition_matched_hypothesis");
    assert.equal(functional.attribution.improvement_inferred, false);
    assert.equal(functional.attribution.causal_conclusion, null);
    assert.match(functional.attribution.reason, /不能自动给出因果结论/);
    assert.match(report.summary_zh, /system/);
  });
});

function uiResult(id, overrides = {}) {
  const page = overrides.page ?? (id.startsWith("list_") ? "list" : id.startsWith("detail_") ? "detail" : "report");
  const status = overrides.status ?? "PASS";
  return {
    id,
    dimension: "ui",
    page,
    run_id: overrides.run_id ?? "run_base_001",
    scope: "selected",
    expected: "present",
    status,
    reason_code: overrides.reason_code ?? (status === "PASS" ? "OK" : "NOT_SHOWN"),
    reason: overrides.reason ?? (status === "PASS" ? null : "提示未显示"),
    visibility: overrides.visibility ?? (status === "PASS" ? "first_visible" : "not_shown"),
    occlusion: overrides.occlusion ?? "visible",
    observed: {
      present: status === "PASS",
      text: overrides.text ?? "",
      value: overrides.value ?? null,
    },
    screenshot: overrides.screenshot ?? { file: "run-list.png", region: { x: 1, y: 2, width: 30, height: 10 } },
    evidence_refs: [`ui:${overrides.run_id ?? "run_base_001"}:${page}:${id}`],
    ...(page === "report" ? { report_kind: overrides.report_kind ?? "test" } : {}),
    ...overrides,
  };
}

function uiReview({
  runId = "run_base_001",
  localRunId = "regression-base-001",
  scope = "selected",
  viewport = VIEWPORT,
  browserVersion = "chromium 156.0.0.0",
  checkVersion = "ui-review-v1",
  task = { system_id: "test-lens", suite_id: "test-lens-selftest", suite_version: 1 },
  data = {
    scope,
    selection:
      scope === "all"
        ? { kind: "all", pairs: [] }
        : { kind: "selected", pairs: ["catalog/test_lens"] },
    input_rows: ["catalog/test_lens"],
    trials: 1,
  },
  results,
} = {}) {
  return {
    schema_version: 1,
    kind: "ui-review",
    check_version: checkVersion,
    run_id: runId,
    local_run_id: localRunId,
    scope,
    viewport,
    browser_version: browserVersion,
    task,
    data,
    read_only: true,
    mutates_state: false,
    dimensions: { functional: { status: "PASS" }, ui: { status: "FAIL" } },
    results,
    evidence: [],
    summary_zh: "界面核对",
  };
}

async function writeUiSide(dir, name, data) {
  const sideDir = path.join(dir, name);
  await mkdir(sideDir, { recursive: true });
  const file = path.join(sideDir, "ui-review.json");
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return file;
}

test("可单独比较 UI 并定位页面与报告变化步骤，退化不自动归因", async () => {
  await withTempDir(async (dir) => {
    const baselineResults = [
      uiResult("list_scope", { text: "选定行（1 行）" }),
      uiResult("detail_scope", { text: "范围 选定行（1 行）" }),
      uiResult("list_reminder", { status: "FAIL", text: "" }),
      uiResult("detail_warning", { status: "FAIL", text: "" }),
      uiResult("report_test", {
        page: "report",
        report_kind: "test",
        status: "FAIL",
        reason_code: "REPORT_MISMATCH",
        reason: "报告内容不符：全量回归提示与范围不符",
        visibility: "reports",
        screenshot: null,
      }),
    ];
    const candidateResults = [
      uiResult("list_scope", { run_id: "run_cand_002", text: "选定行（1 行）" }),
      uiResult("detail_scope", {
        run_id: "run_cand_002",
        status: "FAIL",
        reason_code: "TEXT_MISMATCH",
        reason: "页面文字与预期不符：范围 全量",
        text: "范围 全量",
      }),
      uiResult("list_reminder", {
        run_id: "run_cand_002",
        status: "PASS",
        text: "仍需全量回归",
        visibility: "after_scroll_visible",
        screenshot: { file: "run-list-reminder.png", region: { x: 5, y: 40, width: 80, height: 20 } },
      }),
      uiResult("detail_warning", {
        run_id: "run_cand_002",
        status: "PASS",
        text: "局部复测通过后仍需全量回归",
      }),
      uiResult("report_test", {
        run_id: "run_cand_002",
        page: "report",
        report_kind: "test",
        status: "PASS",
        visibility: "reports",
        screenshot: null,
      }),
    ];
    const baselineFile = await writeUiSide(
      dir,
      "baseline",
      uiReview({ results: baselineResults }),
    );
    const candidateFile = await writeUiSide(
      dir,
      "candidate",
      uiReview({
        runId: "run_cand_002",
        localRunId: "regression-cand-002",
        results: candidateResults,
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-ui",
      baselineFile,
      "--candidate-ui",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    assert.deepEqual(report.dimension_summary.connected, ["ui"]);
    assert.equal(report.dimension_summary.denominator, 1);
    const ui = report.dimensions.ui;
    assert.equal(ui.status, "compared");
    assert.equal(ui.comparable, true);
    assert.equal(ui.rule_version, "ui-review-v1");
    assert.equal(ui.changes.length, 4);
    const changedIds = ui.changes.map((item) => item.id).sort();
    assert.deepEqual(changedIds, [
      "detail_scope",
      "detail_warning",
      "list_reminder",
      "report_test",
    ]);
    assert.equal(ui.degradations.length, 1);
    assert.equal(ui.degradations[0].id, "detail_scope");
    assert.equal(ui.degradations[0].observation, "candidate_worse");
    assert.equal(ui.attributions.find((item) => item.change_id === "detail_scope").attributed_to_design, false);
    const reminder = ui.changes.find((item) => item.id === "list_reminder");
    assert.equal(reminder.page, "list");
    assert.equal(reminder.baseline.status, "FAIL");
    assert.equal(reminder.candidate.status, "PASS");
    assert.equal(reminder.candidate.visibility, "after_scroll_visible");
    assert.equal(reminder.candidate.screenshot.file, "run-list-reminder.png");
    assert.equal(reminder.observation, "candidate_better");
    const reportChange = ui.changes.find((item) => item.id === "report_test");
    assert.equal(reportChange.page, "report");
    assert.equal(reportChange.report_kind, "test");
    assert.equal(ui.condition_differences.some((item) => item.code === "BUILD_UNVERIFIED"), true);
    assert.equal(ui.attribution.improvement_inferred, false);
    assert.equal(ui.attribution.inference_status, "build_identity_unknown");
    assert.match(report.summary_zh, /list_reminder/);
    assert.match(report.summary_zh, /report_test/);
  });
});

function decisionGroup({
  condition = "hands_on",
  label = "实操",
  runId = "run_base_001",
  expectedDecision = "block",
  validTasks = 0,
  participants = 0,
  falseRelease = { numerator: 0, denominator: 0, rate: null },
  falseBlock = { numerator: 0, denominator: 0, rate: null },
  decisionCorrect = { numerator: 0, denominator: 0, rate: null },
  exclusions = [],
} = {}) {
  return {
    condition,
    label,
    task_id: "run-scope-understanding",
    task_version: 1,
    run_id: runId,
    expected_decision: expectedDecision,
    valid_tasks: validTasks,
    participants,
    metrics: {
      false_release: falseRelease,
      false_block: falseBlock,
      decision_correct: decisionCorrect,
      rationale_sufficient: decisionCorrect,
    },
    outcomes: {
      correct_with_rationale: 0,
      correct_insufficient_rationale: 0,
      false_release: falseRelease.numerator,
      false_block: falseBlock.numerator,
      incorrect_decision: 0,
    },
    exclusions,
  };
}

function decisionReview({
  runId = "run_base_001",
  localRunId = "regression-base-001",
  policyId = "release-gate-v1",
  target = {},
  reviewStatus = "reviewed",
  humanSamples = 0,
  rawHumanRecords = 0,
  rawParticipants = 0,
  ignoredSyntheticRecords = 0,
  groups = null,
  exclusions = [],
  missingEvidence = [],
  notes = [],
} = {}) {
  return {
    version: 1,
    kind: "decision-review",
    policy_id: policyId,
    task: { id: "run-scope-understanding", version: 1 },
    target: {
      run_id: runId,
      baseline_run_id: null,
      matched: true,
      baseline_matched: null,
      local_run_id: localRunId,
      scope: "selected",
      gate_decision: "CLEAR",
      verification_status: "PASS",
      ...target,
    },
    review_status: reviewStatus,
    human_samples: humanSamples,
    raw_human_records: rawHumanRecords,
    raw_participants: rawParticipants,
    ignored_synthetic_records: ignoredSyntheticRecords,
    groups: groups ?? [
      decisionGroup({ condition: "static_screenshot", label: "静态截图", runId }),
      decisionGroup({ condition: "hands_on", label: "实操", runId }),
    ],
    exclusions,
    responses: [],
    missing_evidence: missingEvidence,
    notes,
  };
}

async function writeDecisionSide(dir, name, data) {
  const sideDir = path.join(dir, name);
  await mkdir(sideDir, { recursive: true });
  const file = path.join(sideDir, "decision-review.json");
  await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  return file;
}

test("真人决策维度分别展示错误放行与误阻断的原始计数和样本量", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeDecisionSide(
      dir,
      "baseline",
      decisionReview({
        humanSamples: 2,
        rawHumanRecords: 3,
        rawParticipants: 2,
        groups: [
          decisionGroup({ condition: "static_screenshot", label: "静态截图" }),
          decisionGroup({
            condition: "hands_on",
            label: "实操",
            validTasks: 2,
            participants: 2,
            falseRelease: { numerator: 1, denominator: 2, rate: 0.5 },
            decisionCorrect: { numerator: 1, denominator: 2, rate: 0.5 },
            exclusions: [{ reason: "help_seeking", label: "求助", count: 1 }],
          }),
        ],
        exclusions: [{ reason: "help_seeking", label: "求助", count: 1 }],
      }),
    );
    const candidateFile = await writeDecisionSide(
      dir,
      "candidate",
      decisionReview({
        runId: "run_cand_002",
        localRunId: "regression-cand-002",
        humanSamples: 4,
        rawHumanRecords: 4,
        rawParticipants: 4,
        groups: [
          decisionGroup({
            condition: "static_screenshot",
            label: "静态截图",
            runId: "run_cand_002",
            validTasks: 0,
          }),
          decisionGroup({
            condition: "hands_on",
            label: "实操",
            runId: "run_cand_002",
            validTasks: 4,
            participants: 3,
            falseRelease: { numerator: 1, denominator: 4, rate: 0.25 },
            decisionCorrect: { numerator: 3, denominator: 4, rate: 0.75 },
          }),
        ],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-decision",
      baselineFile,
      "--candidate-decision",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ux = report.dimensions.ux;
    assert.equal(ux.status, "compared");
    assert.equal(ux.comparable, true);
    assert.equal(ux.rule_version, "release-gate-v1");
    assert.equal(ux.baseline.human_samples, 2);
    assert.equal(ux.baseline.raw_human_records, 3);
    assert.equal(ux.candidate.human_samples, 4);
    const handsOn = ux.groups.find((group) => group.condition === "hands_on");
    assert.equal(handsOn.baseline.valid_tasks, 2);
    assert.equal(handsOn.candidate.valid_tasks, 4);
    assert.equal(handsOn.baseline.participants, 2);
    assert.equal(handsOn.candidate.participants, 3);
    assert.deepEqual(handsOn.baseline.metrics.false_release, {
      numerator: 1,
      denominator: 2,
      rate: 0.5,
    });
    assert.deepEqual(handsOn.candidate.metrics.false_release, {
      numerator: 1,
      denominator: 4,
      rate: 0.25,
    });
    assert.deepEqual(handsOn.baseline.metrics.false_block, {
      numerator: 0,
      denominator: 0,
      rate: null,
    });
    assert.deepEqual(handsOn.candidate.metrics.false_block, {
      numerator: 0,
      denominator: 0,
      rate: null,
    });
    assert.deepEqual(handsOn.baseline.exclusions, [
      { reason: "help_seeking", label: "求助", count: 1 },
    ]);
    assert.equal(ux.attribution.improvement_inferred, false);
    assert.equal(ux.attribution.causal_conclusion, null);
    assert.match(ux.attribution.reason, /不能自动给出因果结论/);
    assert.match(report.summary_zh, /错误放行/);
    assert.match(report.summary_zh, /误阻断/);
    assert.match(report.summary_zh, /1\/2/);
    assert.match(report.summary_zh, /1\/4/);
    assert.equal(ux.evidence_sufficient, true);
  });
});

test("真人决策复核目标运行与核对清单不一致时不可比", async () => {
  await withTempDir(async (dir) => {
    const baselineVerificationFile = await writeSide(
      dir,
      "baseline",
      verification({ scope: "all" }),
    );
    const candidateVerificationFile = await writeSide(
      dir,
      "candidate",
      verification({
        runId: "run_cand_014",
        localRunId: "regression-cand-014",
        build: { id: "bld_new", version: "v2", commit: "commit-2" },
        scope: "all",
      }),
    );
    const baselineDecisionFile = await writeDecisionSide(
      dir,
      "baseline",
      decisionReview({
        target: { scope: "all" },
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
      }),
    );
    const candidateDecisionFile = await writeDecisionSide(
      dir,
      "candidate",
      decisionReview({
        runId: "run_other_999",
        localRunId: "regression-other-999",
        target: { scope: "all" },
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineVerificationFile,
      "--candidate-verification",
      candidateVerificationFile,
      "--baseline-decision",
      baselineDecisionFile,
      "--candidate-decision",
      candidateDecisionFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ux = report.dimensions.ux;
    assert.equal(ux.comparable, false);
    assert.equal(ux.status, "incomparable");
    const runCondition = ux.conditions.find((item) => item.id === "run_id");
    assert.ok(runCondition, "缺少运行身份条件");
    assert.equal(runCondition.required, true);
    assert.equal(runCondition.matched, false);
    assert.equal(runCondition.candidate.target_run_id, "run_other_999");
    assert.equal(runCondition.candidate.verification_run_id, "run_cand_014");
    assert.ok(
      ux.condition_differences.some((item) => item.code === "RUN_ID_MISMATCH"),
      JSON.stringify(ux.condition_differences),
    );
    assert.equal(ux.attribution.inference_status, "conditions_mismatched");
    assert.equal(ux.attribution.improvement_inferred, false);
  });
});

test("真人决策复核分组运行身份缺失或与目标不一致时不可比", async () => {
  await withTempDir(async (dir) => {
    const baselineVerificationFile = await writeSide(
      dir,
      "baseline",
      verification({ scope: "all" }),
    );
    const candidateVerificationFile = await writeSide(
      dir,
      "candidate",
      verification({
        runId: "run_cand_015",
        localRunId: "regression-cand-015",
        build: { id: "bld_new", version: "v2", commit: "commit-2" },
        scope: "all",
      }),
    );
    const baselineDecisionFile = await writeDecisionSide(
      dir,
      "baseline",
      decisionReview({
        target: { scope: "all" },
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
      }),
    );
    const candidateGroups = [
      decisionGroup({
        condition: "static_screenshot",
        label: "静态截图",
        runId: "run_cand_015",
      }),
      decisionGroup({
        condition: "hands_on",
        label: "实操",
        runId: "run_cand_015",
        validTasks: 2,
        participants: 2,
        falseRelease: { numerator: 1, denominator: 2, rate: 0.5 },
        decisionCorrect: { numerator: 1, denominator: 2, rate: 0.5 },
      }),
    ];
    candidateGroups[1].run_id = null;
    const candidateDecisionFile = await writeDecisionSide(
      dir,
      "candidate",
      decisionReview({
        runId: "run_cand_015",
        localRunId: "regression-cand-015",
        target: { scope: "all" },
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
        groups: candidateGroups,
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineVerificationFile,
      "--candidate-verification",
      candidateVerificationFile,
      "--baseline-decision",
      baselineDecisionFile,
      "--candidate-decision",
      candidateDecisionFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ux = report.dimensions.ux;
    assert.equal(ux.comparable, false);
    assert.equal(ux.status, "incomparable");
    const runCondition = ux.conditions.find((item) => item.id === "run_id");
    assert.equal(runCondition.matched, false);
    assert.deepEqual(runCondition.candidate.group_run_ids, ["run_cand_015", null]);
    assert.ok(
      ux.condition_differences.some((item) => item.code === "RUN_ID_MISMATCH"),
      JSON.stringify(ux.condition_differences),
    );
    assert.equal(ux.attribution.inference_status, "conditions_mismatched");
    assert.equal(ux.attribution.improvement_inferred, false);
  });
});

test("真人决策复核缺少任务身份时不可比", async () => {
  await withTempDir(async (dir) => {
    const baselineVerificationFile = await writeSide(
      dir,
      "baseline",
      verification({ scope: "all" }),
    );
    const candidateVerificationFile = await writeSide(
      dir,
      "candidate",
      verification({
        runId: "run_cand_016",
        localRunId: "regression-cand-016",
        build: { id: "bld_new", version: "v2", commit: "commit-2" },
        scope: "all",
      }),
    );
    const withoutTask = (overrides) => {
      const review = decisionReview(overrides);
      delete review.task;
      for (const group of review.groups) {
        group.task_id = null;
        group.task_version = null;
      }
      return review;
    };
    const baselineDecisionFile = await writeDecisionSide(
      dir,
      "baseline",
      withoutTask({
        target: { scope: "all" },
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
      }),
    );
    const candidateDecisionFile = await writeDecisionSide(
      dir,
      "candidate",
      withoutTask({
        runId: "run_cand_016",
        localRunId: "regression-cand-016",
        target: { scope: "all" },
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineVerificationFile,
      "--candidate-verification",
      candidateVerificationFile,
      "--baseline-decision",
      baselineDecisionFile,
      "--candidate-decision",
      candidateDecisionFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ux = report.dimensions.ux;
    assert.equal(ux.comparable, false);
    assert.equal(ux.status, "incomparable");
    const taskCondition = ux.conditions.find((item) => item.id === "task");
    assert.equal(taskCondition.required, true);
    assert.equal(taskCondition.matched, false);
    assert.ok(
      ux.condition_differences.some((item) => item.code === "TASK_MISMATCH"),
      JSON.stringify(ux.condition_differences),
    );
  });
});

test("任务版本、数据范围或视口条件不一致时解释差异且退化不归因设计", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeSide(dir, "baseline", verification());
    const candidateFile = await writeSide(
      dir,
      "candidate",
      verification({
        runId: "run_cand_003",
        localRunId: "regression-cand-003",
        build: { id: "bld_new", version: "v2", commit: "commit-2" },
        suiteVersion: 2,
        scope: "selected",
        selection: {
          kind: "selected",
          pairs: [
            { case_id: "catalog", row_id: "test_lens" },
            { case_id: "suite", row_id: "published" },
          ],
        },
        viewport: { width: 1440, height: 900 },
        trials: [trial({ verdict: "FAIL", facts: { name: "Broken" }, sha: "sha-2" })],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineFile,
      "--candidate-verification",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const functional = report.dimensions.functional;
    assert.equal(functional.comparable, false);
    assert.equal(functional.status, "incomparable");
    const codes = functional.condition_differences.map((item) => item.code);
    for (const code of ["TASK_MISMATCH", "DATA_MISMATCH", "VIEWPORT_MISMATCH"]) {
      assert.ok(codes.includes(code), code);
    }
    for (const item of functional.condition_differences) {
      assert.ok(item.message && item.message.length > 0, item.code);
    }
    assert.equal(functional.degradations.length, 1);
    assert.equal(functional.degradations[0].id, "catalog/test_lens#1");
    assert.equal(functional.degradations[0].observation, "candidate_worse");
    assert.equal(functional.attributions[0].attributed_to_design, false);
    assert.equal(functional.attribution.inference_status, "conditions_mismatched");
    assert.equal(functional.attribution.improvement_inferred, false);
    assert.match(functional.attribution.reason, /不能把差异归因于设计修改/);
  });
});

test("没有真人样本时保留用户体验与产品价值缺口且不给出比例", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeDecisionSide(
      dir,
      "baseline",
      decisionReview({ reviewStatus: "unverified", humanSamples: 0, notes: ["无有效真人首次独立尝试样本，真人理解未验证。"] }),
    );
    const candidateFile = await writeDecisionSide(
      dir,
      "candidate",
      decisionReview({
        runId: "run_cand_004",
        localRunId: "regression-cand-004",
        reviewStatus: "unverified",
        humanSamples: 0,
        notes: ["无有效真人首次独立尝试样本，真人理解未验证。"],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-decision",
      baselineFile,
      "--candidate-decision",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ux = report.dimensions.ux;
    assert.equal(ux.status, "insufficient_evidence");
    assert.equal(ux.comparable, true);
    assert.equal(ux.evidence_sufficient, false);
    assert.ok(ux.gaps.some((gap) => gap.includes("真人理解未验证")));
    assert.equal(ux.attribution.improvement_inferred, false);
    assert.equal(ux.attribution.causal_conclusion, null);
    assert.match(ux.attribution.reason, /保留假设/);
    for (const group of ux.groups) {
      assert.equal(group.baseline.metrics.false_release.rate, null);
      assert.equal(group.baseline.metrics.false_block.rate, null);
      assert.equal(group.candidate.metrics.false_release.rate, null);
      assert.equal(group.candidate.metrics.false_block.rate, null);
    }
    assert.equal(report.dimensions.product_value.status, "not_connected");
    assert.equal(report.dimensions.product_value.denominator_included, false);
    assert.ok(report.dimensions.product_value.gaps.some((gap) => gap.includes("产品价值")));
    assert.equal(report.dimension_summary.denominator, 1);
    assert.match(report.summary_zh, /证据不足/);
    assert.match(report.summary_zh, /产品价值/);
  });
});

test("评价规则或预期决定变化时并列误阻断原始计数且不归因设计", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeDecisionSide(
      dir,
      "baseline",
      decisionReview({
        policyId: "release-gate-v1",
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
        groups: [
          decisionGroup({ condition: "static_screenshot", label: "静态截图" }),
          decisionGroup({
            condition: "hands_on",
            label: "实操",
            expectedDecision: "block",
            validTasks: 2,
            participants: 2,
            falseRelease: { numerator: 1, denominator: 2, rate: 0.5 },
            decisionCorrect: { numerator: 1, denominator: 2, rate: 0.5 },
          }),
        ],
      }),
    );
    const candidateFile = await writeDecisionSide(
      dir,
      "candidate",
      decisionReview({
        runId: "run_cand_005",
        localRunId: "regression-cand-005",
        policyId: "release-gate-v2",
        humanSamples: 4,
        rawHumanRecords: 4,
        rawParticipants: 4,
        groups: [
          decisionGroup({
            condition: "static_screenshot",
            label: "静态截图",
            runId: "run_cand_005",
          }),
          decisionGroup({
            condition: "hands_on",
            label: "实操",
            runId: "run_cand_005",
            expectedDecision: "release",
            validTasks: 4,
            participants: 4,
            falseRelease: { numerator: 0, denominator: 0, rate: null },
            falseBlock: { numerator: 1, denominator: 4, rate: 0.25 },
            decisionCorrect: { numerator: 3, denominator: 4, rate: 0.75 },
          }),
        ],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-decision",
      baselineFile,
      "--candidate-decision",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ux = report.dimensions.ux;
    assert.equal(ux.comparable, false);
    assert.equal(ux.status, "incomparable");
    const codes = ux.condition_differences.map((item) => item.code);
    assert.ok(codes.includes("RULE_VERSION_MISMATCH"));
    assert.ok(codes.includes("GATE_REQUIREMENT_MISMATCH"));
    const handsOn = ux.groups.find((group) => group.condition === "hands_on");
    assert.deepEqual(handsOn.baseline.metrics.false_release, {
      numerator: 1,
      denominator: 2,
      rate: 0.5,
    });
    assert.deepEqual(handsOn.candidate.metrics.false_block, {
      numerator: 1,
      denominator: 4,
      rate: 0.25,
    });
    assert.match(report.summary_zh, /误阻断 基线 0\/0，候选 1\/4/);
    assert.equal(ux.attribution.inference_status, "conditions_mismatched");
    assert.equal(ux.attribution.improvement_inferred, false);
    assert.equal(ux.attribution.causal_conclusion, null);
    assert.match(ux.attribution.reason, /不能把真人差异归因于设计修改/);
    for (const attribution of ux.attributions) {
      assert.equal(attribution.attributed_to_design, false);
    }
  });
});

test("仅更改构建名时即使界面判定变化也不得宣称设计改善", async () => {
  await withTempDir(async (dir) => {
    const baselineVerification = verification({
      build: { id: "bld_same", version: "v1", commit: "commit-1" },
    });
    const candidateVerification = verification({
      runId: "run_cand_006",
      localRunId: "regression-cand-006",
      build: { id: "bld_same", version: "v1-renamed", commit: "commit-1" },
    });
    const baselineVerificationFile = await writeSide(dir, "baseline", baselineVerification);
    const candidateVerificationFile = await writeSide(
      dir,
      "candidate",
      candidateVerification,
    );
    const baselineUiFile = await writeUiSide(
      dir,
      "baseline",
      uiReview({
        scope: "all",
        results: [
          uiResult("list_scope", { scope: "all", text: "全量" }),
          uiResult("list_reminder", { scope: "all", status: "FAIL", text: "" }),
        ],
      }),
    );
    const candidateUiFile = await writeUiSide(
      dir,
      "candidate",
      uiReview({
        runId: "run_cand_006",
        localRunId: "regression-cand-006",
        scope: "all",
        results: [
          uiResult("list_scope", { run_id: "run_cand_006", scope: "all", text: "全量" }),
          uiResult("list_reminder", {
            run_id: "run_cand_006",
            scope: "all",
            status: "PASS",
            text: "仍需全量回归",
          }),
        ],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineVerificationFile,
      "--candidate-verification",
      candidateVerificationFile,
      "--baseline-ui",
      baselineUiFile,
      "--candidate-ui",
      candidateUiFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    assert.equal(report.build.relation, "same");
    assert.equal(report.build.name_changed, true);
    assert.equal(report.build.name_only_change, true);
    for (const id of ["functional", "ui"]) {
      const dimension = report.dimensions[id];
      assert.equal(
        dimension.condition_differences.some((item) => item.code === "BUILD_NAME_ONLY"),
        true,
        id,
      );
      assert.equal(dimension.attribution.inference_status, "same_actual_build", id);
      assert.equal(dimension.attribution.improvement_inferred, false, id);
      assert.match(dimension.attribution.reason, /同一实际构建/, id);
    }
    assert.equal(report.dimensions.ui.changes.length, 1);
    assert.equal(report.dimensions.ui.changes[0].id, "list_reminder");
    assert.equal(report.dimensions.ui.changes[0].observation, "candidate_better");
    assert.equal(report.dimensions.ui.attributions[0].attributed_to_design, false);
    assert.match(report.summary_zh, /仅更改构建名/);
    assert.match(report.summary_zh, /不能推断设计改善/);
  });
});

test("合并三维度对比时产品价值单列不参与分母且不改变封存文件", async () => {
  await withTempDir(async (dir) => {
    const baselineVerificationFile = await writeSide(
      dir,
      "baseline",
      verification({ gateDecision: "BLOCKED" }),
    );
    const candidateVerificationFile = await writeSide(
      dir,
      "candidate",
      verification({
        runId: "run_cand_007",
        localRunId: "regression-cand-007",
        build: { id: "bld_new", version: "v2", commit: "commit-2" },
        gateDecision: "CLEAR",
      }),
    );
    const baselineUiFile = await writeUiSide(
      dir,
      "baseline",
      uiReview({
        scope: "all",
        results: [
          uiResult("list_scope", { scope: "all", text: "全量" }),
          uiResult("report_analysis", {
            page: "report",
            report_kind: "analysis",
            scope: "all",
            status: "PASS",
            visibility: "reports",
            screenshot: null,
          }),
        ],
      }),
    );
    const candidateUiFile = await writeUiSide(
      dir,
      "candidate",
      uiReview({
        runId: "run_cand_007",
        localRunId: "regression-cand-007",
        scope: "all",
        results: [
          uiResult("list_scope", { run_id: "run_cand_007", scope: "all", text: "全量" }),
          uiResult("report_analysis", {
            run_id: "run_cand_007",
            page: "report",
            report_kind: "analysis",
            scope: "all",
            status: "PASS",
            visibility: "reports",
            screenshot: null,
          }),
        ],
      }),
    );
    const baselineDecisionFile = await writeDecisionSide(
      dir,
      "baseline",
      decisionReview({
        target: { scope: "all" },
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
        groups: [
          decisionGroup({ condition: "static_screenshot", label: "静态截图" }),
          decisionGroup({
            condition: "hands_on",
            label: "实操",
            validTasks: 2,
            participants: 2,
            falseRelease: { numerator: 1, denominator: 2, rate: 0.5 },
            decisionCorrect: { numerator: 1, denominator: 2, rate: 0.5 },
          }),
        ],
      }),
    );
    const candidateDecisionFile = await writeDecisionSide(
      dir,
      "candidate",
      decisionReview({
        runId: "run_cand_007",
        localRunId: "regression-cand-007",
        target: { scope: "all" },
        humanSamples: 2,
        rawHumanRecords: 2,
        rawParticipants: 2,
        groups: [
          decisionGroup({
            condition: "static_screenshot",
            label: "静态截图",
            runId: "run_cand_007",
          }),
          decisionGroup({
            condition: "hands_on",
            label: "实操",
            runId: "run_cand_007",
            validTasks: 2,
            participants: 2,
            falseRelease: { numerator: 0, denominator: 2, rate: 0 },
            decisionCorrect: { numerator: 2, denominator: 2, rate: 1 },
          }),
        ],
      }),
    );
    const sealedBaseline = path.join(dir, "baseline", "result.json");
    const sealedCandidate = path.join(dir, "candidate", "analysis.md");
    await writeFile(sealedBaseline, '{"sealed":"baseline"}\n', "utf8");
    await writeFile(sealedCandidate, "# 封存分析报告\n", "utf8");
    const before = new Map();
    for (const file of [
      baselineVerificationFile,
      candidateVerificationFile,
      baselineUiFile,
      candidateUiFile,
      baselineDecisionFile,
      candidateDecisionFile,
      sealedBaseline,
      sealedCandidate,
    ]) {
      before.set(file, await readFile(file));
    }
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineVerificationFile,
      "--candidate-verification",
      candidateVerificationFile,
      "--baseline-ui",
      baselineUiFile,
      "--candidate-ui",
      candidateUiFile,
      "--baseline-decision",
      baselineDecisionFile,
      "--candidate-decision",
      candidateDecisionFile,
      "--output-dir",
      outputDir,
      "--json",
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    assert.deepEqual(report.dimension_summary.connected, ["functional", "ui", "ux"]);
    assert.deepEqual(report.dimension_summary.not_connected, ["product_value"]);
    assert.equal(report.dimension_summary.denominator, 3);
    assert.equal(report.dimensions.functional.status, "compared");
    assert.equal(report.dimensions.ui.status, "compared");
    assert.equal(report.dimensions.ux.status, "compared");
    assert.equal(report.dimensions.product_value.status, "not_connected");
    assert.equal(report.dimensions.product_value.denominator_included, false);
    assert.ok(report.dimensions.product_value.gaps.some((gap) => gap.includes("产品价值")));
    assert.equal(report.sealed.baseline.gate_decision, "BLOCKED");
    assert.equal(report.sealed.candidate.gate_decision, "CLEAR");
    assert.equal(report.inputs.length, 6);
    for (const input of report.inputs) assert.equal(input.unchanged, true);
    assert.match(report.summary_zh, /未接入/);
    assert.match(report.summary_zh, /产品价值/);
    assert.match(report.summary_zh, /现有 CI 退出码含义/);
    assert.equal(JSON.parse(result.stdout).kind, "design-comparison");
    for (const [file, bytes] of before) {
      assert.deepEqual(await readFile(file), bytes, file);
    }
  });
});

test("仅界面核对缺少任务与数据身份时不可比", async () => {
  await withTempDir(async (dir) => {
    const legacyReview = (overrides) => {
      const review = uiReview(overrides);
      delete review.task;
      delete review.data;
      return review;
    };
    const baselineFile = await writeUiSide(
      dir,
      "baseline",
      legacyReview({ results: [uiResult("list_scope", { text: "选定行（1 行）" })] }),
    );
    const candidateFile = await writeUiSide(
      dir,
      "candidate",
      legacyReview({
        runId: "run_cand_012",
        localRunId: "regression-cand-012",
        results: [uiResult("list_scope", { run_id: "run_cand_012", text: "选定行（1 行）" })],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-ui",
      baselineFile,
      "--candidate-ui",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ui = report.dimensions.ui;
    assert.equal(ui.comparable, false);
    assert.equal(ui.status, "incomparable");
    const codes = ui.condition_differences.map((item) => item.code);
    assert.ok(codes.includes("TASK_MISMATCH"), JSON.stringify(codes));
    assert.ok(codes.includes("DATA_MISMATCH"), JSON.stringify(codes));
    const taskCondition = ui.conditions.find((item) => item.id === "task");
    const dataCondition = ui.conditions.find((item) => item.id === "data");
    assert.equal(taskCondition.required, true);
    assert.equal(taskCondition.matched, false);
    assert.equal(dataCondition.required, true);
    assert.equal(dataCondition.matched, false);
  });
});

test("仅界面核对任务或数据范围不同时不可比", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeUiSide(
      dir,
      "baseline",
      uiReview({ results: [uiResult("list_scope", { text: "选定行（1 行）" })] }),
    );
    const candidateFile = await writeUiSide(
      dir,
      "candidate",
      uiReview({
        runId: "run_cand_013",
        localRunId: "regression-cand-013",
        task: { system_id: "test-lens", suite_id: "other-suite", suite_version: 1 },
        data: {
          scope: "selected",
          selection: { kind: "selected", pairs: ["catalog/other_row"] },
          input_rows: ["catalog/other_row"],
          trials: 1,
        },
        results: [uiResult("list_scope", { run_id: "run_cand_013", text: "选定行（1 行）" })],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-ui",
      baselineFile,
      "--candidate-ui",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ui = report.dimensions.ui;
    assert.equal(ui.comparable, false);
    const codes = ui.condition_differences.map((item) => item.code);
    assert.ok(codes.includes("TASK_MISMATCH"), JSON.stringify(codes));
    assert.ok(codes.includes("DATA_MISMATCH"), JSON.stringify(codes));
  });
});

test("界面核对来自其他运行时不与核对清单对应运行可比", async () => {
  await withTempDir(async (dir) => {
    const baselineVerificationFile = await writeSide(
      dir,
      "baseline",
      verification({ scope: "all" }),
    );
    const candidateVerificationFile = await writeSide(
      dir,
      "candidate",
      verification({
        runId: "run_cand_011",
        localRunId: "regression-cand-011",
        build: { id: "bld_new", version: "v2", commit: "commit-2" },
        scope: "all",
      }),
    );
    const baselineUiFile = await writeUiSide(
      dir,
      "baseline",
      uiReview({
        scope: "all",
        results: [uiResult("list_scope", { scope: "all", text: "全量" })],
      }),
    );
    const candidateUiFile = await writeUiSide(
      dir,
      "candidate",
      uiReview({
        runId: "run_other_999",
        localRunId: "regression-other-999",
        scope: "all",
        results: [
          uiResult("list_scope", { run_id: "run_other_999", scope: "all", text: "范围 全量" }),
        ],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineVerificationFile,
      "--candidate-verification",
      candidateVerificationFile,
      "--baseline-ui",
      baselineUiFile,
      "--candidate-ui",
      candidateUiFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ui = report.dimensions.ui;
    assert.equal(ui.comparable, false);
    assert.equal(ui.status, "incomparable");
    const runCondition = ui.conditions.find((item) => item.id === "run_id");
    assert.ok(runCondition, "缺少运行身份条件");
    assert.equal(runCondition.required, true);
    assert.equal(runCondition.matched, false);
    assert.equal(runCondition.candidate.ui_run_id, "run_other_999");
    assert.equal(runCondition.candidate.verification_run_id, "run_cand_011");
    assert.ok(
      ui.condition_differences.some((item) => item.code === "RUN_ID_MISMATCH"),
      JSON.stringify(ui.condition_differences),
    );
    assert.equal(ui.attribution.inference_status, "conditions_mismatched");
    assert.equal(ui.attribution.improvement_inferred, false);
    assert.equal(ui.attributions[0].attributed_to_design, false);
  });
});

test("界面视口或规则版本不一致时退化不归因设计", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeUiSide(
      dir,
      "baseline",
      uiReview({
        results: [uiResult("list_scope", { text: "选定行（1 行）" })],
      }),
    );
    const candidateFile = await writeUiSide(
      dir,
      "candidate",
      uiReview({
        runId: "run_cand_008",
        localRunId: "regression-cand-008",
        viewport: { width: 1440, height: 900 },
        checkVersion: "ui-review-v2",
        results: [
          uiResult("list_scope", {
            run_id: "run_cand_008",
            status: "FAIL",
            reason_code: "TEXT_MISMATCH",
            reason: "页面文字与预期不符",
            text: "全量",
          }),
        ],
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-ui",
      baselineFile,
      "--candidate-ui",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    const ui = report.dimensions.ui;
    assert.equal(ui.comparable, false);
    assert.equal(ui.status, "incomparable");
    const codes = ui.condition_differences.map((item) => item.code);
    for (const code of ["RULE_VERSION_MISMATCH", "VIEWPORT_MISMATCH"]) {
      assert.ok(codes.includes(code), code);
    }
    assert.equal(ui.degradations.length, 1);
    assert.equal(ui.degradations[0].observation, "candidate_worse");
    assert.equal(ui.attributions[0].attributed_to_design, false);
    assert.equal(ui.attribution.inference_status, "conditions_mismatched");
    assert.equal(ui.attribution.improvement_inferred, false);
    assert.match(ui.attribution.reason, /不能把界面差异归因于设计修改/);
  });
});

test("输入在比较过程中变化时拒绝写出声称未变的报告", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeSide(dir, "baseline", verification());
    const candidateFile = await writeSide(
      dir,
      "candidate",
      verification({ runId: "run_cand_017", localRunId: "regression-cand-017" }),
    );
    const baselineBytes = await readFile(baselineFile);
    const candidateBytes = await readFile(candidateFile);
    const sha256 = (buffer) => createHash("sha256").update(buffer).digest("hex");
    const report = await buildDesignComparison({
      baselineVerification: JSON.parse(baselineBytes.toString("utf8")),
      candidateVerification: JSON.parse(candidateBytes.toString("utf8")),
      baselineVerificationFile: baselineFile,
      candidateVerificationFile: candidateFile,
    });
    await writeFile(
      baselineFile,
      `${JSON.stringify(verification({ gateDecision: "BLOCKED" }), null, 2)}\n`,
      "utf8",
    );
    const outputDir = path.join(dir, "comparison");
    await assert.rejects(
      () =>
        writeDesignComparison({
          outputDir,
          report,
          inputFiles: [
            {
              role: "baseline_verification",
              file: baselineFile,
              sha256: sha256(baselineBytes),
            },
            {
              role: "candidate_verification",
              file: candidateFile,
              sha256: sha256(candidateBytes),
            },
          ],
        }),
      /发生变化/,
    );
    await assert.rejects(() => readFile(path.join(outputDir, "design-comparison.json")));
    await assert.rejects(() => readFile(path.join(outputDir, "design-comparison.md")));
  });
});

test("输出目录必须独立，不能与输入或封存文件同目录", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeSide(dir, "baseline", verification());
    const candidateFile = await writeSide(
      dir,
      "candidate",
      verification({ runId: "run_cand_009", localRunId: "regression-cand-009" }),
    );
    const before = await readFile(baselineFile);
    const result = runCompareDesign([
      "--baseline-verification",
      baselineFile,
      "--candidate-verification",
      candidateFile,
      "--output-dir",
      path.dirname(baselineFile),
    ]);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /输出目录必须独立/);
    assert.deepEqual(await readFile(baselineFile), before);
    await assert.rejects(() => readFile(path.join(path.dirname(baselineFile), "design-comparison.json")));
  });
});

test("两次同构建自测记录不同且未登记提交时不能推断设计改善", async () => {
  await withTempDir(async (dir) => {
    const baselineFile = await writeSide(
      dir,
      "baseline",
      verification({ build: { id: "bld_instance_a", version: "worktree", commit: null } }),
    );
    const candidateFile = await writeSide(
      dir,
      "candidate",
      verification({
        runId: "run_cand_010",
        localRunId: "regression-cand-010",
        build: { id: "bld_instance_b", version: "worktree", commit: null },
      }),
    );
    const outputDir = path.join(dir, "comparison");
    const result = runCompareDesign([
      "--baseline-verification",
      baselineFile,
      "--candidate-verification",
      candidateFile,
      "--output-dir",
      outputDir,
    ]);
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(await readFile(path.join(outputDir, "design-comparison.json"), "utf8"));
    assert.equal(report.build.relation, "unknown");
    const functional = report.dimensions.functional;
    assert.equal(functional.attribution.inference_status, "build_identity_unknown");
    assert.equal(functional.attribution.improvement_inferred, false);
    assert.match(functional.attribution.reason, /无法确认端点对应的实际构建/);
    assert.match(functional.attribution.reason, /不能推断设计改善/);
    assert(
      functional.condition_differences.some((item) => item.code === "BUILD_UNVERIFIED"),
    );
    assert.match(report.summary_zh, /实际构建未确认，不能推断设计改善/);
  });
});
