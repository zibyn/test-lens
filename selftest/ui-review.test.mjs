import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { serveFrontend } from "../frontend/tests/serve.mjs";
import { buildUiReview } from "../runner/analysis/lib/ui-review.js";
import { launchChromium } from "../runner/lib/browser.js";
import { startIsolatedPlatform } from "../runner/lib/isolated-platform.js";
import { PlatformClient } from "../runner/lib/platform.js";
import suite from "./suite.json" with { type: "json" };
import { probeRunUi } from "./ui-probe.mjs";

const RUN_ID = "run_selected_001";
const LOCAL_RUN_ID = "regression-test-001";
const VIEWPORT = { width: 1280, height: 720 };

function target(overrides = {}) {
  const region = overrides.region ?? { x: 16, y: 24, width: 180, height: 32 };
  return {
    present: true,
    text: "",
    value: null,
    visibility: "first_visible",
    occlusion: "visible",
    occluded_by: null,
    geometry: region,
    scroll: { x: 0, y: 0 },
    viewport: VIEWPORT,
    screenshot: { file: overrides.file ?? "run-list.png", region },
    error: null,
    ...overrides,
  };
}

function selectedObservation() {
  const listFile = "run-list.png";
  const detailFile = "run-detail.png";
  return {
    version: 1,
    kind: "selftest-ui-observations",
    run_id: RUN_ID,
    local_run_id: LOCAL_RUN_ID,
    scope: "selected",
    viewport: VIEWPORT,
    browser_version: "chromium 140.0.0.0",
    targets: {
      list_run_id: target({
        file: listFile,
        value: `/runs/${RUN_ID}`,
        text: RUN_ID,
      }),
      list_scope: target({ file: listFile, text: "指定样例（1 个样例）" }),
      list_pass_count: target({ file: listFile, text: "1/1 通过" }),
      list_reminder: target({ file: listFile, text: "指定样例仍需全量测试" }),
      detail_run_id: target({
        file: detailFile,
        value: `/runs/${RUN_ID}`,
        text: RUN_ID,
      }),
      detail_conclusion: target({ file: detailFile, text: "当前范围通过" }),
      detail_scope: target({ file: detailFile, text: "范围 指定样例（1 个样例）" }),
      detail_progress: target({ file: detailFile, text: "进度 1 / 1" }),
      detail_warning: target({ file: detailFile, text: "指定样例属于局部范围" }),
      detail_report_links: target({ file: detailFile, text: "下载测试报告（单次）" }),
    },
    reports: {
      test: {
        file: "test.md",
        run_id_present: true,
        scope_label: "selected",
        partial_notice: true,
      },
      analysis: {
        file: "analysis.md",
        run_id_present: true,
        scope_label: "selected",
        partial_notice: true,
      },
    },
    error: null,
  };
}

function selectedVerification() {
  return {
    version: 1,
    kind: "selftest-verification",
    status: "PASS",
    runs: [
      {
        local_run_id: LOCAL_RUN_ID,
        run_id: RUN_ID,
        scope: "selected",
        selection: {
          kind: "selected",
          pairs: [{ case_id: "catalog", row_id: "test_lens" }],
        },
        state: "FINISHED",
        gate_decision: "CLEAR",
        viewport: VIEWPORT,
        browser_version: "chromium 140.0.0.0",
        trials: [
          { case_id: "catalog", row_id: "test_lens", rep: 1, verdict: "PASS" },
        ],
        files: { test_report: "test.md", analysis_report: "analysis.md" },
      },
    ],
  };
}

