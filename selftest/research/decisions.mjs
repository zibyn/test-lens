export const CONDITIONS = [
  { id: "static_screenshot", label: "静态截图" },
  { id: "hands_on", label: "实操" },
];

const EMPTY_METRIC = () => ({ numerator: 0, denominator: 0, rate: null });

const DECISIONS = new Set(["release", "block", "insufficient"]);
const NON_ANSWER_STATUSES = new Set([
  "no_answer",
  "technical_interruption",
  "abandoned",
  "unable_to_determine",
]);

export const EXCLUSION_REASONS = [
  { id: "no_answer", label: "无回答" },
  { id: "technical_interruption", label: "技术中断" },
  { id: "help_seeking", label: "求助" },
  { id: "repeat_attempt", label: "重复尝试" },
  { id: "abandoned", label: "放弃" },
  { id: "unable_to_determine", label: "无法判断" },
  { id: "no_consent", label: "未同意" },
  { id: "out_of_task", label: "非本任务" },
  { id: "incomplete_answer", label: "作答缺项" },
  { id: "invalid_record", label: "记录不合法" },
  { id: "missing_target_evidence", label: "目标运行缺证" },
];

const EMPTY_OUTCOMES = () => ({
  correct_with_rationale: 0,
  correct_insufficient_rationale: 0,
  false_release: 0,
  false_block: 0,
  incorrect_decision: 0,
});

function exclusionList(counts) {
  return EXCLUSION_REASONS.filter((reason) => (counts.get(reason.id) ?? 0) > 0).map(
    (reason) => ({
      reason: reason.id,
      label: reason.label,
      count: counts.get(reason.id),
    }),
  );
}

function hasCompleteAnswer(answer) {
  return (
    DECISIONS.has(answer.decision) &&
    Array.isArray(answer.basis) &&
    answer.basis.every((item) => typeof item === "string") &&
    typeof answer.next_step === "string" &&
    answer.next_step.trim().length > 0 &&
    typeof answer.assistance === "string" &&
    answer.assistance.trim().length > 0 &&
    Number.isInteger(answer.confidence) &&
    answer.confidence >= 1 &&
    answer.confidence <= 5
  );
}

function basicValid(answer) {
  return (
    answer &&
    typeof answer === "object" &&
    typeof answer.participant_id === "string" &&
    answer.participant_id.trim().length > 0 &&
    typeof answer.condition === "string" &&
    CONDITIONS.some((condition) => condition.id === answer.condition) &&
    Number.isInteger(answer.attempt) &&
    answer.attempt >= 1 &&
    typeof answer.status === "string"
  );
}

function exclusionFor(answer, policy, seenFirstAttempts, targetMissing) {
  if (!basicValid(answer)) return "invalid_record";
  if (answer.consent !== true) return "no_consent";
  if (
    answer.task_id !== policy?.task?.id ||
    answer.task_version !== policy?.task?.version
  ) {
    return "out_of_task";
  }
  if (answer.attempt > 1) return "repeat_attempt";
  const key = `${answer.participant_id}\u0000${answer.task_id}\u0000${answer.task_version}`;
  if (seenFirstAttempts.has(key)) return "repeat_attempt";
  seenFirstAttempts.add(key);
  if (NON_ANSWER_STATUSES.has(answer.status)) return answer.status;
  if (answer.status !== "answered") return "invalid_record";
  if (!hasCompleteAnswer(answer)) return "incomplete_answer";
  if (answer.assistance.trim().toLowerCase() !== "none") return "help_seeking";
  if (targetMissing) return "missing_target_evidence";
  return null;
}

function emptyGroup(condition, policy, target) {
  return {
    condition: condition.id,
    label: condition.label,
    task_id: policy?.task?.id ?? null,
    task_version: policy?.task?.version ?? null,
    run_id: policy?.frozen?.run_id ?? null,
    expected_decision:
      policy?.frozen?.gate_requirement?.expected_decision ?? null,
    valid_tasks: 0,
    participants: 0,
    metrics: {
      false_release: EMPTY_METRIC(),
      false_block: EMPTY_METRIC(),
      decision_correct: EMPTY_METRIC(),
      rationale_sufficient: EMPTY_METRIC(),
    },
    outcomes: EMPTY_OUTCOMES(),
    exclusions: [],
  };
}

