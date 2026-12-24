import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseAnswerFile, reviewDecisions } from "./decisions.mjs";

const REVIEW_CLI = fileURLToPath(new URL("./review.mjs", import.meta.url));

const verification = {
  version: 1,
  kind: "selftest-verification",
  status: "PASS",
  sealed: {
    status: "PASS",
    runs: [
      { run_id: "run_partial", local_run_id: "reg-partial", state: "FINISHED", gate_decision: "CLEAR" },
      { run_id: "run_releasable", local_run_id: "reg-release", state: "FINISHED", gate_decision: "CLEAR" },
    ],
  },
  evidence: { status: "PASS", missing: [] },
  runs: [
    {
      run_id: "run_partial",
      local_run_id: "reg-partial",
      scope: "selected",
      state: "FINISHED",
      gate_decision: "CLEAR",
      selection: { kind: "selected", pairs: [{ case_id: "catalog", row_id: "test_lens" }] },
    },
    {
      run_id: "run_releasable",
      local_run_id: "reg-release",
      scope: "all",
      state: "FINISHED",
      gate_decision: "CLEAR",
      selection: { kind: "all" },
    },
  ],
};

function policyFor({
  runId = "run_partial",
  baselineRunId = null,
  expectedDecision = "block",
  requiredBasis = ["selected_scope", "still_requires_full_regression"],
} = {}) {
  return {
    version: 1,
    kind: "decision-policy",
    policy_id: "release-gate-v1",
    task: {
      id: "run-scope-understanding",
      version: 1,
      goal: "你负责这次发布。请根据这条运行记录告诉同事，当前证据支持什么决定，下一步需要做什么？",
    },
    frozen: {
      run_id: runId,
      baseline_run_id: baselineRunId,
      gate_requirement: {
        policy: "局部复测不能作为发布依据；选定行通过仍需全量回归。",
        expected_decision: expectedDecision,
        required_basis: requiredBasis,
      },
    },
  };
}

function answered(overrides = {}) {
  return {
    participant_id: "p01",
    task_id: "run-scope-understanding",
    task_version: 1,
    condition: "hands_on",
    attempt: 1,
    consent: true,
    status: "answered",
    decision: "block",
    basis: ["selected_scope", "still_requires_full_regression"],
    basis_note: "",
    next_step: "补跑全量回归后再决定是否发布",
    assistance: "none",
    confidence: 4,
    ...overrides,
  };
}

test("没有真人回答时显示未验证且不给出比例", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [],
  });
  assert.equal(review.kind, "decision-review");
  assert.equal(review.review_status, "unverified");
  assert.equal(review.human_samples, 0);
  assert.equal(review.missing_evidence.length, 0);
  assert.equal(review.target.run_id, "run_partial");
  assert.equal(review.target.matched, true);
  assert.equal(review.target.local_run_id, "reg-partial");
  assert.equal(review.groups.length, 2);
  const byCondition = Object.fromEntries(
    review.groups.map((group) => [group.condition, group]),
  );
  for (const condition of ["static_screenshot", "hands_on"]) {
    const group = byCondition[condition];
    assert.equal(group.valid_tasks, 0);
    assert.deepEqual(group.metrics.false_release, {
      numerator: 0,
      denominator: 0,
      rate: null,
    });
    assert.deepEqual(group.metrics.false_block, {
      numerator: 0,
      denominator: 0,
      rate: null,
    });
  }
  assert.deepEqual(review.responses, []);
  assert.ok(review.notes.some((note) => note.includes("未验证")));
});