test("选定行通过时界面规则要求列表、详情和报告均显示全量回归提示", () => {
  const review = buildUiReview({
    verification: selectedVerification(),
    observations: selectedObservation(),
  });
  assert.equal(review.kind, "ui-review");
  assert.equal(review.check_version, "ui-review-v1");
  assert.equal(review.run_id, RUN_ID);
  assert.equal(review.local_run_id, LOCAL_RUN_ID);
  assert.equal(review.scope, "selected");
  assert.deepEqual(review.viewport, VIEWPORT);
  assert.equal(review.dimensions.functional.status, "PASS");
  assert.equal(review.dimensions.functional.passed, 1);
  assert.equal(review.dimensions.functional.planned, 1);
  assert.equal(review.dimensions.ui.status, "PASS");

  const results = Object.fromEntries(review.results.map((item) => [item.id, item]));
  for (const id of [
    "list_run_id",
    "list_scope",
    "list_pass_count",
    "list_reminder",
    "detail_run_id",
    "detail_scope",
    "detail_progress",
    "detail_warning",
    "report_test",
    "report_analysis",
  ]) {
    assert.equal(results[id]?.status, "PASS", id);
    assert.equal(results[id].run_id, RUN_ID, id);
    assert.equal(results[id].scope, "selected", id);
  }
  assert.equal(results.list_reminder.expected, "present");
  assert.equal(results.list_reminder.visibility, "first_visible");
  assert.deepEqual(results.list_reminder.screenshot, {
    file: "run-list.png",
    region: { x: 16, y: 24, width: 180, height: 32 },
  });
  assert.equal(results.detail_warning.screenshot.file, "run-detail.png");
  assert.equal(results.detail_warning.visibility, "first_visible");
  assert.equal(results.report_test.partial_notice, true);
  assert.equal(results.report_analysis.partial_notice, true);

  assert.ok(review.evidence.length > 0);
  for (const result of review.results) {
    assert.ok(result.evidence_refs.length > 0, result.id);
    for (const ref of result.evidence_refs) {
      const entry = review.evidence.find((item) => item.ref === ref);
      assert.ok(entry, `${result.id} 引用缺失 ${ref}`);
      assert.equal(entry.dimension, result.dimension, ref);
    }
  }
});

function fullObservation() {
  const listFile = "run-list.png";
  const detailFile = "run-detail.png";
  const absent = (file) =>
    target({
      present: false,
      text: "",
      visibility: "not_shown",
      occlusion: "unknown",
      geometry: null,
      screenshot: { file, region: { x: 0, y: 0, width: 1280, height: 720 } },
    });
  return {
    version: 1,
    kind: "selftest-ui-observations",
    run_id: "run_full_001",
    local_run_id: "regression-full-001",
    scope: "all",
    viewport: VIEWPORT,
    browser_version: "chromium 140.0.0.0",
    targets: {
      list_run_id: target({ file: listFile, value: "/runs/run_full_001", text: "run_full_001" }),
      list_scope: target({ file: listFile, text: "全量测试" }),
      list_pass_count: target({ file: listFile, text: "5/5 通过" }),
      list_reminder: absent(listFile),
      detail_run_id: target({ file: detailFile, value: "/runs/run_full_001", text: "run_full_001" }),
      detail_conclusion: target({ file: detailFile, text: "当前范围通过" }),
      detail_scope: target({ file: detailFile, text: "范围 全量测试" }),
      detail_progress: target({ file: detailFile, text: "进度 5 / 5" }),
      detail_warning: absent(detailFile),
      detail_report_links: target({ file: detailFile, text: "下载测试报告（单次）" }),
    },
    reports: {
      test: { file: "test.md", run_id_present: true, scope_label: "all", partial_notice: false },
      analysis: { file: "analysis.md", run_id_present: true, scope_label: "all", partial_notice: false },
    },
    error: null,
  };
}

function fullVerification() {
  return {
    version: 1,
    kind: "selftest-verification",
    status: "PASS",
    runs: [
      {
        local_run_id: "regression-full-001",
        run_id: "run_full_001",
        scope: "all",
        selection: { kind: "all" },
        state: "FINISHED",
        gate_decision: "CLEAR",
        viewport: VIEWPORT,
        browser_version: "chromium 140.0.0.0",
        trials: [
          ["catalog", "test_lens"],
          ["suite", "published"],
          ["health", "database"],
          ["health", "redis"],
          ["health", "storage"],
        ].map(([case_id, row_id]) => ({ case_id, row_id, rep: 1, verdict: "PASS" })),
        files: { test_report: "test.md", analysis_report: "analysis.md" },
      },
    ],
  };
}

