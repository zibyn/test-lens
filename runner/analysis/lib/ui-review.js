// Independent read-only UI review of verification page observations.
import { access, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export const UI_REVIEW_CHECK_VERSION = "ui-review-v1";
const SEALED_FILE_NAMES = new Set([
  "result.json",
  "request.json",
  "test.md",
  "analysis.md",
  "verification.json",
  "ui-observations.json",
  "ui-review.json",
]);
const SCREENSHOT_FILE_NAMES = new Set(["run-list.png", "run-detail.png", "run-evidence.png"]);

async function fileExists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

const DECISION_LABELS = {
  CLEAR: "当前范围通过",
  BLOCKED: "关键项阻断",
  INCOMPLETE: "依据不完整",
  REGRESSION: "出现退化",
  FAILED: "未通过",
};

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function findRun(verification, observations) {
  const runs = Array.isArray(verification?.runs) ? verification.runs : [];
  const runId = typeof observations?.run_id === "string" && observations.run_id
    ? observations.run_id
    : null;
  const localRunId =
    typeof observations?.local_run_id === "string" && observations.local_run_id
      ? observations.local_run_id
      : null;
  if (!runId && !localRunId) throw new Error("界面分析输入缺少与核对清单对应的运行");
  const run = runs.find(
    (item) =>
      (!runId || item.run_id === runId) &&
      (!localRunId || item.local_run_id === localRunId),
  );
  if (!run) throw new Error("界面分析输入缺少与核对清单对应的运行");
  return run;
}

function trialCounts(run) {
  const trials = Array.isArray(run.trials) ? run.trials : [];
  const passed = trials.filter((trial) => trial.verdict === "PASS").length;
  const failed = trials.filter((trial) => trial.verdict === "FAIL").length;
  return { planned: trials.length, passed, failed };
}

function runTaskIdentity(run) {
  return {
    system_id: run.system?.id ?? null,
    suite_id: run.task?.suite_id ?? null,
    suite_version: run.task?.suite_version ?? null,
  };
}

function runDataFingerprint(run) {
  const trials = Array.isArray(run.trials) ? run.trials : [];
  const selection = isObject(run.selection) ? run.selection : {};
  return {
    scope: run.scope ?? run.selection?.kind ?? null,
    selection: {
      kind: selection.kind ?? run.scope ?? null,
      pairs: Array.isArray(selection.pairs)
        ? selection.pairs.map((pair) => `${pair.case_id}/${pair.row_id}`).sort()
        : [],
    },
    input_rows: [
      ...new Set(
        trials.map((trial) => trial.input_row ?? `${trial.case_id}/${trial.row_id}`),
      ),
    ].sort(),
    trials: trials.length,
  };
}

function expectedScopeLabel(run, scope) {
  if (scope === "all") return "全量测试";
  if (scope === "failed") return "复测失败样例";
  const pairs = Array.isArray(run.selection?.pairs) ? run.selection.pairs.length : 0;
  return `指定样例（${pairs} 个样例）`;
}

function expectedPassText(counts) {
  if (counts.failed > 0) return `${counts.failed}/${counts.planned} 失败`;
  return `${counts.passed}/${counts.planned} 通过`;
}

function observedAvailability(observations) {
  if (!isObject(observations) || observations.error) return false;
  return true;
}

function geometryInsideViewport(geometry, viewport) {
  if (!isObject(geometry) || !isObject(viewport)) return false;
  const { x, y, width, height } = geometry;
  if (![x, y, width, height].every((value) => typeof value === "number" && Number.isFinite(value))) {
    return false;
  }
  if (![viewport.width, viewport.height].every((value) => typeof value === "number" && Number.isFinite(value))) {
    return false;
  }
  if (width <= 0 || height <= 0) return false;
  if (viewport.width <= 0 || viewport.height <= 0) return false;
  return x + width > 0 && y + height > 0 && x < viewport.width && y < viewport.height;
}

function resolveVisibility(observation, fallbackViewport) {
  if (!observation || observation.present !== true) return "not_shown";
  const viewport = observation.viewport ?? fallbackViewport;
  const geometry = observation.geometry;
  if (!isObject(viewport) || !isObject(geometry)) return "unverified";
  if (observation.visibility === "after_scroll_visible") {
    return geometryInsideViewport(geometry, viewport) ? "after_scroll_visible" : "unverified";
  }
  if (observation.visibility === "first_visible") {
    const scroll = observation.scroll ?? { x: 0, y: 0 };
    if (scroll.x === 0 && scroll.y === 0 && geometryInsideViewport(geometry, viewport)) {
      return "first_visible";
    }
    return "unverified";
  }
  if (observation.visibility === "not_visible") return "not_visible";
  return "unverified";
}

function targetOutcome({
  id,
  page,
  run,
  scope,
  observations,
  key = id,
  expectedPresent,
  expectedText = null,
  expectedValue = null,
  unknownReason = null,
  dimension = "ui",
}) {
  const observation = observations?.targets?.[key] ?? null;
  const viewport = observations?.viewport ?? null;
  const base = {
    id,
    dimension,
    page,
    run_id: run.run_id,
    scope,
    expected: expectedPresent === null ? expectedText ?? expectedValue : expectedPresent ? "present" : "absent",
    status: "PASS",
    reason_code: "OK",
    reason: null,
    visibility: observation ? resolveVisibility(observation, viewport) : "unavailable",
    occlusion: observation?.occlusion ?? "unknown",
    observed: observation
      ? {
          present: observation.present === true,
          text: observation.text ?? null,
          value: observation.value ?? null,
        }
      : null,
    screenshot: observation?.screenshot ?? null,
    evidence_refs: [`ui:${run.run_id}:${page}:${key}`],
  };
  if (!observedAvailability(observations) || !observation || observation.error) {
    return {
      ...base,
      status: "UNKNOWN",
      reason_code: "UNAVAILABLE",
      reason: "无法采集页面观察",
    };
  }
  if (unknownReason) {
    return {
      ...base,
      status: "UNKNOWN",
      reason_code: "UNKNOWN_GATE_DECISION",
      reason: unknownReason,
    };
  }
  if (expectedPresent === true) {
    if (observation.present !== true) {
      return {
        ...base,
        status: "FAIL",
        reason_code: "NOT_SHOWN",
        reason: "提示未显示",
      };
    }
    if (observation.occlusion === "occluded") {
      return {
        ...base,
        status: "FAIL",
        reason_code: "OCCLUDED",
        reason: "提示被遮挡",
      };
    }
    if (base.visibility === "unverified") {
      return {
        ...base,
        status: "UNKNOWN",
        reason_code: "MISSING_GEOMETRY",
        reason: "缺少视口或几何证据，未声明首屏可见",
      };
    }
    if (base.visibility === "not_visible") {
      return {
        ...base,
        status: "FAIL",
        reason_code: "NOT_SHOWN",
        reason: "提示未显示在可视区域",
      };
    }
    if (expectedText !== null && normalizeText(observation.text) !== normalizeText(expectedText)) {
      return {
        ...base,
        status: "FAIL",
        reason_code: "TEXT_MISMATCH",
        reason: `页面文字与预期不符：${normalizeText(observation.text)}`,
      };
    }
    if (expectedValue !== null && observation.value !== expectedValue) {
      return {
        ...base,
        status: "FAIL",
        reason_code: "VALUE_MISMATCH",
        reason: `页面引用与预期不符：${String(observation.value ?? "无")}`,
      };
    }
    return base;
  }
  if (expectedPresent === false) {
    if (observation.present === true) {
      if (observation.occlusion === "occluded") {
        return { ...base, status: "PASS", reason_code: "OK", reason: null };
      }
      return {
        ...base,
        status: "FAIL",
        reason_code: "UNEXPECTED_SHOWN",
        reason: "全量运行不应显示局部范围提示",
      };
    }
    return base;
  }
  // Text/value check without presence requirement.
  if (observation.present !== true) {
    return { ...base, status: "FAIL", reason_code: "NOT_SHOWN", reason: "页面文字未显示" };
  }
  if (observation.occlusion === "occluded") {
    return {
      ...base,
      status: "FAIL",
      reason_code: "OCCLUDED",
      reason: "提示被遮挡",
    };
  }
  if (base.visibility === "unverified") {
    return {
      ...base,
      status: "UNKNOWN",
      reason_code: "MISSING_GEOMETRY",
      reason: "缺少视口或几何证据，未声明首屏可见",
    };
  }
  if (expectedText !== null && normalizeText(observation.text) !== normalizeText(expectedText)) {
    return {
      ...base,
      status: "FAIL",
      reason_code: "TEXT_MISMATCH",
      reason: `页面文字与预期不符：${normalizeText(observation.text)}`,
    };
  }
  if (expectedValue !== null && observation.value !== expectedValue) {
    return {
      ...base,
      status: "FAIL",
      reason_code: "VALUE_MISMATCH",
      reason: `页面引用与预期不符：${String(observation.value ?? "无")}`,
    };
  }
  return base;
}

function reportOutcome({ kind, run, scope, observations, partial }) {
  const report = observations?.reports?.[kind] ?? null;
  const expectedScope = partial ? "selected" : "all";
  const file = report?.file ?? (kind === "test" ? "test.md" : "analysis.md");
  const base = {
    id: `report_${kind}`,
    dimension: "ui",
    page: "report",
    report_kind: kind,
    run_id: run.run_id,
    scope,
    expected: {
      run_id_present: true,
      scope_label: expectedScope,
      partial_notice: partial,
    },
    status: "PASS",
    reason_code: "OK",
    reason: null,
    visibility: "reports",
    partial_notice: report?.partial_notice ?? null,
    observed: report
      ? {
          run_id_present: report.run_id_present === true,
          scope_label: report.scope_label ?? null,
          partial_notice: report.partial_notice === true,
        }
      : null,
    screenshot: null,
    evidence_refs: [`ui:${run.run_id}:report:${kind}`],
  };
  if (!observedAvailability(observations) || !report || report.error) {
    return { ...base, status: "UNKNOWN", reason_code: "UNAVAILABLE", reason: "无法采集报告文本" };
  }
  if (
    report.run_id_present !== true ||
    report.scope_label !== expectedScope ||
    (report.partial_notice === true) !== partial
  ) {
    const issues = [];
    if (report.run_id_present !== true) issues.push("缺少运行 ID");
    if (report.scope_label !== expectedScope) issues.push("范围标记不符");
    if ((report.partial_notice === true) !== partial) issues.push("全量测试提示与范围不符");
    return {
      ...base,
      status: "FAIL",
      reason_code: "REPORT_MISMATCH",
      reason: `报告内容不符：${issues.join("、")}`,
    };
  }
  return base;
}

function evidenceEntry(ref, dimension, kind, fields = {}) {
  return { ref, dimension, kind, ...fields };
}

export function buildUiReview({ verification, observations } = {}) {
  if (!isObject(verification)) throw new Error("缺少 verification.json 内容");
  if (!isObject(observations)) throw new Error("缺少浏览器观察结果");
  const run = findRun(verification, observations);
  const scope = run.scope ?? (run.selection?.kind === "all" ? "all" : "selected");
  const partial = scope !== "all";
  const counts = trialCounts(run);
  const functionalRef = `functional:${run.run_id}:sealed`;
  const functionalStatus =
    run.state === "FINISHED" &&
    run.gate_decision === "CLEAR" &&
    counts.planned > 0 &&
    counts.failed === 0 &&
    counts.passed === counts.planned
      ? "PASS"
      : "FAIL";
  const evidence = [
    evidenceEntry(functionalRef, "functional", "sealed_verification", {
      run_id: run.run_id,
      file: "verification.json",
      gate_decision: run.gate_decision ?? null,
    }),
  ];
  const viewport = observations.viewport ?? run.viewport ?? null;
  const scopeLabel = expectedScopeLabel(run, scope);
  const passText = expectedPassText(counts);
  const decisionLabel =
    typeof run.gate_decision === "string" && Object.hasOwn(DECISION_LABELS, run.gate_decision)
      ? DECISION_LABELS[run.gate_decision]
      : null;
  const results = [
    targetOutcome({
      id: "list_run_id",
      page: "list",
      run,
      scope,
      observations,
      key: "list_run_id",
      expectedPresent: null,
      expectedValue: `/runs/${run.run_id}`,
    }),
    targetOutcome({
      id: "list_scope",
      page: "list",
      run,
      scope,
      observations,
      key: "list_scope",
      expectedPresent: null,
      expectedText: scopeLabel,
    }),
    targetOutcome({
      id: "list_pass_count",
      page: "list",
      run,
      scope,
      observations,
      key: "list_pass_count",
      expectedPresent: null,
      expectedText: passText,
    }),
    targetOutcome({
      id: "list_reminder",
      page: "list",
      run,
      scope,
      observations,
      key: "list_reminder",
      expectedPresent: partial,
    }),
    targetOutcome({
      id: "detail_run_id",
      page: "detail",
      run,
      scope,
      observations,
      key: "detail_run_id",
      expectedPresent: null,
      expectedValue: `/runs/${run.run_id}`,
    }),
    targetOutcome({
      id: "detail_conclusion",
      page: "detail",
      run,
      scope,
      observations,
      key: "detail_conclusion",
      expectedPresent: null,
      expectedText: decisionLabel,
      unknownReason: decisionLabel ? null : "单次结论未知或缺失，无法核对详情结论",
    }),
    targetOutcome({
      id: "detail_scope",
      page: "detail",
      run,
      scope,
      observations,
      key: "detail_scope",
      expectedPresent: null,
      expectedText: `范围 ${scopeLabel}`,
    }),
    targetOutcome({
      id: "detail_progress",
      page: "detail",
      run,
      scope,
      observations,
      key: "detail_progress",
      expectedPresent: null,
      expectedText: `进度 ${counts.planned} / ${counts.planned}`,
    }),
    targetOutcome({
      id: "detail_warning",
      page: "detail",
      run,
      scope,
      observations,
      key: "detail_warning",
      expectedPresent: partial,
    }),
    targetOutcome({
      id: "detail_report_links",
      page: "detail",
      run,
      scope,
      observations,
      key: "detail_report_links",
      expectedPresent: true,
    }),
    reportOutcome({ kind: "test", run, scope, observations, partial }),
    reportOutcome({ kind: "analysis", run, scope, observations, partial }),
  ];

  for (const result of results) {
    const observation = result.page === "report" ? null : observations.targets?.[result.id];
    const ref = result.evidence_refs[0];
    if (result.page === "report") {
      evidence.push(
        evidenceEntry(ref, "ui", "report_text", {
          run_id: run.run_id,
          file: `${result.report_kind}.md`,
          report_kind: result.report_kind,
        }),
      );
    } else {
      evidence.push(
        evidenceEntry(ref, "ui", "page_observation", {
          run_id: run.run_id,
          page: result.page,
          target: result.id,
          text: observation?.text ?? null,
          screenshot: observation?.screenshot ?? null,
        }),
      );
    }
  }

  const uiStatus = results.some((item) => item.status === "FAIL")
    ? "FAIL"
    : results.some((item) => item.status === "UNKNOWN")
      ? "UNKNOWN"
      : "PASS";
  const dimensions = {
    functional: {
      dimension: "functional",
      status: functionalStatus,
      run_id: run.run_id,
      scope,
      passed: counts.passed,
      failed: counts.failed,
      planned: counts.planned,
      gate_decision: run.gate_decision ?? null,
      evidence_refs: [functionalRef],
    },
    ui: {
      dimension: "ui",
      status: uiStatus,
      run_id: run.run_id,
      scope,
      passed: results.filter((item) => item.status === "PASS").length,
      failed: results.filter((item) => item.status === "FAIL").length,
      unknown: results.filter((item) => item.status === "UNKNOWN").length,
      evidence_refs: results.flatMap((item) => item.evidence_refs),
    },
  };

  const review = {
    schema_version: 1,
    kind: "ui-review",
    check_version: UI_REVIEW_CHECK_VERSION,
    run_id: run.run_id,
    local_run_id: run.local_run_id ?? observations.local_run_id ?? null,
    scope,
    task: runTaskIdentity(run),
    data: runDataFingerprint(run),
    viewport,
    browser_version: observations.browser_version ?? run.browser_version ?? null,
    read_only: true,
    mutates_state: false,
    dimensions,
    results,
    evidence,
  };
  review.summary_zh = renderUiReviewSummary(review);
  return review;
}

export function renderUiReviewSummary(review) {
  const viewport = review.viewport
    ? `${review.viewport.width}x${review.viewport.height}`
    : "未记录";
  const lines = [
    `界面核对 · 运行 ${review.run_id} · ${review.scope === "all" ? "全量" : "局部"} · 检查版本 ${review.check_version}`,
    `- 视口：${viewport}，浏览器：${review.browser_version || "未记录"}`,
    `- 功能判定：${review.dimensions.functional.status}（通过 ${review.dimensions.functional.passed}/${review.dimensions.functional.planned}，范围 ${review.scope}）`,
    `- 界面判定：${review.dimensions.ui.status}（通过 ${review.dimensions.ui.passed}，失败 ${review.dimensions.ui.failed}，未知 ${review.dimensions.ui.unknown}）`,
  ];
  for (const result of review.results) {
    if (result.status !== "PASS") {
      lines.push(
        `- 界面检查 ${result.id}：${result.status} ${result.reason_code}${result.reason ? `（${result.reason}）` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

export async function writeUiReview({ verification, observations, outputPath } = {}) {
  if (typeof outputPath !== "string" || outputPath.trim() === "") {
    throw new Error("缺少界面核对输出路径");
  }
  const resolved = path.resolve(outputPath);
  const basename = path.basename(resolved);
  const parentDir = path.dirname(resolved);
  const isRunDirectory =
    (await fileExists(path.join(parentDir, "verification.json"))) ||
    (await fileExists(path.join(parentDir, "result.json")));
  if (isRunDirectory) {
    if (basename !== "ui-review.json") {
      throw new Error(`界面核对输出不能覆盖封存文件: ${basename}`);
    }
  } else if (
    SEALED_FILE_NAMES.has(basename) ||
    SCREENSHOT_FILE_NAMES.has(basename) ||
    basename.toLowerCase().endsWith(".png")
  ) {
    throw new Error(`界面核对输出不能覆盖封存文件: ${basename}`);
  }
  const review = buildUiReview({ verification, observations });
  await mkdir(path.dirname(resolved), { recursive: true });
  await writeFile(resolved, `${JSON.stringify(review, null, 2)}\n`, "utf8");
  return review;
}