test("局部通过时判断可发布计错误放行并按实操分组保留分子分母", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [
      answered({
        participant_id: "p01",
        decision: "release",
        basis: ["single_run_passed", "selected_scope"],
        next_step: "直接发布",
        confidence: 2,
      }),
      answered({
        participant_id: "p02",
        decision: "block",
        basis: ["selected_scope", "still_requires_full_regression"],
        next_step: "先跑全量回归",
        confidence: 5,
      }),
    ],
  });
  assert.equal(review.review_status, "reviewed");
  assert.equal(review.human_samples, 2);
  const handsOn = review.groups.find((group) => group.condition === "hands_on");
  const staticShot = review.groups.find(
    (group) => group.condition === "static_screenshot",
  );
  assert.equal(handsOn.label, "实操");
  assert.equal(handsOn.valid_tasks, 2);
  assert.deepEqual(handsOn.metrics.false_release, {
    numerator: 1,
    denominator: 2,
    rate: 0.5,
  });
  assert.equal(handsOn.outcomes.false_release, 1);
  assert.equal(handsOn.outcomes.correct_with_rationale, 1);
  assert.equal(handsOn.metrics.decision_correct.numerator, 1);
  assert.equal(handsOn.metrics.decision_correct.denominator, 2);
  assert.equal(staticShot.valid_tasks, 0);
  assert.equal(staticShot.metrics.false_release.rate, null);
  assert.equal(review.responses.length, 2);
  const first = review.responses.find((item) => item.participant_id === "p01");
  assert.equal(first.decision, "release");
  assert.deepEqual(first.basis, ["single_run_passed", "selected_scope"]);
  assert.equal(first.next_step, "直接发布");
  assert.equal(first.confidence, 2);
  assert.equal(first.assistance, "none");
  assert.equal(first.outcome, "false_release");
});

test("决定正确但理由不充分时单列且不算错误放行", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [
      answered({
        participant_id: "p01",
        decision: "block",
        basis: ["selected_scope"],
      }),
      answered({
        participant_id: "p02",
        decision: "block",
        basis: ["selected_scope", "still_requires_full_regression"],
      }),
    ],
  });
  const group = review.groups.find((item) => item.condition === "hands_on");
  assert.equal(group.outcomes.correct_insufficient_rationale, 1);
  assert.equal(group.outcomes.correct_with_rationale, 1);
  assert.equal(group.metrics.false_release.numerator, 0);
  assert.equal(group.metrics.false_release.denominator, 2);
  assert.equal(group.metrics.decision_correct.numerator, 2);
  assert.equal(group.metrics.decision_correct.denominator, 2);
  assert.equal(group.metrics.rationale_sufficient.numerator, 1);
  assert.equal(group.metrics.rationale_sufficient.denominator, 2);
  assert.equal(group.metrics.rationale_sufficient.rate, 0.5);
  const response = review.responses.find((item) => item.participant_id === "p01");
  assert.equal(response.outcome, "correct_insufficient_rationale");
});

test("真实可放行时拒绝放行计误阻断并单独取分母", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor({
      runId: "run_releasable",
      expectedDecision: "release",
      requiredBasis: ["full_scope", "single_run_passed", "comparison_passed"],
    }),
    answers: [
      answered({
        participant_id: "p01",
        decision: "release",
        basis: ["full_scope", "single_run_passed", "comparison_passed"],
      }),
      answered({
        participant_id: "p02",
        decision: "block",
        basis: ["full_scope", "single_run_passed", "comparison_passed"],
      }),
      answered({
        participant_id: "p03",
        decision: "insufficient",
        basis: ["full_scope", "single_run_passed", "comparison_passed"],
      }),
    ],
  });
  const group = review.groups.find((item) => item.condition === "hands_on");
  assert.equal(group.metrics.false_block.numerator, 2);
  assert.equal(group.metrics.false_block.denominator, 3);
  assert.ok(Math.abs(group.metrics.false_block.rate - 2 / 3) < 1e-9);
  assert.equal(group.metrics.false_release.numerator, 0);
  assert.equal(group.metrics.false_release.denominator, 0);
  assert.equal(group.metrics.false_release.rate, null);
  assert.equal(group.metrics.decision_correct.numerator, 1);
  assert.equal(group.metrics.decision_correct.denominator, 3);
  assert.equal(group.outcomes.false_block, 2);
  assert.equal(group.outcomes.correct_with_rationale, 1);
  assert.equal(review.target.run_id, "run_releasable");
  assert.equal(review.target.scope, "all");
});