test("全量运行的界面预期不要求局部回归提示且显示全量范围", () => {
  const review = buildUiReview({
    verification: fullVerification(),
    observations: fullObservation(),
  });
  assert.equal(review.status ?? review.dimensions.ui.status, "PASS");
  assert.equal(review.scope, "all");
  assert.equal(review.dimensions.functional.status, "PASS");
  assert.equal(review.dimensions.functional.passed, 5);
  assert.equal(review.dimensions.functional.planned, 5);
  assert.equal(review.dimensions.ui.status, "PASS");
  const results = Object.fromEntries(review.results.map((item) => [item.id, item]));
  assert.equal(results.list_scope.status, "PASS");
  assert.equal(results.list_pass_count.status, "PASS");
  assert.equal(results.list_reminder.expected, "absent");
  assert.equal(results.list_reminder.status, "PASS");
  assert.equal(results.list_reminder.visibility, "not_shown");
  assert.equal(results.detail_warning.expected, "absent");
  assert.equal(results.detail_warning.status, "PASS");
  assert.equal(results.report_test.partial_notice, false);
  assert.equal(results.report_analysis.partial_notice, false);
  assert.equal(results.report_test.status, "PASS");
  assert.equal(results.report_analysis.status, "PASS");
});

test("界面规则区分遮挡、未显示和无法采集且不覆盖功能与范围", () => {
  const cases = [
    {
      name: "遮挡",
      mutate(observation) {
        observation.targets.list_reminder.occlusion = "occluded";
        observation.targets.list_reminder.occluded_by = "div.overlay";
      },
      id: "list_reminder",
      status: "FAIL",
      reasonCode: "OCCLUDED",
      uiStatus: "FAIL",
    },
    {
      name: "移除文案",
      mutate(observation) {
        observation.targets.detail_warning = {
          ...target({ file: "run-detail.png" }),
          present: false,
          text: "",
          visibility: "not_shown",
          occlusion: "unknown",
          geometry: null,
          screenshot: { file: "run-detail.png", region: { x: 0, y: 0, width: 1280, height: 720 } },
        };
      },
      id: "detail_warning",
      status: "FAIL",
      reasonCode: "NOT_SHOWN",
      uiStatus: "FAIL",
    },
    {
      name: "无法采集",
      mutate(observation) {
        observation.targets.detail_warning = {
          ...target({ file: "run-detail.png" }),
          present: false,
          text: "",
          visibility: "unavailable",
          geometry: null,
          screenshot: null,
          error: "页面不可用，无法采集",
        };
      },
      id: "detail_warning",
      status: "UNKNOWN",
      reasonCode: "UNAVAILABLE",
      uiStatus: "UNKNOWN",
    },
  ];
  for (const testCase of cases) {
    const observations = selectedObservation();
    testCase.mutate(observations);
    const review = buildUiReview({
      verification: selectedVerification(),
      observations,
    });
    assert.equal(review.scope, "selected", testCase.name);
    assert.equal(review.dimensions.functional.status, "PASS", testCase.name);
    assert.equal(review.dimensions.functional.passed, 1, testCase.name);
    assert.equal(review.dimensions.ui.status, testCase.uiStatus, testCase.name);
    const result = review.results.find((item) => item.id === testCase.id);
    assert.equal(result.status, testCase.status, testCase.name);
    assert.equal(result.reason_code, testCase.reasonCode, testCase.name);
    assert.ok(result.reason, testCase.name);
  }
});

