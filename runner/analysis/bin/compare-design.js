#!/usr/bin/env node
// Read-only design comparison command: consumes two verification files and
// optional review outputs, writing results to an independent directory.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { buildDesignComparison, writeDesignComparison } from "../lib/design-comparison.js";

function parseArgs(argv) {
  const args = {
    baselineVerification: null,
    candidateVerification: null,
    baselineUi: null,
    candidateUi: null,
    baselineDecision: null,
    candidateDecision: null,
    outputDir: null,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`缺少参数: ${flag}`);
      return argv[i];
    };
    if (flag === "--baseline-verification") args.baselineVerification = next();
    else if (flag === "--candidate-verification") args.candidateVerification = next();
    else if (flag === "--baseline-ui") args.baselineUi = next();
    else if (flag === "--candidate-ui") args.candidateUi = next();
    else if (flag === "--baseline-decision") args.baselineDecision = next();
    else if (flag === "--candidate-decision") args.candidateDecision = next();
    else if (flag === "--output-dir") args.outputDir = next();
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`未知参数: ${flag}`);
  }
  return args;
}

const USAGE = `用法:
  node runner/analysis/bin/compare-design.js \\
    --baseline-verification <verification.json> \\
    --candidate-verification <verification.json> \\
    --output-dir <独立输出目录> [--json]`;

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

async function readJson(file, role) {
  const resolved = path.resolve(process.cwd(), file);
  let buffer;
  try {
    buffer = await readFile(resolved);
  } catch {
    throw new Error(`无法读取${role}: ${resolved}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch {
    throw new Error(`${role}不是合法 JSON: ${resolved}`);
  }
  return { resolved, parsed, sha256: sha256(buffer) };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  const hasVerification = Boolean(args.baselineVerification || args.candidateVerification);
  const hasUi = Boolean(args.baselineUi || args.candidateUi);
  const hasDecision = Boolean(args.baselineDecision || args.candidateDecision);
  if (hasVerification && (!args.baselineVerification || !args.candidateVerification)) {
    throw new Error("必须同时指定 --baseline-verification 与 --candidate-verification");
  }
  if (hasUi && (!args.baselineUi || !args.candidateUi)) {
    throw new Error("必须同时指定 --baseline-ui 与 --candidate-ui");
  }
  if (hasDecision && (!args.baselineDecision || !args.candidateDecision)) {
    throw new Error("必须同时指定 --baseline-decision 与 --candidate-decision");
  }
  if (!hasVerification && !hasUi && !hasDecision) {
    throw new Error("至少提供一组基线/候选输入（verification、ui-review 或 decision-review）");
  }
  if (!args.outputDir) throw new Error("必须指定独立输出目录 --output-dir");
  const baseline = hasVerification
    ? await readJson(args.baselineVerification, "基线核对清单")
    : null;
  const candidate = hasVerification
    ? await readJson(args.candidateVerification, "候选核对清单")
    : null;
  const baselineUi = hasUi ? await readJson(args.baselineUi, "基线界面核对") : null;
  const candidateUi = hasUi ? await readJson(args.candidateUi, "候选界面核对") : null;
  const baselineDecision = hasDecision
    ? await readJson(args.baselineDecision, "基线决策复核")
    : null;
  const candidateDecision = hasDecision
    ? await readJson(args.candidateDecision, "候选决策复核")
    : null;
  const outputDir = path.resolve(process.cwd(), args.outputDir);
  const inputFiles = [
    baseline && { role: "baseline_verification", ...baseline },
    candidate && { role: "candidate_verification", ...candidate },
    baselineUi && { role: "baseline_ui", ...baselineUi },
    candidateUi && { role: "candidate_ui", ...candidateUi },
    baselineDecision && { role: "baseline_decision", ...baselineDecision },
    candidateDecision && { role: "candidate_decision", ...candidateDecision },
  ].filter(Boolean);
  for (const input of inputFiles) {
    if (path.dirname(input.resolved) === outputDir) {
      throw new Error("输出目录必须独立，不能与输入文件同目录");
    }
  }
  const report = await buildDesignComparison({
    baselineVerification: baseline?.parsed ?? null,
    candidateVerification: candidate?.parsed ?? null,
    baselineVerificationFile: baseline?.resolved ?? null,
    candidateVerificationFile: candidate?.resolved ?? null,
    baselineUi: baselineUi?.parsed ?? null,
    candidateUi: candidateUi?.parsed ?? null,
    baselineUiFile: baselineUi?.resolved ?? null,
    candidateUiFile: candidateUi?.resolved ?? null,
    baselineDecision: baselineDecision?.parsed ?? null,
    candidateDecision: candidateDecision?.parsed ?? null,
    baselineDecisionFile: baselineDecision?.resolved ?? null,
    candidateDecisionFile: candidateDecision?.resolved ?? null,
  });
  await writeDesignComparison({
    outputDir,
    report,
    inputFiles: inputFiles.map((input) => ({
      role: input.role,
      file: input.resolved,
      sha256: input.sha256,
    })),
  });
  if (args.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.summary_zh);
    console.log(`\n对比目录：${outputDir}`);
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`设计对比失败: ${error.message}`);
    process.exit(1);
  });