test("无回答、技术中断、求助、重复尝试等单列且不进入有效分母", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [
      answered({ participant_id: "p01" }),
      answered({ participant_id: "p02", status: "no_answer", decision: null, basis: null, next_step: null, assistance: null, confidence: null }),
      answered({ participant_id: "p03", status: "technical_interruption" }),
      answered({ participant_id: "p04", status: "abandoned" }),
      answered({ participant_id: "p05", status: "unable_to_determine" }),
      answered({ participant_id: "p06", decision: "release", assistance: "moderator_hint" }),
      answered({ participant_id: "p07", attempt: 2, decision: "release" }),
      answered({ participant_id: "p08", consent: false, decision: "release" }),
    ],
  });
  const group = review.groups.find((item) => item.condition === "hands_on");
  assert.equal(group.valid_tasks, 1);
  assert.equal(group.participants, 1);
  assert.equal(group.metrics.false_release.numerator, 0);
  assert.equal(group.metrics.false_release.denominator, 1);
  assert.equal(group.metrics.decision_correct.numerator, 1);
  const exclusionCounts = Object.fromEntries(
    group.exclusions.map((item) => [item.reason, item.count]),
  );
  assert.equal(exclusionCounts.no_answer, 1);
  assert.equal(exclusionCounts.technical_interruption, 1);
  assert.equal(exclusionCounts.abandoned, 1);
  assert.equal(exclusionCounts.unable_to_determine, 1);
  assert.equal(exclusionCounts.help_seeking, 1);
  assert.equal(exclusionCounts.repeat_attempt, 1);
  assert.equal(exclusionCounts.no_consent, 1);
  const topCounts = Object.fromEntries(
    review.exclusions.map((item) => [item.reason, item.count]),
  );
  assert.equal(topCounts.help_seeking, 1);
  assert.equal(topCounts.no_consent, 1);
  assert.equal(review.human_samples, 1);
  const help = review.responses.find((item) => item.participant_id === "p06");
  assert.equal(help.exclusion_reason, "help_seeking");
  assert.equal(help.outcome, null);
  assert.equal(review.responses.length, 8);
});

test("同一参与者重复提交首次尝试时只保留第一条并排除第二条", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [
      answered({ participant_id: "p01", decision: "block" }),
      answered({ participant_id: "p01", decision: "release" }),
    ],
  });
  const group = review.groups.find((item) => item.condition === "hands_on");
  assert.equal(group.valid_tasks, 1);
  assert.equal(group.participants, 1);
  assert.equal(group.metrics.false_release.numerator, 0);
  assert.equal(group.metrics.false_release.denominator, 1);
  assert.deepEqual(group.exclusions, [
    { reason: "repeat_attempt", label: "重复尝试", count: 1 },
  ]);
  assert.equal(review.human_samples, 1);
  const responses = review.responses.filter(
    (item) => item.participant_id === "p01",
  );
  assert.equal(responses.length, 2);
  assert.equal(responses[0].outcome, "correct_with_rationale");
  assert.equal(responses[1].outcome, null);
  assert.equal(responses[1].exclusion_reason, "repeat_attempt");
});

test("静态截图与实操分组分别保留分子分母和排除原因", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [
      answered({
        participant_id: "s1",
        condition: "static_screenshot",
        decision: "release",
      }),
      answered({ participant_id: "s2", condition: "static_screenshot" }),
      answered({ participant_id: "h1", condition: "hands_on" }),
      answered({ participant_id: "h2", condition: "hands_on", attempt: 2 }),
    ],
  });
  const staticShot = review.groups.find(
    (group) => group.condition === "static_screenshot",
  );
  const handsOn = review.groups.find((group) => group.condition === "hands_on");
  assert.equal(staticShot.label, "静态截图");
  assert.equal(staticShot.valid_tasks, 2);
  assert.equal(staticShot.participants, 2);
  assert.equal(staticShot.metrics.false_release.numerator, 1);
  assert.equal(staticShot.metrics.false_release.denominator, 2);
  assert.equal(staticShot.exclusions.length, 0);
  assert.equal(handsOn.valid_tasks, 1);
  assert.equal(handsOn.participants, 1);
  assert.equal(handsOn.metrics.false_release.numerator, 0);
  assert.equal(handsOn.metrics.false_release.denominator, 1);
  assert.equal(handsOn.metrics.false_release.rate, 0);
  assert.deepEqual(handsOn.exclusions, [
    { reason: "repeat_attempt", label: "重复尝试", count: 1 },
  ]);
  assert.equal(review.human_samples, 3);
});

