// Pure classification and Chinese summary rendering for version decisions.

const DEFINITE_FAILURES = new Set(["BLOCKED", "FAILED", "REGRESSION"]);
const DECISION_LABELS = {
  BLOCKED: "关键项阻断",
  INCOMPLETE: "依据不完整",
  REGRESSION: "出现退化",
  FAILED: "未通过",
  CLEAR: "当前范围通过",
};
const STABILITY_LABELS = {
  STABLE: "全部通过",
  UNSTABLE: "有失败",
  INCOMPLETE: "有未知结果",
};

function decisionLabel(code) {
  const label = DECISION_LABELS[code];
  return label ? `${label}（${code}）` : code || "不可用";
}

function stabilityLabel(code, counts) {
  if (code === "STABLE" && counts && counts.planned === 1 && counts.passed === 1) {
    return "通过 1/1";
  }
  const label = STABILITY_LABELS[code];
  return label ? `${label}（${code}）` : code;
}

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
  return side === "candidate" ? "候选" : "对照";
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
  const flags = [kind === "fail" ? "失败" : "无法判定"];
  if (entry.blocking && kind === "fail") flags.push("关键项阻断");
  if (entry.first_failure && kind === "fail") flags.push("首次失败");
  if (entry.first_unknown && kind === "gap") flags.push("首次缺证");
  return [
    `- [${sideLabel(entry.side)}] 样例 ${entry.case_id}/${entry.row_id} · 第 ${entry.rep} 次`,
    `样例测试 ${entry.trial_id}`,
    `检查项 ${entry.check_id} ${entry.status}（${flags.join("，")}）`,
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
  return `- 样例 ${change.case_id}/${change.row_id}：对照 ${before.passed}/${before.planned}（失败 ${before.failed}，无法判定 ${before.unknown}，${stabilityLabel(change.before, before)}）→ 当前 ${after.passed}/${after.planned}（失败 ${after.failed}，无法判定 ${after.unknown}，${stabilityLabel(change.after, after)}）`;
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
  partialKinds = [],
  baselineIncomplete,
  candidateUnknown,
}) {
  const lines = [`版本对比摘要 · 候选测试运行 ${runId} 对照运行 ${basisRunId}`];
  const outcomeText = {
    clear: "可放行",
    failure: "明确失败或关键项阻断",
    insufficient: "证据或条件不足",
  }[outcome.outcome];
  if (sealedDecision) {
    lines.push(`- 单次结论：${decisionLabel(sealedDecision)}（策略 ${sealedPolicy || "未知"}）`);
  } else {
    lines.push("- 单次结论：不可用");
  }
  if (comparisonDecision) {
    lines.push(
      `- 对比结论：${decisionLabel(comparisonDecision)}（策略 ${comparisonPolicy || "未知"}）`,
    );
  } else {
    lines.push("- 对比结论：不可用");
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
    lines.push("", "关键项阻断与失败：");
    for (const entry of failures) lines.push(evidenceLine(entry, "fail"));
  }
  if (gaps.length > 0) {
    lines.push("", "缺证与无法判定：");
    for (const entry of gaps) lines.push(evidenceLine(entry, "gap"));
  }
  const changes = comparison?.changes || [];
  lines.push("", "逐样例变化：");
  if (changes.length === 0) {
    lines.push("- 无可比差异样例");
  } else {
    for (const change of changes) lines.push(changeLine(change));
  }
  const notes = [];
  if (partialScope) {
    if (partialKinds.includes("selected")) {
      notes.push(
        "本次或对照运行为指定样例（selection.kind != all）；指定样例即使选全也属于局部，不能代替全量测试。",
      );
    } else if (partialKinds.length > 0 && partialKinds.every((kind) => kind === "failed")) {
      notes.push(
        "本次或对照运行只复测原运行中失败过的样例（selection.kind != all）；复测失败样例不能代替全量测试。",
      );
    } else {
      notes.push(
        "本次或对照运行为局部范围（selection.kind != all），不能代替全量测试。",
      );
    }
  }
  if (comparison) {
    notes.push("单次结论读取原封存报告；本次对比按当前规则重新检查双方证据，不修改原封存报告。");
  }
  if (comparison?.recomputed) {
    notes.push(
      `本次对比在此前已保存的对比记录上按当前规则重新计算（首次对比记录时间 ${comparison.created_ms}，本次评估时间 ${comparison.evaluated_ms}），不能视为首次比较时的结论。`,
    );
  }
  if (baselineIncomplete) {
    notes.push("对照运行存在缺证，证据不足，不能据此放行。");
  }
  if (candidateUnknown) {
    notes.push("候选存在无法判定的样例测试；无法判定不得计为通过。");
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
    "定位说明：每条证据列出检查项、样例、样例测试与来源；当前结论仅陈述已观测事实。",
  );
  return lines.join("\n");
}
