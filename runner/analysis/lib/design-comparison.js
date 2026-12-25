// Read-only dimension-wise comparison of verification results across two builds.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const DESIGN_COMPARISON_CHECK_VERSION = "design-comparison-v1";

const DIMENSIONS = [
  { id: "functional", label: "功能" },
  { id: "ui", label: "界面" },
  { id: "ux", label: "用户体验" },
  { id: "product_value", label: "产品价值" },
];

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isPresent(value) {
  return value !== null && value !== undefined && value !== "";
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function primaryRun(verification) {
  const runs = Array.isArray(verification?.runs) ? verification.runs : [];
  if (runs.length === 0) throw new Error("核对清单中没有运行记录");
  return (
    runs.find((run) => run.scope === "all" || run.selection?.kind === "all") ?? runs[0]
  );
}

function normalizeSelection(run) {
  const selection = isObject(run.selection) ? run.selection : {};
  return {
    kind: selection.kind ?? run.scope ?? null,
    pairs: Array.isArray(selection.pairs)
      ? selection.pairs.map((pair) => `${pair.case_id}/${pair.row_id}`).sort()
      : [],
  };
}

function inputRows(run) {
  const trials = Array.isArray(run.trials) ? run.trials : [];
  return [
    ...new Set(
      trials.map(
        (trial) => trial.input_row ?? `${trial.case_id}/${trial.row_id}`,
      ),
    ),
  ].sort();
}

function dataFingerprint(run) {
  const trials = Array.isArray(run.trials) ? run.trials : [];
  return {
    scope: run.scope ?? run.selection?.kind ?? null,
    selection: normalizeSelection(run),
    input_rows: inputRows(run),
    trials: trials.length,
  };
}

function buildInfo(run) {
  const build = isObject(run?.build) ? run.build : {};
  return {
    id: build.id ?? null,
    version: build.version ?? null,
    commit: build.commit ?? null,
  };
}

function buildRelation(baseline, candidate) {
  let relation = "unknown";
  if (baseline.id && candidate.id && baseline.id === candidate.id) {
    relation = "same";
  } else if (baseline.commit && candidate.commit) {
    relation = baseline.commit === candidate.commit ? "same" : "different";
  }
  const nameChanged = baseline.version !== candidate.version;
  return {
    relation,
    actual_same: relation === "same",
    name_changed: nameChanged,
    name_only_change: relation === "same" && nameChanged,
  };
}

function condition(id, baseline, candidate) {
  const matched = JSON.stringify(baseline) === JSON.stringify(candidate);
  return {
    id,
    baseline,
    candidate,
    matched,
  };
}

function buildCondition(baseline, candidate, relation) {
  let explanation = "被测实际构建发生变化，作为比较变量记录。";
  if (relation.relation === "same") {
    explanation = relation.name_only_change
      ? "仅构建名变化，实际构建相同，不能推断设计改善。"
      : "实际构建相同，不能推断设计改善。";
  } else if (relation.relation === "unknown") {
    explanation = "缺少可核对的实际构建标识，无法确认是否发生构建变化。";
  }
  return {
    id: "actual_build",
    baseline,
    candidate,
    matched: relation.relation === "different",
    relation: relation.relation,
    explanation,
  };
}

function buildDifferences(baseline, candidate, relation) {
  if (relation.relation === "same" && !relation.name_changed) return [];
  if (relation.name_only_change) {
    return [
      {
        code: "BUILD_NAME_ONLY",
        message: "构建名不同但实际构建相同，差异条件可解释；仅更改构建名不得宣称设计改善。",
        baseline,
        candidate,
      },
    ];
  }
  if (relation.relation === "different") {
    return [
      {
        code: "BUILD_CHANGED",
        message: "基线版本与候选版本的实际构建不同，比较以此为变量。",
        baseline,
        candidate,
      },
    ];
  }
  return [
    {
      code: "BUILD_UNVERIFIED",
      message: "缺少可核对的实际构建标识，不能确认两版差异来自设计修改。",
      baseline,
      candidate,
    },
  ];
}

function inference(conditionComparable, relation, differences) {
  let inference_status = "condition_matched_hypothesis";
  let reason = "条件匹配且实际构建不同；观察到差异只作为关联与待复核假设，不能自动给出因果结论。";
  if (!conditionComparable) {
    inference_status = "conditions_mismatched";
    reason = "部分条件不匹配或无法核对，不能把差异归因于设计修改。";
  } else if (relation.relation === "same") {
    inference_status = "same_actual_build";
    reason = "两次观察对应同一实际构建，不能推断设计改善；差异可能来自波动或环境。";
  } else if (relation.relation === "unknown") {
    inference_status = "build_identity_unknown";
    reason = "无法确认端点对应的实际构建，只能并列观察结果，不能推断设计改善。";
  }
  return {
    improvement_inferred: false,
    inference_status,
    reason,
    condition_differences: differences,
    hypotheses: [
      {
        statement: "观察到的差异是否由设计修改引起仍为假设，需在匹配条件下用同任务独立复验。",
        verified: false,
      },
    ],
    causal_conclusion: null,
  };
}

const VERDICT_RANK = { FAIL: 0, UNKNOWN: 1, PASS: 2 };

function observeChange(before, after) {
  const beforeRank = VERDICT_RANK[before];
  const afterRank = VERDICT_RANK[after];
  if (before === after) return "unchanged";
  if (beforeRank !== undefined && afterRank !== undefined) {
    if (afterRank < beforeRank) return "candidate_worse";
    if (afterRank > beforeRank) return "candidate_better";
  }
  return "changed";
}

function functionalRef(side, runId, caseId, rowId, rep, source, step) {
  return {
    side,
    run_id: runId ?? null,
    ref: `functional:${runId ?? "unknown"}:trial:${caseId}/${rowId}#${rep}:step:${source}:${step}`,
  };
}

function trialEvidenceKey(trial, entry) {
  return `${trial.case_id}/${trial.row_id}#${trial.rep}:${entry.source}:${entry.step}`;
}

function compareTrials({ baselineRun, candidateRun, baselineTrials, candidateTrials }) {
  const keyOf = (trial) => `${trial.case_id}/${trial.row_id}#${trial.rep}`;
  const baselineByKey = new Map(baselineTrials.map((trial) => [keyOf(trial), trial]));
  const candidateByKey = new Map(candidateTrials.map((trial) => [keyOf(trial), trial]));
  const keys = [...new Set([...baselineByKey.keys(), ...candidateByKey.keys()])].sort();
  const changes = [];
  for (const key of keys) {
    const before = baselineByKey.get(key) ?? null;
    const after = candidateByKey.get(key) ?? null;
    const beforeVerdict = before?.verdict ?? null;
    const afterVerdict = after?.verdict ?? null;
    if (before && after && beforeVerdict === afterVerdict) continue;
    const observation = before && after
      ? observeChange(beforeVerdict, afterVerdict)
      : "changed";
    changes.push({
      id: key,
      kind: "trial_verdict",
      case_id: before?.case_id ?? after?.case_id ?? null,
      row_id: before?.row_id ?? after?.row_id ?? null,
      rep: before?.rep ?? after?.rep ?? null,
      observation,
      baseline: before
        ? {
            verdict: beforeVerdict,
            state: before.state ?? null,
            evidence_status: before.evidence_status ?? null,
          }
        : null,
      candidate: after
        ? {
            verdict: afterVerdict,
            state: after.state ?? null,
            evidence_status: after.evidence_status ?? null,
          }
        : null,
      evidence_refs: [
        {
          side: "baseline",
          run_id: baselineRun.run_id ?? null,
          ref: `functional:${baselineRun.run_id ?? "unknown"}:trial:${key}`,
        },
        {
          side: "candidate",
          run_id: candidateRun.run_id ?? null,
          ref: `functional:${candidateRun.run_id ?? "unknown"}:trial:${key}`,
        },
      ],
    });
  }
  return changes;
}

function stepSnapshot(entry) {
  if (!entry) return null;
  return {
    facts: entry.facts ?? null,
    status: entry.status ?? null,
    missing_reason: entry.missing_reason ?? null,
    file: entry.file ?? null,
    sha256: entry.sha256 ?? null,
  };
}

function compareSteps({ baselineRun, candidateRun, baselineTrials, candidateTrials }) {
  const steps = new Map();
  const add = (side, trial, entries) => {
    for (const entry of Array.isArray(entries) ? entries : []) {
      const key = trialEvidenceKey(trial, entry);
      if (!steps.has(key)) {
        steps.set(key, {
          id: key,
          case_id: trial.case_id,
          row_id: trial.row_id,
          rep: trial.rep,
          source: entry.source ?? null,
          step: entry.step ?? null,
          object: { baseline: null, candidate: null },
          baseline: null,
          candidate: null,
          evidence_refs: [],
        });
      }
      const item = steps.get(key);
      item.object[side] = entry.object ?? null;
      item[side] = stepSnapshot(entry);
      item.evidence_refs.push(
        functionalRef(
          side,
          side === "baseline" ? baselineRun.run_id : candidateRun.run_id,
          trial.case_id,
          trial.row_id,
          trial.rep,
          entry.source,
          entry.step,
        ),
      );
    }
  };
  for (const trial of baselineTrials) add("baseline", trial, trial.evidence);
  for (const trial of candidateTrials) add("candidate", trial, trial.evidence);
  const changed = [];
  for (const item of steps.values()) {
    const changedFields = [];
    if (JSON.stringify(item.baseline) !== JSON.stringify(item.candidate)) {
      for (const field of ["facts", "status", "missing_reason", "file", "sha256"]) {
        if (
          JSON.stringify(item.baseline?.[field] ?? null) !==
          JSON.stringify(item.candidate?.[field] ?? null)
        ) {
          changedFields.push(field);
        }
      }
    }
    if (JSON.stringify(item.object.baseline) !== JSON.stringify(item.object.candidate)) {
      changedFields.push("object");
    }
    if (changedFields.length === 0) continue;
    changed.push({ ...item, changed_fields: changedFields });
  }
  changed.sort((a, b) => a.id.localeCompare(b.id));
  return changed;
}

function inferenceStatusFor(comparable, relation, attributable) {
  if (!comparable || attributable.length > 0) return "conditions_mismatched";
  if (relation.relation === "same") return "same_actual_build";
  if (relation.relation === "unknown") return "build_identity_unknown";
  return "condition_matched_hypothesis";
}

function uiResultSnapshot(result) {
  if (!result) return null;
  return {
    run_id: result.run_id ?? null,
    status: result.status ?? null,
    reason_code: result.reason_code ?? null,
    reason: result.reason ?? null,
    visibility: result.visibility ?? null,
    occlusion: result.occlusion ?? null,
    observed: result.observed ?? null,
    screenshot: result.screenshot ?? null,
    expected: result.expected ?? null,
    partial_notice: result.partial_notice ?? undefined,
    evidence_refs: result.evidence_refs ?? [],
  };
}

function reportKindOf(result) {
  if (!result) return null;
  if (result.page !== "report") return null;
  if (result.report_kind) return result.report_kind;
  return result.id === "report_analysis" ? "analysis" : "test";
}

function verificationTaskIdentity(run) {
  return {
    system_id: run?.system?.id ?? null,
    suite_id: run?.task?.suite_id ?? null,
    suite_version: run?.task?.suite_version ?? null,
  };
}

function uiTaskIdentity(ui) {
  const task = isObject(ui?.task) ? ui.task : {};
  const identity = {
    system_id: task.system_id ?? null,
    suite_id: task.suite_id ?? null,
    suite_version: task.suite_version ?? null,
  };
  return {
    identity,
    complete:
      nonEmptyString(identity.system_id) &&
      nonEmptyString(identity.suite_id) &&
      identity.suite_version !== null &&
      identity.suite_version !== "",
  };
}

function uiDataIdentity(ui) {
  const data = isObject(ui?.data) ? ui.data : null;
  if (!data) return { identity: null, complete: false };
  const selection = isObject(data.selection) ? data.selection : null;
  const identity = {
    scope: data.scope ?? null,
    selection: selection
      ? {
          kind: selection.kind ?? null,
          pairs: Array.isArray(selection.pairs) ? [...selection.pairs].sort() : null,
        }
      : null,
    input_rows: Array.isArray(data.input_rows) ? [...data.input_rows].sort() : null,
    trials: data.trials ?? null,
  };
  return {
    identity,
    complete:
      nonEmptyString(identity.scope) &&
      isObject(identity.selection) &&
      nonEmptyString(identity.selection.kind) &&
      Array.isArray(identity.selection.pairs) &&
      Array.isArray(identity.input_rows) &&
      typeof identity.trials === "number" &&
      Number.isFinite(identity.trials),
  };
}

function decisionTaskIdentity(review) {
  const task = isObject(review?.task) ? review.task : {};
  const groups = Array.isArray(review?.groups) ? review.groups : [];
  const groupTasks = groups.map((group) => ({
    condition: group.condition ?? null,
    task_id: group.task_id ?? null,
    task_version: group.task_version ?? null,
  }));
  const identity = {
    id: task.id ?? null,
    version: task.version ?? null,
    groups: groupTasks,
  };
  const complete =
    nonEmptyString(identity.id) &&
    identity.version !== null &&
    identity.version !== "" &&
    groupTasks.length > 0 &&
    groupTasks.every(
      (group) =>
        nonEmptyString(group.task_id) &&
        group.task_version !== null &&
        group.task_version !== "" &&
        group.task_id === identity.id &&
        group.task_version === identity.version,
    );
  return { identity, complete };
}

function compareUi({ baselineVerification, candidateVerification, baselineUi, candidateUi, relation, baselineRun, candidateRun }) {
  if (!baselineUi || !candidateUi) {
    return notConnected("ui", "界面", [
      "缺少两次 ui-review.json，界面维度未接入。",
    ]);
  }
  const differences = [];
  const conditions = [];
  const requiredIds = new Set(["run_id", "task", "data", "rule_version", "viewport", "browser"]);
  const addCondition = (id, baseline, candidate, matched) => {
    const required = requiredIds.has(id);
    conditions.push({ id, baseline, candidate, matched, required });
    if (required && !matched) {
      differences.push({
        code: `${id.toUpperCase()}_MISMATCH`,
        message: `界面维度的${id}条件不一致或缺少可核对身份，差异不可归因于设计修改。`,
        baseline,
        candidate,
      });
    }
  };
  const uiRunIdentity = (ui, run) => {
    const uiRunId = ui?.run_id ?? null;
    const verificationRunId = run?.run_id ?? null;
    const matched =
      nonEmptyString(uiRunId) &&
      (run
        ? nonEmptyString(verificationRunId) && uiRunId === verificationRunId
        : true);
    return {
      ui_run_id: uiRunId,
      verification_run_id: verificationRunId,
      matched,
    };
  };
  const baselineRunIdentity = uiRunIdentity(baselineUi, baselineRun);
  const candidateRunIdentity = uiRunIdentity(candidateUi, candidateRun);
  addCondition(
    "run_id",
    {
      ui_run_id: baselineRunIdentity.ui_run_id,
      verification_run_id: baselineRunIdentity.verification_run_id,
    },
    {
      ui_run_id: candidateRunIdentity.ui_run_id,
      verification_run_id: candidateRunIdentity.verification_run_id,
    },
    baselineRunIdentity.matched && candidateRunIdentity.matched,
  );
  addCondition(
    "rule_version",
    baselineUi.check_version ?? null,
    candidateUi.check_version ?? null,
    isPresent(baselineUi.check_version) &&
      isPresent(candidateUi.check_version) &&
      baselineUi.check_version === candidateUi.check_version,
  );
  const baselineUiTask = uiTaskIdentity(baselineUi);
  const candidateUiTask = uiTaskIdentity(candidateUi);
  const baselineRunTask = baselineRun ? verificationTaskIdentity(baselineRun) : null;
  const candidateRunTask = candidateRun ? verificationTaskIdentity(candidateRun) : null;
  addCondition(
    "task",
    { ui: baselineUiTask.identity, verification: baselineRunTask },
    { ui: candidateUiTask.identity, verification: candidateRunTask },
    baselineUiTask.complete &&
      candidateUiTask.complete &&
      sameJson(baselineUiTask.identity, candidateUiTask.identity) &&
      (!baselineRun || sameJson(baselineUiTask.identity, baselineRunTask)) &&
      (!candidateRun || sameJson(candidateUiTask.identity, candidateRunTask)),
  );
  const baselineUiData = uiDataIdentity(baselineUi);
  const candidateUiData = uiDataIdentity(candidateUi);
  const baselineRunData = baselineRun ? dataFingerprint(baselineRun) : null;
  const candidateRunData = candidateRun ? dataFingerprint(candidateRun) : null;
  addCondition(
    "data",
    { ui: baselineUiData.identity, verification: baselineRunData },
    { ui: candidateUiData.identity, verification: candidateRunData },
    baselineUiData.complete &&
      candidateUiData.complete &&
      sameJson(baselineUiData.identity, candidateUiData.identity) &&
      (!baselineRun || sameJson(baselineUiData.identity, baselineRunData)) &&
      (!candidateRun || sameJson(candidateUiData.identity, candidateRunData)),
  );
  addCondition(
    "viewport",
    baselineUi.viewport ?? null,
    candidateUi.viewport ?? null,
    isPresent(baselineUi.viewport) &&
      isPresent(candidateUi.viewport) &&
      sameJson(baselineUi.viewport, candidateUi.viewport),
  );
  addCondition(
    "browser",
    baselineUi.browser_version ?? null,
    candidateUi.browser_version ?? null,
    isPresent(baselineUi.browser_version) &&
      isPresent(candidateUi.browser_version) &&
      baselineUi.browser_version === candidateUi.browser_version,
  );
  if (baselineVerification && candidateVerification) {
    addCondition(
      "actual_build",
      buildInfo(baselineRun),
      buildInfo(candidateRun),
      sameJson(buildInfo(baselineRun), buildInfo(candidateRun)),
    );
  } else {
    conditions.push({
      id: "actual_build",
      baseline: null,
      candidate: null,
      matched: null,
      required: false,
      explanation: "缺少两次 verification.json，无法核对端点对应的实际构建。",
    });
  }
  for (const item of buildDifferences(
    baselineVerification ? buildInfo(baselineRun) : { id: null, version: null, commit: null },
    candidateVerification ? buildInfo(candidateRun) : { id: null, version: null, commit: null },
    baselineVerification && candidateVerification ? relation : { relation: "unknown", name_changed: false, name_only_change: false },
  )) {
    differences.push(item);
  }
  const comparable = conditions.every((item) => !item.required || item.matched);
  const beforeById = new Map((baselineUi.results ?? []).map((item) => [item.id, item]));
  const afterById = new Map((candidateUi.results ?? []).map((item) => [item.id, item]));
  const order = [
    ...(baselineUi.results ?? []).map((item) => item.id),
    ...(candidateUi.results ?? []).map((item) => item.id),
  ];
  const ids = [...new Set(order)];
  const changes = [];
  for (const id of ids) {
    const before = beforeById.get(id) ?? null;
    const after = afterById.get(id) ?? null;
    const beforeSnap = uiResultSnapshot(before);
    const afterSnap = uiResultSnapshot(after);
    const changedFields = [];
    if (!beforeSnap || !afterSnap) {
      changedFields.push("presence");
    } else {
      for (const field of [
        "status",
        "reason_code",
        "reason",
        "visibility",
        "occlusion",
        "observed",
        "screenshot",
        "expected",
        "partial_notice",
      ]) {
        if (
          JSON.stringify(beforeSnap[field] ?? null) !==
          JSON.stringify(afterSnap[field] ?? null)
        ) {
          changedFields.push(field);
        }
      }
    }
    if (changedFields.length === 0) continue;
    const observation =
      beforeSnap && afterSnap && beforeSnap.status !== afterSnap.status
        ? observeChange(beforeSnap.status, afterSnap.status)
        : "changed";
    changes.push({
      id,
      kind: "ui_step",
      page: before?.page ?? after?.page ?? null,
      report_kind: reportKindOf(before) ?? reportKindOf(after),
      observation,
      changed_fields: changedFields,
      baseline: beforeSnap,
      candidate: afterSnap,
      evidence_refs: [
        {
          side: "baseline",
          run_id: baselineUi.run_id ?? null,
          file: "ui-review.json",
          ref: before?.evidence_refs?.[0] ?? `ui:${baselineUi.run_id ?? "unknown"}:missing:${id}`,
          screenshot: before?.screenshot ?? null,
        },
        {
          side: "candidate",
          run_id: candidateUi.run_id ?? null,
          file: "ui-review.json",
          ref: after?.evidence_refs?.[0] ?? `ui:${candidateUi.run_id ?? "unknown"}:missing:${id}`,
          screenshot: after?.screenshot ?? null,
        },
      ],
    });
  }
  const attributable = differences.filter((item) => item.code.endsWith("_MISMATCH"));
  const status = inferenceStatusFor(comparable, relation, attributable);
  return {
    dimension: "ui",
    label: "界面",
    status: comparable ? "compared" : "incomparable",
    comparable,
    denominator_included: true,
    rule_version: baselineUi.check_version ?? null,
    conditions,
    condition_differences: differences,
    baseline: {
      run_id: baselineUi.run_id ?? null,
      local_run_id: baselineUi.local_run_id ?? null,
      ui_status: baselineUi.dimensions?.ui?.status ?? null,
      viewport: baselineUi.viewport ?? null,
    },
    candidate: {
      run_id: candidateUi.run_id ?? null,
      local_run_id: candidateUi.local_run_id ?? null,
      ui_status: candidateUi.dimensions?.ui?.status ?? null,
      viewport: candidateUi.viewport ?? null,
    },
    changes,
    changed_steps: changes.filter((item) => item.kind === "ui_step"),
    degradations: changes.filter((item) => item.observation === "candidate_worse"),
    attributions: changes.map((item) => ({
      change_id: item.id,
      observation: item.observation,
      inference_status: status,
      attributed_to_design: false,
    })),
    attribution: {
      improvement_inferred: false,
      inference_status: status,
      reason:
        status === "conditions_mismatched"
          ? "部分条件不匹配或无法核对，不能把界面差异归因于设计修改。"
          : status === "same_actual_build"
            ? "两次观察对应同一实际构建，不能推断设计改善；差异可能来自波动或环境。"
            : status === "build_identity_unknown"
              ? "缺少可核对的实际构建标识，只能并列观察界面变化，不能推断设计改善。"
              : "条件匹配且实际构建不同；观察到界面差异只作为关联与待复核假设，不能自动给出因果结论。",
      condition_differences: differences,
      hypotheses: [
        {
          statement: "观察到的界面步骤差异是否由设计修改引起仍为假设，需在匹配条件下独立复验。",
          verified: false,
        },
      ],
      causal_conclusion: null,
    },
  };
}

function decisionGroupSnapshot(group) {
  return {
    condition: group.condition ?? null,
    label: group.label ?? null,
    expected_decision: group.expected_decision ?? null,
    valid_tasks: group.valid_tasks ?? 0,
    participants: group.participants ?? 0,
    metrics: {
      false_release: group.metrics?.false_release ?? { numerator: 0, denominator: 0, rate: null },
      false_block: group.metrics?.false_block ?? { numerator: 0, denominator: 0, rate: null },
      decision_correct: group.metrics?.decision_correct ?? { numerator: 0, denominator: 0, rate: null },
      rationale_sufficient:
        group.metrics?.rationale_sufficient ?? { numerator: 0, denominator: 0, rate: null },
    },
    outcomes: group.outcomes ?? {},
    exclusions: Array.isArray(group.exclusions) ? group.exclusions : [],
  };
}

function decisionSideSnapshot(review) {
  return {
    policy_id: review.policy_id ?? null,
    version: review.version ?? null,
    review_status: review.review_status ?? null,
    human_samples: review.human_samples ?? 0,
    raw_human_records: review.raw_human_records ?? 0,
    raw_participants: review.raw_participants ?? 0,
    ignored_synthetic_records: review.ignored_synthetic_records ?? 0,
    task: {
      id: review.task?.id ?? null,
      version: review.task?.version ?? null,
    },
    target: {
      run_id: review.target?.run_id ?? null,
      local_run_id: review.target?.local_run_id ?? null,
      scope: review.target?.scope ?? null,
      gate_decision: review.target?.gate_decision ?? null,
      matched: review.target?.matched ?? null,
    },
    exclusions: Array.isArray(review.exclusions) ? review.exclusions : [],
    missing_evidence: Array.isArray(review.missing_evidence) ? review.missing_evidence : [],
    notes: Array.isArray(review.notes) ? review.notes : [],
  };
}

function metricLine(metric) {
  if (!metric) return "0/0";
  return `${metric.numerator}/${metric.denominator}`;
}

function compareUx({
  baselineVerification,
  candidateVerification,
  baselineDecision,
  candidateDecision,
  baselineRun,
  candidateRun,
  relation,
}) {
  if (!baselineDecision || !candidateDecision) {
    return notConnected("ux", "用户体验", [
      "缺少真人决策核对（decision-review.json），真人理解未验证。",
    ]);
  }
  const baselineSnap = decisionSideSnapshot(baselineDecision);
  const candidateSnap = decisionSideSnapshot(candidateDecision);
  const differences = [];
  const requiredIds = new Set([
    "run_id",
    "task",
    "rule_version",
    "data",
    "gate_requirement",
    "user_experience",
  ]);
  const conditions = [];
  const addCondition = (id, baseline, candidate, matched) => {
    const required = requiredIds.has(id);
    conditions.push({ id, baseline, candidate, matched, required });
    if (required && !matched) {
      differences.push({
        code: `${id.toUpperCase()}_MISMATCH`,
        message: `用户体验维度的${id}条件不一致或缺少可核对身份，差异不可归因于设计修改。`,
        baseline,
        candidate,
      });
    }
  };
  const decisionRunIdentity = (review, run) => {
    const targetRunId = review.target?.run_id ?? null;
    const verificationRunId = run?.run_id ?? null;
    const groupRunIds = (review.groups ?? []).map((group) => group.run_id ?? null);
    const snapshot = {
      target_run_id: targetRunId,
      group_run_ids: groupRunIds,
      verification_run_id: verificationRunId,
    };
    const groupsMatch =
      groupRunIds.length > 0 &&
      groupRunIds.every((runId) => nonEmptyString(runId) && runId === targetRunId);
    const matched =
      nonEmptyString(targetRunId) &&
      groupsMatch &&
      (run
        ? nonEmptyString(verificationRunId) && targetRunId === verificationRunId
        : true);
    return { snapshot, matched };
  };
  const baselineRunIdentity = decisionRunIdentity(baselineDecision, baselineRun);
  const candidateRunIdentity = decisionRunIdentity(candidateDecision, candidateRun);
  addCondition(
    "run_id",
    baselineRunIdentity.snapshot,
    candidateRunIdentity.snapshot,
    baselineRunIdentity.matched && candidateRunIdentity.matched,
  );
  const baselineTask = decisionTaskIdentity(baselineDecision);
  const candidateTask = decisionTaskIdentity(candidateDecision);
  addCondition(
    "task",
    baselineTask.identity,
    candidateTask.identity,
    baselineTask.complete &&
      candidateTask.complete &&
      sameJson(baselineTask.identity, candidateTask.identity),
  );
  const ruleVersionOf = (review) => ({
    policy_id: review.policy_id ?? null,
    version: review.version ?? null,
  });
  const baselineRuleVersion = ruleVersionOf(baselineDecision);
  const candidateRuleVersion = ruleVersionOf(candidateDecision);
  addCondition(
    "rule_version",
    baselineRuleVersion,
    candidateRuleVersion,
    sameJson(baselineRuleVersion, candidateRuleVersion),
  );
  const groupConditions = (review) =>
    (review.groups ?? []).map((group) => ({
      condition: group.condition ?? null,
      label: group.label ?? null,
    }));
  const dataIdentityOf = (review) => ({
    scope: review.target?.scope ?? null,
    target_matched: review.target?.matched ?? null,
    conditions: groupConditions(review),
  });
  const baselineData = dataIdentityOf(baselineDecision);
  const candidateData = dataIdentityOf(candidateDecision);
  addCondition("data", baselineData, candidateData, sameJson(baselineData, candidateData));
  const gateRequirementOf = (review) =>
    (review.groups ?? []).map((group) => ({
      condition: group.condition ?? null,
      expected_decision: group.expected_decision ?? null,
    }));
  const baselineGate = gateRequirementOf(baselineDecision);
  const candidateGate = gateRequirementOf(candidateDecision);
  addCondition("gate_requirement", baselineGate, candidateGate, sameJson(baselineGate, candidateGate));
  const baselineExperience = groupConditions(baselineDecision);
  const candidateExperience = groupConditions(candidateDecision);
  addCondition(
    "user_experience",
    baselineExperience,
    candidateExperience,
    sameJson(baselineExperience, candidateExperience),
  );
  if (baselineVerification && candidateVerification) {
    for (const item of buildDifferences(
      buildInfo(baselineRun),
      buildInfo(candidateRun),
      relation,
    )) {
      differences.push(item);
    }
  } else {
    differences.push({
      code: "BUILD_UNVERIFIED",
      message: "缺少两次 verification.json，无法核对端点的实际构建，不能推断设计改善。",
      baseline: null,
      candidate: null,
    });
  }
  const comparable = conditions.every((item) => !item.required || item.matched);
  const attributable = differences.filter((item) => item.code.endsWith("_MISMATCH"));
  const inferenceStatus = inferenceStatusFor(
    comparable,
    baselineVerification && candidateVerification
      ? relation
      : { relation: "unknown", name_changed: false, name_only_change: false },
    attributable,
  );
  const baselineGroups = new Map(
    (baselineDecision.groups ?? []).map((group) => [group.condition, decisionGroupSnapshot(group)]),
  );
  const candidateGroups = new Map(
    (candidateDecision.groups ?? []).map((group) => [group.condition, decisionGroupSnapshot(group)]),
  );
  const conditionIds = [
    ...new Set([...baselineGroups.keys(), ...candidateGroups.keys()]),
  ];
  const groups = conditionIds.map((condition) => {
    const baseline = baselineGroups.get(condition) ?? null;
    const candidate = candidateGroups.get(condition) ?? null;
    return {
      condition,
      label: baseline?.label ?? candidate?.label ?? condition,
      baseline,
      candidate,
      sample_sizes: {
        baseline: baseline
          ? { valid_tasks: baseline.valid_tasks, participants: baseline.participants }
          : null,
        candidate: candidate
          ? { valid_tasks: candidate.valid_tasks, participants: candidate.participants }
          : null,
      },
    };
  });
  const evidenceSufficient =
    (baselineDecision.human_samples ?? 0) > 0 &&
    (candidateDecision.human_samples ?? 0) > 0 &&
    baselineDecision.review_status !== "missing_evidence" &&
    candidateDecision.review_status !== "missing_evidence";
  const gaps = [];
  if (!evidenceSufficient) {
    gaps.push("基线或候选没有有效真人首次独立尝试样本，真人理解未验证；保留假设，不给出结论。");
  }
  const baseReason = {
    conditions_mismatched:
      "部分条件或评价规则不匹配，不能把真人差异归因于设计修改，也不能自动给出因果结论。",
    same_actual_build:
      "两次观察对应同一实际构建，不能推断设计改善，也不能自动给出因果结论。",
    build_identity_unknown:
      "缺少可核对的实际构建标识，只能并列观察真人结果，不能推断设计改善，也不能自动给出因果结论。",
    condition_matched_hypothesis:
      "条件匹配且实际构建不同；真人结果差异只作为关联与待复核假设，不能自动给出因果结论。",
  }[inferenceStatus];
  const reason = evidenceSufficient
    ? baseReason
    : `有效真人样本不足或为零，保留假设；${baseReason}`;
  return {
    dimension: "ux",
    label: "用户体验",
    status: comparable ? (evidenceSufficient ? "compared" : "insufficient_evidence") : "incomparable",
    comparable,
    denominator_included: true,
    rule_version: baselineDecision.policy_id ?? null,
    conditions,
    condition_differences: differences,
    evidence_sufficient: evidenceSufficient,
    gaps,
    baseline: baselineSnap,
    candidate: candidateSnap,
    groups,
    changes: groups.filter(
      (group) => JSON.stringify(group.baseline) !== JSON.stringify(group.candidate),
    ),
    attributions: groups.map((group) => ({
      change_id: group.condition,
      inference_status: inferenceStatus,
      attributed_to_design: false,
    })),
    attribution: {
      improvement_inferred: false,
      inference_status: inferenceStatus,
      reason,
      condition_differences: differences,
      hypotheses: [
        {
          statement: "观察到的真人判定差异是否由设计修改引起仍为假设，需同任务、同规则和匹配用户经验独立复验。",
          verified: false,
        },
      ],
      causal_conclusion: null,
    },
  };
}

function compareFunctional({ baselineVerification, candidateVerification, baselineRun, candidateRun, relation }) {
  if (!baselineVerification || !candidateVerification) {
    return {
      dimension: "functional",
      label: "功能",
      status: "not_connected",
      denominator_included: false,
      gaps: ["缺少两次 verification.json，功能维度未接入。"],
    };
  }
  const baselineViewport = baselineRun.viewport ?? null;
  const candidateViewport = candidateRun.viewport ?? null;
  const baselineBrowser = baselineRun.browser_version ?? baselineRun.executor?.browser_version ?? null;
  const candidateBrowser = candidateRun.browser_version ?? candidateRun.executor?.browser_version ?? null;
  const conditions = [
    condition(
      "task",
      {
        system_id: baselineRun.system?.id ?? null,
        suite_id: baselineRun.task?.suite_id ?? null,
        suite_version: baselineRun.task?.suite_version ?? null,
      },
      {
        system_id: candidateRun.system?.id ?? null,
        suite_id: candidateRun.task?.suite_id ?? null,
        suite_version: candidateRun.task?.suite_version ?? null,
      },
    ),
    condition(
      "rule_version",
      `${baselineVerification.kind}@${baselineVerification.version}`,
      `${candidateVerification.kind}@${candidateVerification.version}`,
    ),
    buildCondition(buildInfo(baselineRun), buildInfo(candidateRun), relation),
    condition("data", dataFingerprint(baselineRun), dataFingerprint(candidateRun)),
    condition("viewport", baselineViewport, candidateViewport),
    condition("browser", baselineBrowser, candidateBrowser),
  ];
  const required = new Set(["task", "rule_version", "data", "viewport", "browser"]);
  const comparable = conditions.every((item) => !required.has(item.id) || item.matched);
  const differences = buildDifferences(buildInfo(baselineRun), buildInfo(candidateRun), relation);
  for (const item of conditions) {
    if (required.has(item.id) && !item.matched) {
      differences.push({
        code: `${item.id.toUpperCase()}_MISMATCH`,
        message: `功能维度的${item.id}条件不一致，差异不可归因于设计修改。`,
        baseline: item.baseline,
        candidate: item.candidate,
      });
    }
  }
  const baselineTrials = Array.isArray(baselineRun.trials) ? baselineRun.trials : [];
  const candidateTrials = Array.isArray(candidateRun.trials) ? candidateRun.trials : [];
  const summaryOf = (trials) => ({
    planned: trials.length,
    passed: trials.filter((item) => item.verdict === "PASS").length,
    failed: trials.filter((item) => item.verdict === "FAIL").length,
    unknown: trials.filter((item) => item.verdict === "UNKNOWN").length,
  });
  const changes = compareTrials({
    baselineRun,
    candidateRun,
    baselineTrials,
    candidateTrials,
  });
  const changedSteps = compareSteps({
    baselineRun,
    candidateRun,
    baselineTrials,
    candidateTrials,
  });
  const attributable = differences.filter((item) =>
    ["_MISMATCH", "BUILD_UNVERIFIED"].some((suffix) => item.code.endsWith(suffix)),
  );
  return {
    dimension: "functional",
    label: "功能",
    status: comparable ? "compared" : "incomparable",
    comparable,
    denominator_included: true,
    rule_version: `${baselineVerification.kind}@${baselineVerification.version}`,
    conditions,
    condition_differences: differences,
    baseline: {
      run_id: baselineRun.run_id ?? null,
      gate_decision: baselineRun.gate_decision ?? null,
      state: baselineRun.state ?? null,
      counts: summaryOf(baselineTrials),
    },
    candidate: {
      run_id: candidateRun.run_id ?? null,
      gate_decision: candidateRun.gate_decision ?? null,
      state: candidateRun.state ?? null,
      counts: summaryOf(candidateTrials),
    },
    changes,
    changed_steps: changedSteps,
    degradations: changes.filter((item) => item.observation === "candidate_worse"),
    attributions: changes.map((item) => ({
      change_id: item.id,
      observation: item.observation,
      inference_status: attributable.length
        ? "conditions_mismatched"
        : relation.relation === "same"
          ? "same_actual_build"
          : relation.relation === "unknown"
            ? "build_identity_unknown"
            : "condition_matched_hypothesis",
      attributed_to_design: false,
    })),
    attribution: inference(comparable, relation, differences),
  };
}

function notConnected(dimension, label, gaps) {
  return {
    dimension,
    label,
    status: "not_connected",
    comparable: false,
    denominator_included: false,
    gaps,
  };
}

function buildDimensionSummary(dimensions) {
  const connected = [];
  const not_connected = [];
  const incomparable = [];
  for (const { id } of DIMENSIONS) {
    const dimension = dimensions[id];
    if (dimension.status === "not_connected") not_connected.push(id);
    else {
      connected.push(id);
      if (!dimension.comparable) incomparable.push(id);
    }
  }
  return {
    declared: DIMENSIONS.map((item) => item.id),
    connected,
    not_connected,
    incomparable,
    denominator: connected.length,
  };
}

function renderSummary(report) {
  const lines = [
    `设计对比 · 基线 ${report.baseline.run_id ?? "未知"} 对照候选 ${report.candidate.run_id ?? "未知"} · 检查版本 ${report.check_version}`,
    `- 构建：基线 ${report.build.baseline.id ?? "未记录"}（${report.build.baseline.version ?? "未记录"}）对照候选 ${report.build.candidate.id ?? "未记录"}（${report.build.candidate.version ?? "未记录"}）→ ${
      report.build.relation === "same"
        ? report.build.name_only_change
          ? "仅更改构建名，实际构建相同，不能推断设计改善"
          : "同一实际构建，不能推断设计改善"
        : report.build.relation === "different"
          ? "实际构建不同，仅并列观察差异"
          : "实际构建未确认，不能推断设计改善"
    }`,
  ];
  const labels = Object.fromEntries(DIMENSIONS.map((item) => [item.id, item.label]));
  const summary = report.dimension_summary;
  lines.push(
    `- 维度统计：已接入 ${summary.connected.length}（分母 ${summary.denominator}）；未接入 ${summary.not_connected.length}${summary.not_connected.length ? `（${summary.not_connected.map((id) => labels[id]).join("、")}）` : ""}；条件不匹配 ${summary.incomparable.length}`,
  );
  for (const { id, label } of DIMENSIONS) {
    const dimension = report.dimensions[id];
    if (dimension.status === "not_connected") {
      lines.push(`- ${label}：未接入，不参与分母；${dimension.gaps.join("；")}`);
      continue;
    }
    const statusLabel =
      { compared: "已对比", insufficient_evidence: "证据不足", incomparable: "条件不匹配" }[
        dimension.status
      ] ?? dimension.status;
    lines.push(
      `- ${label}：${statusLabel}；观察变化 ${dimension.changes?.length ?? 0}；归因 ${dimension.attribution?.inference_status ?? "未判定"}（${dimension.attribution?.reason ?? "未记录"}）`,
    );
    for (const item of dimension.condition_differences ?? []) {
      lines.push(`  - 条件差异 ${item.code}：${item.message}`);
    }
    for (const step of dimension.changed_steps ?? []) {
      if (step.kind === "ui_step") {
        lines.push(
          `  - 变化步骤 ${step.page ?? "未知页面"} ${step.id}${step.report_kind ? `（${step.report_kind} 报告）` : ""}（${step.changed_fields.join("、")}）`,
        );
      } else {
        lines.push(
          `  - 变化步骤 ${step.case_id}/${step.row_id}#${step.rep} ${step.source} 步骤 ${step.step}（${step.changed_fields.join("、")}）`,
        );
      }
    }
    for (const group of dimension.groups ?? []) {
      const before = group.baseline;
      const after = group.candidate;
      lines.push(
        `  - 分组 ${group.label}：有效样本 基线 ${before?.valid_tasks ?? 0}（参与者 ${before?.participants ?? 0}）/ 候选 ${after?.valid_tasks ?? 0}（参与者 ${after?.participants ?? 0}）；错误放行 基线 ${metricLine(before?.metrics?.false_release)}，候选 ${metricLine(after?.metrics?.false_release)}；误阻断 基线 ${metricLine(before?.metrics?.false_block)}，候选 ${metricLine(after?.metrics?.false_block)}`,
      );
    }
    for (const gap of dimension.gaps ?? []) {
      lines.push(`  - 缺口：${gap}`);
    }
  }
  lines.push("- 原始封存结论与文件保持不变；本比较不修改发布门禁，也不改变现有 CI 退出码含义。");
  return lines.join("\n");
}

export async function buildDesignComparison({
  baselineVerification = null,
  candidateVerification = null,
  baselineVerificationFile = null,
  candidateVerificationFile = null,
  baselineUi = null,
  candidateUi = null,
  baselineUiFile = null,
  candidateUiFile = null,
  baselineDecision = null,
  candidateDecision = null,
  baselineDecisionFile = null,
  candidateDecisionFile = null,
} = {}) {
  const baselineRun = baselineVerification ? primaryRun(baselineVerification) : null;
  const candidateRun = candidateVerification ? primaryRun(candidateVerification) : null;
  const baselineBuild = baselineRun ? buildInfo(baselineRun) : { id: null, version: null, commit: null };
  const candidateBuild = candidateRun ? buildInfo(candidateRun) : { id: null, version: null, commit: null };
  const relation = buildRelation(baselineBuild, candidateBuild);
  const dimensions = {
    functional: compareFunctional({
      baselineVerification,
      candidateVerification,
      baselineRun,
      candidateRun,
      relation,
    }),
    ui: compareUi({
      baselineVerification,
      candidateVerification,
      baselineUi,
      candidateUi,
      baselineRun,
      candidateRun,
      relation,
    }),
    ux: compareUx({
      baselineVerification,
      candidateVerification,
      baselineDecision,
      candidateDecision,
      baselineRun,
      candidateRun,
      relation,
    }),
    product_value: notConnected("product_value", "产品价值", [
      "产品价值维度未接入；缺少真人样本时保留产品价值缺口。",
    ]),
  };
  for (const dimension of Object.values(dimensions)) {
    if (dimension.attribution && !dimension.attribution.condition_differences) {
      dimension.attribution.condition_differences = [];
    }
  }
  const report = {
    schema_version: 1,
    kind: "design-comparison",
    check_version: DESIGN_COMPARISON_CHECK_VERSION,
    read_only: true,
    mutates_state: false,
    baseline: {
      verification_file: baselineVerificationFile,
      ui_file: baselineUiFile,
      decision_file: baselineDecisionFile,
      run_id:
        baselineRun?.run_id ??
        baselineUi?.run_id ??
        baselineDecision?.target?.run_id ??
        null,
      local_run_id:
        baselineRun?.local_run_id ??
        baselineUi?.local_run_id ??
        baselineDecision?.target?.local_run_id ??
        null,
    },
    candidate: {
      verification_file: candidateVerificationFile,
      ui_file: candidateUiFile,
      decision_file: candidateDecisionFile,
      run_id:
        candidateRun?.run_id ??
        candidateUi?.run_id ??
        candidateDecision?.target?.run_id ??
        null,
      local_run_id:
        candidateRun?.local_run_id ??
        candidateUi?.local_run_id ??
        candidateDecision?.target?.local_run_id ??
        null,
    },
    build: {
      baseline: baselineBuild,
      candidate: candidateBuild,
      relation: relation.relation,
      name_changed: relation.name_changed,
      name_only_change: relation.name_only_change,
    },
    sealed: {
      baseline: {
        verification_status: baselineVerification?.status ?? null,
        sealed_status: baselineVerification?.sealed?.status ?? null,
        state: baselineRun?.state ?? null,
        gate_decision: baselineRun?.gate_decision ?? null,
      },
      candidate: {
        verification_status: candidateVerification?.status ?? null,
        sealed_status: candidateVerification?.sealed?.status ?? null,
        state: candidateRun?.state ?? null,
        gate_decision: candidateRun?.gate_decision ?? null,
      },
    },
    dimensions,
    dimension_summary: buildDimensionSummary(dimensions),
    inputs: [],
  };
  report.summary_zh = renderSummary(report);
  return report;
}

export async function writeDesignComparison({ outputDir, report, inputFiles = [] } = {}) {
  if (typeof outputDir !== "string" || outputDir.trim() === "") {
    throw new Error("缺少输出目录");
  }
  const resolved = path.resolve(outputDir);
  const records = inputFiles.map((input) => ({
    role: input.role,
    file: path.resolve(input.file),
    sha256: input.sha256,
    unchanged: true,
  }));
  report.inputs.push(...records);
  for (const record of records) {
    const after = sha256(await readFile(record.file));
    if (after !== record.sha256) {
      record.unchanged = false;
      throw new Error(`输入文件在比较过程中发生变化: ${record.file}`);
    }
  }
  await mkdir(resolved, { recursive: true });
  const jsonPath = path.join(resolved, "design-comparison.json");
  const markdownPath = path.join(resolved, "design-comparison.md");
  await writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await writeFile(markdownPath, `${report.summary_zh}\n`, "utf8");
  return report;
}
