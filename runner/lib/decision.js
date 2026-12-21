// Pure classification and Chinese summary rendering for version decisions.

const DEFINITE_FAILURES = new Set(["BLOCKED", "FAILED", "REGRESSION"]);

export function decideOutcome({ sealedDecision, comparisonDecision, comparable }) {
  const sealedIsDefinite = DEFINITE_FAILURES.has(sealedDecision);
  const comparisonIsDefinite = DEFINITE_FAILURES.has(comparisonDecision);
  if (sealedIsDefinite || comparisonIsDefinite) {
    const conclusion =
      sealedDecision === "BLOCKED" || comparisonDecision === "BLOCKED"
        ? "BLOCKED"
        : comparisonIsDefinite
          ? comparisonDecision
          : sealedDecision;
    return { exit_code: 1, outcome: "failure", conclusion };
  }
  if (comparable && sealedDecision === "CLEAR" && comparisonDecision === "CLEAR") {
    return { exit_code: 0, outcome: "clear", conclusion: "CLEAR" };
  }
  return {
    exit_code: 2,
    outcome: "insufficient",
    conclusion: comparisonDecision || sealedDecision || "INCOMPLETE",
  };
}

function plain(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value ?? null);
}

function sideLabel(side) {
  return side === "candidate" ? "候选" : "基线";
}

function sourceLabel(entry) {
  const parts = [];
  if (entry.source_id) parts.push(`来源 ${entry.source_id}`);
  if (Array.isArray(entry.sources) && entry.sources.length > 0) {
    parts.push(`证据源 ${entry.sources.join("、")}`);
  }
  if (Array.isArray(entry.artifact_ids) && entry.artifact_ids.length > 0) {
    parts.push(`附件 ${entry.artifact_ids.join("、")}`);
  }
  return parts.length > 0 ? parts.join("；") : "来源 无";
}

function evidenceLine(entry, kind) {
  const flags = [kind === "fail" ? "失败" : "未知"];
  if (entry.blocking && kind === "fail") flags.push("阻断");
  if (entry.first_failure && kind === "fail") flags.push("首次违反");
  if (entry.first_unknown && kind === "gap") flags.push("首次缺证");
  return [
    `- [${sideLabel(entry.side)}] 样本 ${entry.case_id}/${entry.row_id} 第 ${entry.rep} 次`,
    `试验 ${entry.trial_id}`,
    `规则 ${entry.check_id} ${entry.status}（${flags.join("，")}）`,
    `实际 ${plain(entry.actual)}；预期 ${plain(entry.expected)}`,
    entry.reason ? `原因 ${entry.reason}` : null,
    sourceLabel(entry),
  ]
    .filter(Boolean)
    .join("；");
}

function changeLine(change) {
  const before = change.before_counts || {};
  const after = change.after_counts || {};
  return `- 样本 ${change.case_id}/${change.row_id}：基线 ${before.passed}/${before.planned}（失败 ${before.failed}，未知 ${before.unknown}，${change.before}）→ 当前 ${after.passed}/${after.planned}（失败 ${after.failed}，未知 ${after.unknown}，${change.after}）`;
}

export function renderDecisionSummary({
  runId,
  basisRunId,
  outcome,
  sealedDecision,
  comparisonDecision,
  sealedPolicy,
  comparisonPolicy,
  comparison,
  error,
  partialScope,
  baselineIncomplete,
  candidateUnknown,
}) {
  const lines = [`版本对比摘要 · 候选 ${runId} 对照基线 ${basisRunId}`];
  const outcomeText = {
    clear: "可放行",
    failure: "明确失败或阻断",
    insufficient: "证据或条件不足",
  }[outcome.outcome];
  if (sealedDecision) {
    lines.push(`- 本次封存结论：${sealedDecision}（策略 ${sealedPolicy || "未知"}）`);
  } else {
    lines.push("- 本次封存结论：不可用");
  }
  if (comparisonDecision) {
    lines.push(`- 基线对比结论：${comparisonDecision}（策略 ${comparisonPolicy || "未知"}）`);
  } else {
    lines.push("- 基线对比结论：不可用");
  }
  lines.push(`- 处置结果：${outcomeText}（退出码 ${outcome.exit_code}）`);
  if (error) {
    lines.push(`- 不可比或不可用原因：${error.message}`);
    if (error.code) lines.push(`- 错误代码：${error.code}`);
  }
  const evidence = comparison?.rule_evidence || [];
  const failures = evidence
    .filter((entry) => entry.status === "FAIL")
    .sort((a, b) => {
      if (a.side !== b.side) return a.side === "candidate" ? -1 : 1;
      if (Boolean(a.blocking) !== Boolean(b.blocking)) return a.blocking ? -1 : 1;
      return 0;
    });
  const gaps = evidence
    .filter((entry) => entry.status === "UNKNOWN")
    .sort((a, b) => (a.side === b.side ? 0 : a.side === "candidate" ? -1 : 1));

  if (failures.length > 0) {
    lines.push("", "关键阻断与明确失败：");
    for (const entry of failures) lines.push(evidenceLine(entry, "fail"));
  }
  if (gaps.length > 0) {
    lines.push("", "缺证与未知：");
    for (const entry of gaps) lines.push(evidenceLine(entry, "gap"));
  }
  const changes = comparison?.changes || [];
  lines.push("", "逐行变化：");
  if (changes.length === 0) {
    lines.push("- 无可比差异行");
  } else {
    for (const change of changes) lines.push(changeLine(change));
  }
  const notes = [];
  if (partialScope) {
    notes.push("本次或基线为局部范围（selection.kind != all），局部复测不能代替全量回归。");
  }
  if (baselineIncomplete) {
    notes.push("基线存在缺证，基线证据不足，不能据此放行。");
  }
  if (candidateUnknown) {
    notes.push("候选存在未知试验；未知不得计为通过。");
  }
  if (error) {
    notes.push("对比不可用或条件不完整，不能用于放行。");
  }
  if (notes.length > 0) {
    lines.push("", "缺口与范围说明：");
    for (const note of notes) lines.push(`- ${note}`);
  }
  lines.push(
    "",
    "定位说明：每条证据列出规则、样本、试验与来源；当前结论仅陈述已观测事实。",
  );
  return lines.join("\n");
}
