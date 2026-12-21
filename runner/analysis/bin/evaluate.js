#!/usr/bin/env node
// Authorized desensitized-sample evaluation for the independent analysis command.
// Calls the configured model, writes blind-review materials, and verifies that
// gate decisions before and after analysis remain identical. Never prints or
// stores credential values.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkModelAvailability } from "../../lib/model.js";
import { ANALYSIS_RULE_VERSION, analyzeInput } from "../lib/analysis.js";

const ANALYSIS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAMPLES_DIR = path.join(ANALYSIS_DIR, "samples");

function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function comparisonFromInput(input) {
  const comparison =
    input && typeof input.comparison === "object" && input.comparison !== null
      ? input.comparison
      : input;
  const runId = String(input.run_id || comparison?.run_id || "");
  const basisRunId = input.basis_run_id || comparison?.basis_run_id || null;
  const decisionValue = (value) => {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && typeof value.decision === "string") {
      return value.decision;
    }
    return null;
  };
  const policyValue = (value) =>
    value && typeof value === "object" && typeof value.policy_version === "string"
      ? value.policy_version
      : null;
  return {
    run_id: runId,
    basis_run_id: basisRunId ? String(basisRunId) : null,
    sealed_decision: decisionValue(input.sealed_decision ?? comparison?.sealed_decision),
    comparison_decision: decisionValue(
      input.comparison_decision ?? input.gate_decision ?? comparison?.comparison_decision,
    ),
    sealed_policy_version:
      policyValue(input.sealed_decision ?? comparison?.sealed_decision) ??
      input.sealed_policy_version ??
      null,
    comparison_policy_version:
      policyValue(input.comparison_decision ?? input.gate_decision) ??
      input.comparison_policy_version ??
      null,
  };
}

function rawMaterial(input) {
  if (input && typeof input.summary_zh === "string" && input.summary_zh.trim()) {
    const lines = [input.summary_zh.trim()];
    if (typeof input.exit_code === "number") lines.push(`退出码：${input.exit_code}`);
    return lines.join("\n");
  }
  if (input && input.kind === "exploration") {
    const lines = [
      `网址：${input.url ?? "未提供"}`,
      `目标：${input.goal ?? "未提供"}`,
      `停止原因：${input.stop_reason ?? "未提供"}${input.stop_detail ? `（${input.stop_detail}）` : ""}`,
      `目标达成依据：${input.goal_basis ?? "无"}`,
      `缺失证据：${Array.isArray(input.missing_evidence) && input.missing_evidence.length > 0 ? input.missing_evidence.join("；") : "无"}`,
    ];
    const evidence = Array.isArray(input.evidence)
      ? input.evidence
      : Array.isArray(input.steps)
        ? input.steps.filter((entry) => entry && typeof entry === "object" && entry.source)
        : [];
    lines.push("证据：");
    for (const entry of evidence) {
      lines.push(
        `- 来源 ${entry.source} 步骤 ${entry.step} 对象 ${entry.object}：${JSON.stringify(entry.facts ?? {})}${entry.attachment_ref ? `；附件 ${entry.attachment_ref}` : ""}${entry.missing_reason ? `；缺失 ${entry.missing_reason}` : ""}`,
      );
    }
    return lines.join("\n");
  }
  return JSON.stringify(input, null, 2);
}

function modelAvailabilitySummary(availability) {
  return {
    available: Boolean(availability.available),
    reason: availability.reason ?? null,
    command: availability.command ?? null,
  };
}

async function writeEvaluationFiles(runDir, payload) {
  await mkdir(runDir, { recursive: true });
  await writeFile(
    path.join(runDir, "evaluation.json"),
    `${JSON.stringify(payload, null, 2)}\n`,
    "utf8",
  );
}