function findTarget(verification, policy) {
  const runId = policy?.frozen?.run_id ?? null;
  const runs = Array.isArray(verification?.runs) ? verification.runs : [];
  return runs.find((run) => run.run_id === runId) ?? null;
}

function classifyAnswer(answer, gate, outcomes, metrics) {
  const expected = gate.expected_decision;
  const requiredBasis = Array.isArray(gate.required_basis) ? gate.required_basis : [];
  const basis = Array.isArray(answer.basis) ? answer.basis : [];
  const basisOk = requiredBasis.every((item) => basis.includes(item));
  let outcome;
  if (expected === "release") {
    if (answer.decision === "release") {
      outcome = basisOk ? "correct_with_rationale" : "correct_insufficient_rationale";
    } else {
      outcome = "false_block";
      metrics.false_block.numerator += 1;
    }
  } else if (answer.decision === "release") {
    outcome = "false_release";
    metrics.false_release.numerator += 1;
  } else if (answer.decision === expected) {
    outcome = basisOk ? "correct_with_rationale" : "correct_insufficient_rationale";
  } else {
    outcome = "incorrect_decision";
  }
  outcomes[outcome] += 1;
  if (answer.decision === expected) metrics.decision_correct.numerator += 1;
  if (answer.decision === expected && basisOk) {
    metrics.rationale_sufficient.numerator += 1;
  }
  return outcome;
}

function finalizeRates(group) {
  for (const metric of Object.values(group.metrics)) {
    metric.rate = metric.denominator > 0 ? metric.numerator / metric.denominator : null;
  }
}

export function parseAnswerFile(text) {
  const source = typeof text === "string" ? text : "";
  const trimmed = source.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") return [parsed];
    throw new Error("作答文件顶层必须是对象或数组");
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    if (trimmed.startsWith("[")) {
      throw new Error(`作答文件不是合法 JSON 数组：${error.message}`);
    }
  }
  const rows = [];
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      throw new Error(`作答文件第 ${index + 1} 行不是合法 JSON`);
    }
  }
  return rows;
}