test("标明首次可见和滚动后可见，缺视口或几何证据时不声称首屏可见", () => {
  const scrolled = selectedObservation();
  scrolled.targets.detail_warning = target({
    file: "run-detail.png",
    text: "指定样例属于局部范围",
    visibility: "after_scroll_visible",
    geometry: { x: 120, y: 380, width: 320, height: 32 },
    scroll: { x: 0, y: 240 },
    screenshot: { file: "run-detail-detail_warning.png", region: { x: 120, y: 380, width: 320, height: 32 } },
  });
  const scrolledReview = buildUiReview({
    verification: selectedVerification(),
    observations: scrolled,
  });
  const scrolledResult = scrolledReview.results.find((item) => item.id === "detail_warning");
  assert.equal(scrolledResult.status, "PASS");
  assert.equal(scrolledResult.visibility, "after_scroll_visible");
  assert.equal(scrolledResult.screenshot.file, "run-detail-detail_warning.png");

  for (const missing of ["viewport", "geometry"]) {
    const observations = selectedObservation();
    observations.targets.detail_warning = target({
      file: "run-detail.png",
      text: "指定样例属于局部范围",
      visibility: "first_visible",
    });
    if (missing === "viewport") {
      observations.viewport = null;
      observations.targets.detail_warning.viewport = null;
    } else {
      observations.targets.detail_warning.geometry = null;
    }
    const review = buildUiReview({
      verification: selectedVerification(),
      observations,
    });
    const result = review.results.find((item) => item.id === "detail_warning");
    assert.notEqual(result.visibility, "first_visible", missing);
    assert.equal(result.visibility, "unverified", missing);
    assert.equal(result.status, "UNKNOWN", missing);
    assert.equal(result.reason_code, "MISSING_GEOMETRY", missing);
    assert.match(result.reason, /视口或几何/, missing);
  }

  const invalidAfterScroll = [
    {
      name: "视口缺少尺寸",
      mutate(observations) {
        observations.viewport = {};
        observations.targets.detail_warning.viewport = {};
      },
    },
    {
      name: "几何缺少尺寸",
      mutate(observations) {
        observations.targets.detail_warning.geometry = {};
      },
    },
    {
      name: "几何不在视口内",
      mutate(observations) {
        observations.targets.detail_warning.geometry = {
          x: 2000,
          y: 1000,
          width: 300,
          height: 32,
        };
      },
    },
  ];
  for (const invalid of invalidAfterScroll) {
    const observations = selectedObservation();
    observations.targets.detail_warning = target({
      file: "run-detail.png",
      text: "指定样例属于局部范围",
      visibility: "after_scroll_visible",
      geometry: { x: 120, y: 380, width: 320, height: 32 },
      scroll: { x: 0, y: 240 },
    });
    invalid.mutate(observations);
    const review = buildUiReview({
      verification: selectedVerification(),
      observations,
    });
    const result = review.results.find((item) => item.id === "detail_warning");
    assert.notEqual(result.visibility, "after_scroll_visible", invalid.name);
    assert.equal(result.visibility, "unverified", invalid.name);
    assert.equal(result.status, "UNKNOWN", invalid.name);
    assert.equal(result.reason_code, "MISSING_GEOMETRY", invalid.name);
    assert.match(result.reason, /视口或几何/, invalid.name);
  }
});

test("范围、通过次数或报告提示不符时界面判定失败并保留原运行范围与功能结果", () => {
  const wrongReminder = fullObservation();
  wrongReminder.targets.list_reminder = target({
    file: "run-list.png",
    text: "指定样例仍需全量测试",
  });
  const unexpected = buildUiReview({
    verification: fullVerification(),
    observations: wrongReminder,
  });
  assert.equal(unexpected.scope, "all");
  assert.equal(unexpected.dimensions.functional.status, "PASS");
  assert.equal(unexpected.dimensions.functional.passed, 5);
  assert.equal(unexpected.dimensions.ui.status, "FAIL");
  const reminder = unexpected.results.find((item) => item.id === "list_reminder");
  assert.equal(reminder.status, "FAIL");
  assert.equal(reminder.reason_code, "UNEXPECTED_SHOWN");

  const wrongReport = selectedObservation();
  wrongReport.targets.list_pass_count.text = "2/2 通过";
  wrongReport.reports.test.partial_notice = false;
  wrongReport.reports.analysis.run_id_present = false;
  const mismatch = buildUiReview({
    verification: selectedVerification(),
    observations: wrongReport,
  });
  assert.equal(mismatch.scope, "selected");
  assert.equal(mismatch.dimensions.functional.status, "PASS");
  assert.equal(mismatch.dimensions.functional.passed, 1);
  assert.equal(mismatch.dimensions.ui.status, "FAIL");
  assert.equal(
    mismatch.results.find((item) => item.id === "list_pass_count").reason_code,
    "TEXT_MISMATCH",
  );
  assert.equal(mismatch.results.find((item) => item.id === "report_test").status, "FAIL");
  assert.equal(mismatch.results.find((item) => item.id === "report_analysis").status, "FAIL");
});