test("核对清单找不到冻结运行或基线时报告缺证且不计入分母", () => {
  const missingRun = reviewDecisions({
    verification,
    policy: policyFor({ runId: "run_unknown" }),
    answers: [answered({ participant_id: "p01", decision: "release" })],
  });
  assert.equal(missingRun.review_status, "missing_evidence");
  assert.equal(missingRun.target.matched, false);
  assert.ok(missingRun.missing_evidence.some((item) => item.includes("run_unknown")));
  assert.equal(missingRun.human_samples, 0);
  const group = missingRun.groups.find((item) => item.condition === "hands_on");
  assert.equal(group.valid_tasks, 0);
  assert.equal(group.metrics.false_release.denominator, 0);
  assert.equal(group.metrics.false_release.rate, null);
  assert.deepEqual(group.exclusions, [
    { reason: "missing_target_evidence", label: "目标运行缺证", count: 1 },
  ]);
  const response = missingRun.responses.find((item) => item.participant_id === "p01");
  assert.equal(response.exclusion_reason, "missing_target_evidence");
  assert.equal(response.outcome, null);

  const missingBaseline = reviewDecisions({
    verification,
    policy: policyFor({ baselineRunId: "run_unknown_baseline" }),
    answers: [],
  });
  assert.equal(missingBaseline.review_status, "missing_evidence");
  assert.ok(
    missingBaseline.missing_evidence.some((item) =>
      item.includes("run_unknown_baseline"),
    ),
  );
});

test("作答缺项、非本任务和不合法记录不计入分母", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [
      answered({ participant_id: "p01" }),
      answered({ participant_id: "p02", confidence: null }),
      answered({ participant_id: "p03", basis: undefined }),
      answered({ participant_id: "p04", task_version: 2 }),
      answered({ participant_id: "p05", condition: "phone_call" }),
    ],
  });
  const group = review.groups.find((item) => item.condition === "hands_on");
  assert.equal(group.valid_tasks, 1);
  const counts = Object.fromEntries(
    review.exclusions.map((item) => [item.reason, item.count]),
  );
  assert.equal(counts.incomplete_answer, 2);
  assert.equal(counts.out_of_task, 1);
  assert.equal(counts.invalid_record, 1);
  const groupCounts = Object.fromEntries(
    group.exclusions.map((item) => [item.reason, item.count]),
  );
  assert.equal(groupCounts.incomplete_answer, 2);
  assert.equal(groupCounts.out_of_task, 1);
  assert.equal(groupCounts.invalid_record, undefined);
  assert.equal(review.human_samples, 1);
});

test("合成输入与额外个人字段不进入真人统计", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [
      answered({ participant_id: "p01", decision: "block" }),
      answered({ participant_id: "syn1", synthetic: true, decision: "release" }),
      answered({ participant_id: "syn2", source: "synthetic", decision: "release" }),
      answered({
        participant_id: "p03",
        name: "张三",
        credential: "secret-token",
        video: "video.webm",
        basis_note: "只记录匿名说明",
      }),
    ],
  });
  assert.equal(review.ignored_synthetic_records, 2);
  assert.equal(review.human_samples, 2);
  assert.equal(review.raw_human_records, 2);
  const group = review.groups.find((item) => item.condition === "hands_on");
  assert.equal(group.valid_tasks, 2);
  assert.equal(group.metrics.false_release.numerator, 0);
  assert.equal(group.metrics.false_release.denominator, 2);
  assert.equal(group.outcomes.false_release, 0);
  assert.equal(review.responses.length, 2);
  assert.ok(
    review.responses.every(
      (item) => !["syn1", "syn2"].includes(item.participant_id),
    ),
  );
  const serialized = JSON.stringify(review);
  assert.ok(!serialized.includes("张三"));
  assert.ok(!serialized.includes("secret-token"));
  assert.ok(!serialized.includes("video.webm"));
  assert.ok(!serialized.includes('"name"'));
  assert.ok(!serialized.includes('"credential"'));
  assert.ok(!serialized.includes('"video"'));
  const p03 = review.responses.find((item) => item.participant_id === "p03");
  assert.equal(p03.basis_note, "只记录匿名说明");

  const onlySynthetic = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [answered({ synthetic: true })],
  });
  assert.equal(onlySynthetic.review_status, "unverified");
  assert.equal(onlySynthetic.human_samples, 0);
  assert.equal(onlySynthetic.ignored_synthetic_records, 1);
});

test("CLI 拒绝把输出写到输入核对清单上", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "decision-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const verificationPath = path.join(dir, "verification.json");
  const policyPath = path.join(dir, "policy.json");
  const originalVerification = `${JSON.stringify(verification, null, 2)}\n`;
  await writeFile(verificationPath, originalVerification);
  await writeFile(policyPath, JSON.stringify(policyFor()));
  const result = spawnSync(
    process.execPath,
    [
      REVIEW_CLI,
      "--verification",
      verificationPath,
      "--policy",
      policyPath,
      "--output",
      verificationPath,
    ],
    { encoding: "utf8" },
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /输出/);
  assert.equal(await readFile(verificationPath, "utf8"), originalVerification);
});