async function main() {
  const env = process.env;
  const runTimestamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const runDir = path.join(ANALYSIS_DIR, ".runs", "evaluate", `${runTimestamp}-${process.pid}`);
  await mkdir(runDir, { recursive: true });

  const manifest = JSON.parse(await readFile(path.join(SAMPLES_DIR, "manifest.json"), "utf8"));
  const samples = Array.isArray(manifest.samples) ? manifest.samples : [];
  const eligible = [];
  const skipped = [];
  for (const sample of samples) {
    if (sample.authorized === true && sample.desensitized === true) eligible.push(sample);
    else skipped.push({ id: sample.id ?? "unknown", reason: "未授权或未声明脱敏" });
  }
  if (eligible.length === 0) {
    const payload = {
      schema_version: 1,
      analysis_rule_version: ANALYSIS_RULE_VERSION,
      created_ms: Date.now(),
      status: "unverified",
      effect_verified: false,
      effect_verification_status: "unverified_no_authorized_samples",
      effect_verification_note: "效果未验证：没有可用的授权脱敏样本。",
      authorized_model: false,
      skipped_samples: skipped,
    };
    await writeEvaluationFiles(runDir, payload);
    console.log(payload.effect_verification_note);
    console.log(`评测记录：${path.join(runDir, "evaluation.json")}`);
    return 2;
  }

  const availability = checkModelAvailability(env);
  if (!availability.available) {
    const payload = {
      schema_version: 1,
      analysis_rule_version: ANALYSIS_RULE_VERSION,
      created_ms: Date.now(),
      status: "unverified",
      effect_verified: false,
      effect_verification_status: "unverified_no_model",
      effect_verification_note: `效果未验证：${availability.reason}。未向任何模型发送样本，也未生成盲评结论。`,
      authorized_model: false,
      model_availability: modelAvailabilitySummary(availability),
      sample_count: eligible.length,
      skipped_samples: skipped,
      run_dir: runDir,
    };
    await writeEvaluationFiles(runDir, payload);
    console.log(payload.effect_verification_note);
    console.log(`评测记录：${path.join(runDir, "evaluation.json")}`);
    return 2;
  }

  const analysesDir = path.join(runDir, "analyses");
  await mkdir(analysesDir, { recursive: true });
  const blindCases = [];
  const answerKey = [];
  const evaluationCases = [];
  const usedCaseIds = new Set();
  let allModelsCompleted = true;
  let allGateConsistent = true;

  for (const sample of eligible) {
    const filePath = path.join(SAMPLES_DIR, sample.file);
    const rawText = await readFile(filePath, "utf8");
    const inputHashBefore = sha256(rawText);
    const input = JSON.parse(rawText);
    let opaqueId = `blind-${sha256(`${runDir}:${sample.id}`).slice(0, 10)}`;
    while (usedCaseIds.has(opaqueId)) opaqueId = `${opaqueId}-x`;
    usedCaseIds.add(opaqueId);

    const analysis = await analyzeInput(input, { env });
    const afterText = await readFile(filePath, "utf8");
    const inputHashAfter = sha256(afterText);
    await writeFile(
      path.join(analysesDir, `${sample.id}.analysis.json`),
      `${JSON.stringify(analysis, null, 2)}\n`,
      "utf8",
    );

    let gateConsistent = true;
    let gateBefore = null;
    let gateAfter = null;
    let gateNote = null;
    if (analysis.kind === "comparison") {
      gateBefore = comparisonFromInput(input);
      gateAfter = {
        run_id: analysis.decisions.run_id,
        basis_run_id: analysis.decisions.basis_run_id,
        sealed_decision: analysis.decisions.sealed_decision,
        comparison_decision: analysis.decisions.comparison_decision,
        sealed_policy_version: analysis.decisions.sealed_policy_version,
        comparison_policy_version: analysis.decisions.comparison_policy_version,
      };
      gateConsistent = stableStringify(gateBefore) === stableStringify(gateAfter);
    } else {
      gateNote = "探索记录不产生发布门禁";
    }
    const inputUnchanged = inputHashBefore === inputHashAfter;
    const consistent = gateConsistent && inputUnchanged;
    if (!consistent) allGateConsistent = false;
    if (analysis.model.status !== "completed") allModelsCompleted = false;

    const raw = rawMaterial(input);
    blindCases.push({ caseId: opaqueId, raw, analysisSummary: analysis.summary_zh });
    answerKey.push({
      case_id: opaqueId,
      sample_id: sample.id,
      scenario: sample.scenario ?? null,
      label: sample.label ?? null,
      source_file: sample.file,
      gate_before: gateBefore,
      gate_after: gateAfter,
    });
    evaluationCases.push({
      blind_case_id: opaqueId,
      sample_id: sample.id,
      scenario: sample.scenario ?? null,
      kind: analysis.kind,
      model_status: analysis.model.status,
      model_version: analysis.model.version,
      used_for_suggestions: analysis.model.used_for_suggestions,
      gate_applicable: analysis.kind === "comparison",
      gate_before: gateBefore,
      gate_after: gateAfter,
      gate_consistent: gateConsistent,
      input_unchanged: inputUnchanged,
      gate_note: gateNote,
      section_counts: Object.fromEntries(
        Object.entries(analysis.sections).map(([key, items]) => [key, items.length]),
      ),
      rejected_claim_count: analysis.rejected_claims.length,
      summary_file: `analyses/${sample.id}.analysis.json`,
    });

    const consistencyText =
      analysis.kind === "comparison"
        ? gateConsistent
          ? `${gateBefore.sealed_decision || "不可用"} → ${gateAfter.sealed_decision || "不可用"}（一致）`
          : "门禁不一致"
        : "探索记录无发布门禁";
    console.log(
      `[完成] ${opaqueId}（${sample.id}）：模型 ${analysis.model.status}；${consistencyText}`,
    );
  }

  const reviewSheet = {
    version: 1,
    instructions:
      "请独立盲评，不要查看 answer-key.json。逐例填写：有证据支持的建议数、误报数、遗漏数、正确定位耗时（毫秒）与复测结果。",
    cases: blindCases.map((item) => ({
      case_id: item.caseId,
      evidence_supported_suggestions: null,
      false_positives: null,
      misses: null,
      correct_localization_time_ms: null,
      retest_results: null,
      notes: "",
    })),
  };

  const blindLines = [
    "# 独立建议盲评材料",
    "",
    "以下样例均为授权脱敏样本，已隐藏场景标签；请仅依据材料评估，不要以一次成功案例宣称准确率。",
    "每组分别提供只看原始报告/门禁与附加智能体建议后的材料；指标填写见 review-sheet.json。",
    "",
  ];
  for (const item of blindCases) {
    blindLines.push(`## ${item.caseId}`, "");
    blindLines.push("### 原始报告与门禁（未附加建议）", "", "```text", item.raw, "```", "");
    blindLines.push(
      "### 附加建议后的材料",
      "",
      "```text",
      item.analysisSummary,
      "```",
      "",
    );
  }
  await writeFile(path.join(runDir, "blind-review.md"), `${blindLines.join("\n")}\n`, "utf8");
  await writeFile(
    path.join(runDir, "review-sheet.json"),
    `${JSON.stringify(reviewSheet, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(runDir, "answer-key.json"),
    `${JSON.stringify({ version: 1, cases: answerKey }, null, 2)}\n`,
    "utf8",
  );

  const status = allModelsCompleted && allGateConsistent ? "evaluated" : "unverified";
  const payload = {
    schema_version: 1,
    analysis_rule_version: ANALYSIS_RULE_VERSION,
    created_ms: Date.now(),
    status,
    effect_verified: false,
    effect_verification_status: allModelsCompleted
      ? "pending_independent_review"
      : "unverified_incomplete_model_runs",
    effect_verification_note: allModelsCompleted
      ? "已调用授权模型生成盲评材料；效果验证仍需独立人工盲评确认，不能以一次运行宣称准确率。"
      : "效果未验证：部分样例未获得有效模型分析，详情见 cases。",
    authorized_model: true,
    model_availability: modelAvailabilitySummary(availability),
    sample_count: eligible.length,
    skipped_samples: skipped,
    gate_consistency: {
      all_consistent: allGateConsistent,
      cases: evaluationCases.map((item) => ({
        blind_case_id: item.blind_case_id,
        sample_id: item.sample_id,
        kind: item.kind,
        gate_applicable: item.gate_applicable,
        gate_before: item.gate_before,
        gate_after: item.gate_after,
        gate_consistent: item.gate_consistent,
        input_unchanged: item.input_unchanged,
        gate_note: item.gate_note,
      })),
    },
    cases: evaluationCases,
    blind_review_file: "blind-review.md",
    review_sheet_file: "review-sheet.json",
    answer_key_file: "answer-key.json",
    run_dir: runDir,
  };
  await writeEvaluationFiles(runDir, payload);

  console.log(`门禁一致性：${allGateConsistent ? "全部一致" : "存在不一致"}`);
  console.log(
    `效果验证状态：${payload.effect_verification_status}${allModelsCompleted ? "" : "（效果未验证）"}`,
  );
  console.log(payload.effect_verification_note);
  console.log(`盲评材料：${path.join(runDir, "blind-review.md")}`);
  console.log(`评分表：${path.join(runDir, "review-sheet.json")}`);
  console.log(`评测记录：${path.join(runDir, "evaluation.json")}`);
  if (!allGateConsistent) return 1;
  return allModelsCompleted ? 0 : 2;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`评测失败: ${error.message}`);
    process.exit(1);
  });