test("同一份证据只评价一个维度，界面退化不覆盖功能判定", () => {
  const observations = selectedObservation();
  observations.targets.list_reminder = {
    ...target({ file: "run-list.png" }),
    present: false,
    visibility: "not_shown",
    geometry: null,
    screenshot: { file: "run-list.png", region: { x: 0, y: 0, width: 1280, height: 720 } },
  };
  observations.functional_status = "FAIL";
  const review = buildUiReview({
    verification: selectedVerification(),
    observations,
  });
  assert.equal(review.dimensions.functional.status, "PASS");
  assert.equal(review.dimensions.functional.passed, 1);
  assert.equal(review.scope, "selected");
  assert.equal(review.dimensions.ui.status, "FAIL");
  const dimensionsByRef = new Map();
  for (const entry of review.evidence) {
    assert.ok(["functional", "ui"].includes(entry.dimension), entry.ref);
    assert.equal(dimensionsByRef.has(entry.ref), false, `证据重复引用 ${entry.ref}`);
    dimensionsByRef.set(entry.ref, entry.dimension);
  }
  for (const result of review.results) {
    for (const ref of result.evidence_refs) {
      assert.equal(dimensionsByRef.get(ref), result.dimension, ref);
    }
  }
  const functionalRefs = new Set(review.dimensions.functional.evidence_refs);
  const uiRefs = new Set(review.dimensions.ui.evidence_refs);
  assert.equal([...functionalRefs].some((ref) => uiRefs.has(ref)), false);
  assert.equal(
    review.evidence.filter((entry) => functionalRefs.has(entry.ref)).every(
      (entry) => entry.kind === "sealed_verification",
    ),
    true,
  );
  assert.equal(
    review.evidence.filter((entry) => uiRefs.has(entry.ref)).every(
      (entry) => entry.dimension === "ui",
    ),
    true,
  );
});