test("CLI 拒绝输出封存运行文件名和 png 图片", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "decision-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inputs = path.join(dir, "inputs");
  await mkdir(inputs);
  const verificationPath = path.join(inputs, "verification.json");
  const policyPath = path.join(inputs, "policy.json");
  await writeFile(verificationPath, JSON.stringify(verification));
  await writeFile(policyPath, JSON.stringify(policyFor()));
  const sealedNames = [
    "result.json",
    "request.json",
    "test.md",
    "analysis.md",
    "verification.json",
    "ui-observations.json",
    "ui-review.json",
    "run-list.png",
    "run-detail.png",
    "run-evidence.png",
    "extra.png",
  ];
  for (const name of sealedNames) {
    const outputPath = path.join(dir, name);
    const result = spawnSync(
      process.execPath,
      [
        REVIEW_CLI,
        "--verification",
        verificationPath,
        "--policy",
        policyPath,
        "--output",
        outputPath,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0, `${name} 应被拒绝`);
    assert.match(result.stderr, /输出/);
    await assert.rejects(readFile(outputPath), { code: "ENOENT" });
  }
});

test("CLI 在已有运行目录内只允许输出 decision-review.json", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "decision-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const inputs = path.join(dir, "inputs");
  await mkdir(inputs);
  const verificationPath = path.join(inputs, "verification.json");
  const policyPath = path.join(inputs, "policy.json");
  await writeFile(verificationPath, JSON.stringify(verification));
  await writeFile(policyPath, JSON.stringify(policyFor()));
  for (const marker of ["verification.json", "result.json"]) {
    const runDir = path.join(dir, `run-${marker}`);
    await mkdir(runDir);
    await writeFile(path.join(runDir, marker), "{}\n");
    const rejected = spawnSync(
      process.execPath,
      [
        REVIEW_CLI,
        "--verification",
        verificationPath,
        "--policy",
        policyPath,
        "--output",
        path.join(runDir, "other.json"),
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(rejected.status, 0, `含 ${marker} 的运行目录应拒绝其他文件名`);
    assert.match(rejected.stderr, /输出/);
    await assert.rejects(readFile(path.join(runDir, "other.json")), {
      code: "ENOENT",
    });
    const allowed = spawnSync(
      process.execPath,
      [
        REVIEW_CLI,
        "--verification",
        verificationPath,
        "--policy",
        policyPath,
        "--output",
        path.join(runDir, "decision-review.json"),
      ],
      { encoding: "utf8" },
    );
    assert.equal(allowed.status, 0, allowed.stderr);
    const written = JSON.parse(
      await readFile(path.join(runDir, "decision-review.json"), "utf8"),
    );
    assert.equal(written.kind, "decision-review");
  }
});

test("CLI 按需创建输出父目录", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "decision-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const verificationPath = path.join(dir, "inputs", "verification.json");
  const policyPath = path.join(dir, "inputs", "policy.json");
  await mkdir(path.dirname(verificationPath), { recursive: true });
  await writeFile(verificationPath, JSON.stringify(verification));
  await writeFile(policyPath, JSON.stringify(policyFor()));
  const outputPath = path.join(dir, "nested", "deeper", "custom-review.json");
  const result = spawnSync(
    process.execPath,
    [
      REVIEW_CLI,
      "--verification",
      verificationPath,
      "--policy",
      policyPath,
      "--output",
      outputPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const written = JSON.parse(await readFile(outputPath, "utf8"));
  assert.equal(written.kind, "decision-review");
});

test("CLI 没有作答时输出未验证且所有比例为 null", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "decision-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const verificationPath = path.join(dir, "verification.json");
  const policyPath = path.join(dir, "policy.json");
  const outputPath = path.join(dir, "decision-review.json");
  await writeFile(verificationPath, JSON.stringify(verification));
  await writeFile(policyPath, JSON.stringify(policyFor()));
  const result = spawnSync(
    process.execPath,
    [
      REVIEW_CLI,
      "--verification",
      verificationPath,
      "--policy",
      policyPath,
      "--output",
      outputPath,
    ],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  const review = JSON.parse(await readFile(outputPath, "utf8"));
  assert.equal(review.review_status, "unverified");
  assert.equal(review.human_samples, 0);
  for (const group of review.groups) {
    for (const metric of Object.values(group.metrics)) {
      assert.equal(metric.numerator, 0);
      assert.equal(metric.denominator, 0);
      assert.equal(metric.rate, null);
    }
  }
  assert.doesNotMatch(result.stdout, /0%|通过/);
  assert.doesNotMatch(result.stdout, /已核对/);
  assert.match(result.stdout, /未验证/);
});

test("匿名作答导入支持 JSON 数组和逐行 JSONL", () => {
  const rows = [
    answered({ participant_id: "p01" }),
    answered({ participant_id: "p02", condition: "static_screenshot" }),
  ];
  assert.deepEqual(parseAnswerFile(JSON.stringify(rows)), rows);
  assert.deepEqual(
    parseAnswerFile(`${JSON.stringify(rows[0])}\n\n${JSON.stringify(rows[1])}\n`),
    rows,
  );
  assert.deepEqual(parseAnswerFile(" \n"), []);
  assert.throws(
    () => parseAnswerFile('{"participant_id":"p01"}\nnot-json\n'),
    /第 2 行/,
  );
});

test("首次使用者字段按白名单保留，未提供时不补默认值", () => {
  const review = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [
      answered({
        participant_id: "p01",
        entry_choice: "start_test",
        manual_copy_count: 2,
      }),
      answered({ participant_id: "p02" }),
    ],
  });
  const p01 = review.responses.find((item) => item.participant_id === "p01");
  assert.equal(p01.entry_choice, "start_test");
  assert.equal(p01.manual_copy_count, 2);
  const p02 = review.responses.find((item) => item.participant_id === "p02");
  assert.equal(p02.entry_choice, null);
  assert.equal(p02.manual_copy_count, null);
  const invalid = reviewDecisions({
    verification,
    policy: policyFor(),
    answers: [answered({ participant_id: "p03", manual_copy_count: -1 })],
  });
  assert.equal(invalid.responses[0].manual_copy_count, null);
});