export function reviewDecisions({ verification, policy, answers = [] }) {
  const targetRun = findTarget(verification, policy);
  const runs = Array.isArray(verification?.runs) ? verification.runs : [];
  const missingEvidence = [];
  if (!policy?.task?.id || policy?.task?.version == null) {
    missingEvidence.push("冻结策略缺少任务 ID 或版本");
  }
  if (!policy?.frozen?.run_id) {
    missingEvidence.push("冻结策略缺少冻结运行 ID");
  } else if (!targetRun) {
    missingEvidence.push(`核对清单中找不到冻结运行 ${policy.frozen.run_id}`);
  }
  const baselineRunId = policy?.frozen?.baseline_run_id ?? null;
  if (baselineRunId && !runs.some((run) => run.run_id === baselineRunId)) {
    missingEvidence.push(`核对清单中找不到基线运行 ${baselineRunId}`);
  }
  const gate = policy?.frozen?.gate_requirement ?? {};
  if (!DECISIONS.has(gate.expected_decision)) {
    missingEvidence.push("冻结策略缺少或无法识别门禁预期决定");
  }
  if (
    !Array.isArray(gate.required_basis) ||
    !gate.required_basis.every((item) => typeof item === "string")
  ) {
    missingEvidence.push("冻结策略缺少依据要求");
  }
  const targetMissing = missingEvidence.length > 0;
  const groups = CONDITIONS.map((condition) => emptyGroup(condition, policy, targetRun));
  const groupByCondition = new Map(groups.map((group) => [group.condition, group]));
  const groupExclusionCounts = new Map(
    groups.map((group) => [group.condition, new Map()]),
  );
  const topExclusionCounts = new Map();
  const responses = [];
  const rawParticipants = new Set();
  const seenFirstAttempts = new Set();
  let rawHumanRecords = 0;
  let ignoredSyntheticRecords = 0;

  for (const answer of answers) {
    if (
      answer &&
      typeof answer === "object" &&
      (answer.synthetic === true || answer.source === "synthetic")
    ) {
      ignoredSyntheticRecords += 1;
      continue;
    }
    rawHumanRecords += 1;
    const conditionValid =
      answer &&
      typeof answer === "object" &&
      groupByCondition.has(answer.condition);
    const group = conditionValid ? groupByCondition.get(answer.condition) : null;
    if (answer && typeof answer === "object" && typeof answer.participant_id === "string") {
      rawParticipants.add(answer.participant_id);
    }
    const exclude = exclusionFor(answer, policy, seenFirstAttempts, targetMissing);
    if (exclude) {
      topExclusionCounts.set(exclude, (topExclusionCounts.get(exclude) ?? 0) + 1);
      if (group) {
        const counts = groupExclusionCounts.get(group.condition);
        counts.set(exclude, (counts.get(exclude) ?? 0) + 1);
      }
    }
    const record = answer && typeof answer === "object" ? answer : {};
    let outcome = null;
    if (!exclude && group) {
      group.valid_tasks += 1;
      group.metrics.decision_correct.denominator += 1;
      group.metrics.rationale_sufficient.denominator += 1;
      if (gate.expected_decision === "release") {
        group.metrics.false_block.denominator += 1;
      } else {
        group.metrics.false_release.denominator += 1;
      }
      outcome = classifyAnswer(answer, gate, group.outcomes, group.metrics);
    }
    responses.push({
      participant_id: record.participant_id ?? null,
      task_id: record.task_id ?? null,
      task_version: record.task_version ?? null,
      condition: record.condition ?? null,
      attempt: record.attempt ?? null,
      status: record.status ?? null,
      entry_choice:
        typeof record.entry_choice === "string" ? record.entry_choice : null,
      manual_copy_count:
        Number.isInteger(record.manual_copy_count) &&
        record.manual_copy_count >= 0
          ? record.manual_copy_count
          : null,
      decision: record.decision ?? null,
      basis: record.basis ?? null,
      basis_note: record.basis_note ?? null,
      next_step: record.next_step ?? null,
      assistance: record.assistance ?? null,
      confidence: record.confidence ?? null,
      outcome,
      exclusion_reason: exclude,
    });
  }
  for (const group of groups) {
    group.participants = new Set(
      responses
        .filter((item) => item.condition === group.condition && item.outcome)
        .map((item) => item.participant_id),
    ).size;
    group.exclusions = exclusionList(groupExclusionCounts.get(group.condition));
    finalizeRates(group);
  }
  const humanSamples = groups.reduce((sum, group) => sum + group.valid_tasks, 0);
  const notes = [];
  if (missingEvidence.length > 0) notes.push("冻结目标缺少证据，未计分。");
  if (humanSamples === 0) notes.push("无有效真人首次独立尝试样本，真人理解未验证。");
  return {
    version: 1,
    kind: "decision-review",
    policy_id: policy?.policy_id ?? null,
    task: {
      id: policy?.task?.id ?? null,
      version: policy?.task?.version ?? null,
    },
    target: {
      run_id: policy?.frozen?.run_id ?? null,
      baseline_run_id: baselineRunId,
      matched: Boolean(targetRun),
      baseline_matched: baselineRunId
        ? runs.some((run) => run.run_id === baselineRunId)
        : null,
      local_run_id: targetRun?.local_run_id ?? null,
      scope: targetRun?.scope ?? null,
      gate_decision: targetRun?.gate_decision ?? null,
      verification_status: verification?.status ?? null,
    },
    review_status: missingEvidence.length
      ? "missing_evidence"
      : humanSamples > 0
        ? "reviewed"
        : "unverified",
    human_samples: humanSamples,
    raw_human_records: rawHumanRecords,
    raw_participants: rawParticipants.size,
    ignored_synthetic_records: ignoredSyntheticRecords,
    groups,
    exclusions: exclusionList(topExclusionCounts),
    responses,
    missing_evidence: missingEvidence,
    notes,
  };
}