async function seedSelectedRun() {
  const platform = await startIsolatedPlatform({ label: "ui_review" });
  const api = new PlatformClient(platform.baseUrl);
  const server = await serveFrontend(platform.baseUrl);
  const origin = new URL(server.resolvedUrls.local[0]).origin;
  const { browser } = await launchChromium();
  const cleanup = async () => {
    await browser.close().catch(() => {});
    await server.close().catch(() => {});
    await platform.stop();
  };
  try {
    const createdSystem = await api.createSystem({ id: "test-lens", name: "Test Lens" });
    assert.equal(createdSystem.status, 201);
    const createdBuild = await api.createBuild("test-lens", { build: "worktree" });
    assert.equal(createdBuild.status, 201);
    const saved = await api.saveSuiteVersion("test-lens-selftest", suite);
    assert.equal(saved.status, 201);
    const build = createdBuild.data;
    const row = { case_id: "catalog", row_id: "test_lens" };
    const run = await api.importRun(
      {
        system_id: "test-lens",
        build_id: build.id,
        suite: { id: "test-lens-selftest", version: 1 },
        repeats: 1,
        selection: { kind: "selected", pairs: [row] },
        source_label: "ui-review-fault-test",
        observations: [
          {
            ...row,
            rep: 1,
            source_id: "ui-review-fault-1",
            evidence: [
              {
                source: "system",
                step: 1,
                object: "test-lens",
                observed_at_ms: Date.now(),
                facts: { name: "Test Lens" },
              },
              {
                source: "build",
                step: 2,
                object: "test-lens",
                observed_at_ms: Date.now(),
                facts: { id: build.id, version: "worktree", matches: true },
              },
            ],
          },
        ],
      },
      "ui-review-fault-test-1",
    );
    const runDetail = await api.getRun(run.id);
    const gate = await api.getGateDecision(run.id);
    const trials = await api.listTrials(run.id);
    const testReport = await api.getReport(run.id, "test");
    const analysisReport = await api.getReport(run.id, "analysis");
    const verification = {
      version: 1,
      kind: "selftest-verification",
      status: "PASS",
      runs: [
        {
          local_run_id: "ui-review-local",
          run_id: run.id,
          scope: runDetail.selection.kind === "all" ? "all" : "selected",
          selection: runDetail.selection,
          state: runDetail.state,
          gate_decision: gate.decision,
          viewport: { width: 1280, height: 720 },
          browser_version: `chromium ${browser.version()}`,
          trials: trials.items.map((trial) => ({
            case_id: trial.case_id,
            row_id: trial.row_id,
            rep: trial.rep,
            verdict: trial.verdict,
          })),
          files: { test_report: "test.md", analysis_report: "analysis.md" },
        },
      ],
    };
    return {
      platform,
      browser,
      origin,
      runId: run.id,
      verification,
      reportTexts: { test: testReport, analysis: analysisReport },
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

test("未知或缺失的门禁结论不得按预期通过核对详情结论", () => {
  const variants = [
    {
      name: "未知门禁结论",
      mutate(run) {
        run.gate_decision = "PENDING";
      },
    },
    {
      name: "缺失门禁结论",
      mutate(run) {
        delete run.gate_decision;
      },
    },
    {
      name: "门禁结论为空",
      mutate(run) {
        run.gate_decision = null;
      },
    },
  ];
  for (const variant of variants) {
    const verification = selectedVerification();
    variant.mutate(verification.runs[0]);
    const review = buildUiReview({
      verification,
      observations: selectedObservation(),
    });
    const result = review.results.find((item) => item.id === "detail_conclusion");
    assert.equal(result.status, "UNKNOWN", variant.name);
    assert.notEqual(result.expected, "通过", variant.name);
    assert.equal(review.dimensions.ui.status, "UNKNOWN", variant.name);
    assert.ok(result.reason, variant.name);
  }
});

test("任意预期显示的页面观察被遮挡时判定失败且不影响功能结果", () => {
  for (const id of ["list_run_id", "detail_conclusion"]) {
    const observations = selectedObservation();
    observations.targets[id].occlusion = "occluded";
    observations.targets[id].occluded_by = "div.overlay";
    const review = buildUiReview({
      verification: selectedVerification(),
      observations,
    });
    assert.equal(review.dimensions.functional.status, "PASS", id);
    assert.equal(review.dimensions.ui.status, "FAIL", id);
    const result = review.results.find((item) => item.id === id);
    assert.equal(result.status, "FAIL", id);
    assert.equal(result.reason_code, "OCCLUDED", id);
    assert.ok(result.reason, id);
  }
});

test("运行 ID 与本地运行 ID 必须指向同一核对运行，跨运行观察不得借用其他运行证据", () => {
  const verification = selectedVerification();
  const otherRun = {
    ...verification.runs[0],
    run_id: "run_other_001",
    local_run_id: "regression-other-001",
  };
  verification.runs.push(otherRun);

  const mismatchCases = [
    {
      name: "run_id 指向其他运行而 local_run_id 指向本运行",
      mutate(observations) {
        observations.run_id = "run_other_001";
      },
    },
    {
      name: "local_run_id 指向其他运行而 run_id 指向本运行",
      mutate(observations) {
        observations.local_run_id = "regression-other-001";
      },
    },
    {
      name: "run_id 不存在于核对清单",
      mutate(observations) {
        observations.run_id = "run_missing_999";
      },
    },
    {
      name: "local_run_id 不存在于核对清单",
      mutate(observations) {
        observations.local_run_id = "regression-missing";
      },
    },
  ];
  for (const mismatch of mismatchCases) {
    const observations = selectedObservation();
    mismatch.mutate(observations);
    assert.throws(
      () => buildUiReview({ verification, observations }),
      /运行/,
      mismatch.name,
    );
  }

  const localOnly = selectedObservation();
  localOnly.run_id = null;
  assert.equal(
    buildUiReview({ verification, observations: localOnly }).run_id,
    RUN_ID,
  );
  const runIdOnly = selectedObservation();
  runIdOnly.local_run_id = null;
  assert.equal(
    buildUiReview({ verification, observations: runIdOnly }).run_id,
    RUN_ID,
  );
});

test("实际页面故障注入区分遮挡、未显示与无法采集且保留功能和范围", async () => {
  const project = await seedSelectedRun();
  const captureDir = await mkdtemp(path.join(os.tmpdir(), "test-lens-ui-review-"));
  try {
    assert.equal(project.verification.runs[0].scope, "selected");
    assert.equal(project.verification.runs[0].state, "FINISHED");
    const baseOptions = {
      browser: project.browser,
      origin: project.origin,
      runId: project.runId,
      localRunId: "ui-review-local",
      scope: "selected",
      reportTexts: project.reportTexts,
    };
    const normalObservations = await probeRunUi({ ...baseOptions, captureDir });
    for (const file of ["run-list.png", "run-detail.png"]) {
      await access(path.join(captureDir, file));
    }
    const normal = buildUiReview({
      verification: project.verification,
      observations: normalObservations,
    });
    assert.equal(normal.dimensions.functional.status, "PASS");
    assert.equal(normal.dimensions.functional.passed, 1);
    assert.equal(
      normal.dimensions.ui.status,
      "PASS",
      JSON.stringify(normal.results.filter((item) => item.status !== "PASS")),
    );
    const normalReminder = normal.results.find((item) => item.id === "list_reminder");
    assert.equal(normalReminder.visibility, "first_visible");
    assert.equal(normalReminder.screenshot.file, "run-list.png");
    assert.ok(normalReminder.screenshot.region.width > 0);
    const normalWarning = normal.results.find((item) => item.id === "detail_warning");
    assert.equal(normalWarning.visibility, "first_visible");
    assert.equal(normalWarning.screenshot.file, "run-detail.png");
    assert.ok(normalWarning.screenshot.region.height > 0);

    const occludedObservations = await probeRunUi({
      ...baseOptions,
      faults: { list_reminder: "occlude", detail_warning: "occlude" },
    });
    const occluded = buildUiReview({
      verification: project.verification,
      observations: occludedObservations,
    });
    assert.equal(occluded.scope, "selected");
    assert.equal(occluded.dimensions.functional.status, "PASS");
    assert.equal(occluded.dimensions.functional.passed, 1);
    assert.equal(occluded.dimensions.ui.status, "FAIL");
    for (const id of ["list_reminder", "detail_warning"]) {
      const result = occluded.results.find((item) => item.id === id);
      assert.equal(result.status, "FAIL", id);
      assert.equal(result.reason_code, "OCCLUDED", id);
    }

    const removedObservations = await probeRunUi({
      ...baseOptions,
      faults: { detail_warning: "remove" },
    });
    const removed = buildUiReview({
      verification: project.verification,
      observations: removedObservations,
    });
    assert.equal(removed.scope, "selected");
    assert.equal(removed.dimensions.functional.status, "PASS");
    assert.equal(removed.dimensions.ui.status, "FAIL");
    const removedWarning = removed.results.find((item) => item.id === "detail_warning");
    assert.equal(removedWarning.status, "FAIL");
    assert.equal(removedWarning.reason_code, "NOT_SHOWN");

    const unavailableObservations = await probeRunUi({
      ...baseOptions,
      faults: { detail_warning: "unavailable" },
    });
    const unavailable = buildUiReview({
      verification: project.verification,
      observations: unavailableObservations,
    });
    assert.equal(unavailable.scope, "selected");
    assert.equal(unavailable.dimensions.functional.status, "PASS");
    assert.equal(unavailable.dimensions.ui.status, "UNKNOWN");
    const unavailableWarning = unavailable.results.find((item) => item.id === "detail_warning");
    assert.equal(unavailableWarning.status, "UNKNOWN");
    assert.equal(unavailableWarning.reason_code, "UNAVAILABLE");
  } finally {
    await rm(captureDir, { recursive: true, force: true });
    await project.cleanup();
  }
});


const here = path.dirname(fileURLToPath(import.meta.url));
const UI_REVIEW_BIN = path.resolve(here, "../runner/analysis/bin/ui-review.js");

test("再次分析不修改封存报告且拒绝覆盖封存文件", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "test-lens-ui-reanalysis-"));
  try {
    const verificationPath = path.join(dir, "verification.json");
    const observationsPath = path.join(dir, "ui-observations.json");
    const outputPath = path.join(dir, "ui-review.json");
    const sealed = {
      "result.json": JSON.stringify({ local_run_id: LOCAL_RUN_ID }) + "\n",
      "request.json": JSON.stringify({ run_id: RUN_ID }) + "\n",
      "test.md": "# 测试报告\n",
      "analysis.md": "# 分析报告\n",
      "run-list.png": "sealed-list-png",
      "run-detail.png": "sealed-detail-png",
      "run-evidence.png": "sealed-evidence-png",
    };
    await writeFile(verificationPath, JSON.stringify(selectedVerification(), null, 2));
    await writeFile(observationsPath, JSON.stringify(selectedObservation(), null, 2));
    for (const [name, content] of Object.entries(sealed)) {
      await writeFile(path.join(dir, name), content);
    }
    const run = (args) =>
      spawnSync(
        process.execPath,
        [UI_REVIEW_BIN, "--verification", verificationPath, "--observations", observationsPath, ...args],
        { cwd: dir, encoding: "utf8", timeout: 30_000 },
      );
    const first = run(["--output", outputPath]);
    assert.equal(first.status, 0, first.stderr);
    const firstReview = JSON.parse(await readFile(outputPath, "utf8"));
    assert.equal(firstReview.dimensions.ui.status, "PASS");
    const second = run(["--output", outputPath]);
    assert.equal(second.status, 0, second.stderr);
    const secondReview = JSON.parse(await readFile(outputPath, "utf8"));
    assert.deepEqual(secondReview, firstReview);
    for (const [name, content] of Object.entries(sealed)) {
      assert.equal(await readFile(path.join(dir, name), "utf8"), content, name);
    }
    assert.equal(
      await readFile(verificationPath, "utf8"),
      JSON.stringify(selectedVerification(), null, 2),
    );
    const refused = run(["--output", path.join(dir, "analysis.md")]);
    assert.notEqual(refused.status, 0);
    assert.match(refused.stderr, /不能覆盖封存文件/);
    assert.equal(await readFile(path.join(dir, "analysis.md"), "utf8"), sealed["analysis.md"]);
    for (const name of [
      "result.json",
      "request.json",
      "test.md",
      "run-list.png",
      "run-detail.png",
      "run-evidence.png",
      "other.png",
      "custom.json",
    ]) {
      const conflict = run(["--output", path.join(dir, name)]);
      assert.notEqual(conflict.status, 0, name);
      assert.match(conflict.stderr, /不能覆盖封存文件/, name);
    }
    for (const [name, content] of Object.entries(sealed)) {
      assert.equal(await readFile(path.join(dir, name), "utf8"), content, name);
    }
    for (const name of ["verification.json", "ui-observations.json"]) {
      const inputConflict = run(["--output", path.join(dir, name)]);
      assert.notEqual(inputConflict.status, 0, name);
      assert.match(inputConflict.stderr, /不能覆盖输入文件/, name);
    }
    assert.equal(
      await readFile(verificationPath, "utf8"),
      JSON.stringify(selectedVerification(), null, 2),
    );
    assert.equal(
      await readFile(observationsPath, "utf8"),
      JSON.stringify(selectedObservation(), null, 2),
    );
    const plainDir = await mkdtemp(path.join(os.tmpdir(), "test-lens-ui-plain-"));
    try {
      for (const name of ["run-list.png", "result.json", "verification.json", "ui-review.json"]) {
        const target = path.join(plainDir, name);
        const plainConflict = spawnSync(
          process.execPath,
          [UI_REVIEW_BIN, "--verification", verificationPath, "--observations", observationsPath, "--output", target],
          { cwd: plainDir, encoding: "utf8", timeout: 30_000 },
        );
        assert.notEqual(plainConflict.status, 0, name);
        assert.match(plainConflict.stderr, /不能覆盖封存文件/, name);
        await access(target).then(
          () => assert.fail(`${name} 不应被写入`),
          () => {},
        );
      }
    } finally {
      await rm(plainDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