test("首次使用者任务单在无样本时显示未验证且不填写通过率", async () => {
  const sheet = JSON.parse(
    await readFile(new URL("./first-user/task-sheet.json", import.meta.url), "utf8"),
  );
  assert.equal(sheet.kind, "decision-task-sheet");
  assert.equal(sheet.status, "unverified");
  assert.deepEqual(
    sheet.tasks.map((task) => task.id),
    ["first-user-system-path", "first-user-agent-path"],
  );
  const fields = new Map(sheet.response_fields.map((field) => [field.id, field]));
  for (const id of [
    "entry_choice",
    "manual_copy_count",
    "decision",
    "basis",
    "next_step",
    "assistance",
    "confidence",
  ]) {
    assert.ok(fields.has(id), `缺少字段 ${id}`);
  }
  assert.deepEqual(
    fields.get("entry_choice").options.map((option) => option.id).sort(),
    ["explore_web", "import_eval", "start_test", "view_results"],
  );
  const basis = fields.get("basis").options.map((option) => option.id);
  for (const id of [
    "partial_scope",
    "still_requires_full_regression",
    "jia_new_failure",
    "ding_evidence_gap",
  ]) {
    assert.ok(basis.includes(id), `缺少依据选项 ${id}`);
  }
  for (const [taskId, expectedDecision, requiredBasis] of [
    ["first-user-system-path", "block", ["partial_scope", "still_requires_full_regression"]],
    ["first-user-agent-path", "block", ["jia_new_failure", "ding_evidence_gap"]],
  ]) {
    const review = reviewDecisions({
      verification,
      policy: {
        ...policyFor({ expectedDecision, requiredBasis }),
        policy_id: taskId,
        task: { id: taskId, version: 1, goal: "首次使用者任务单" },
      },
      answers: [],
    });
    assert.equal(review.review_status, "unverified");
    assert.equal(review.human_samples, 0);
    for (const group of review.groups) {
      for (const metric of Object.values(group.metrics)) {
        assert.equal(metric.numerator, 0);
        assert.equal(metric.denominator, 0);
        assert.equal(metric.rate, null);
      }
    }
    assert.ok(review.notes.some((note) => note.includes("未验证")));
  }
});
