#!/usr/bin/env node
// Import anonymous decision answers and write a local decision-review.json.
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { parseAnswerFile, reviewDecisions } from "./decisions.mjs";

const STATUS_LABELS = {
  reviewed: "已核对",
  unverified: "未验证",
  missing_evidence: "缺证",
};

function parseArgs(argv) {
  const args = {
    verification: null,
    policy: null,
    answers: null,
    output: "decision-review.json",
    help: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => {
      index += 1;
      if (index >= argv.length) throw new Error(`缺少参数: ${flag}`);
      return argv[index];
    };
    if (flag === "--verification") args.verification = next();
    else if (flag === "--policy") args.policy = next();
    else if (flag === "--answers") args.answers = next();
    else if (flag === "--output") args.output = next();
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`未知参数: ${flag}`);
  }
  return args;
}

const USAGE = `用法:
  node selftest/research/review.mjs --verification <verification.json> --policy <冻结策略.json> [--answers <匿名作答.jsonl>] [--output decision-review.json]`;

async function readJson(file, label) {
  let source;
  try {
    source = await readFile(file, "utf8");
  } catch {
    throw new Error(`无法读取${label}: ${file}`);
  }
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(`${label}不是合法 JSON: ${file}`);
  }
}

const SEALED_RUN_BASENAMES = new Set([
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
]);

function validateOutputPath(outputPath, inputPaths) {
  const resolved = path.resolve(outputPath);
  for (const input of inputPaths) {
    if (input && resolved === path.resolve(input)) {
      throw new Error(`输出路径不能覆盖输入文件: ${resolved}`);
    }
  }
  const basename = path.basename(resolved);
  if (
    SEALED_RUN_BASENAMES.has(basename) ||
    basename.toLowerCase().endsWith(".png")
  ) {
    throw new Error(`输出路径不能写入封存运行文件名或图片: ${resolved}`);
  }
  const parent = path.dirname(resolved);
  const isRunDir =
    existsSync(path.join(parent, "verification.json")) ||
    existsSync(path.join(parent, "result.json"));
  if (isRunDir && basename !== "decision-review.json") {
    throw new Error(`运行目录内只允许输出 decision-review.json: ${parent}`);
  }
  return resolved;
}

function metricText(metric) {
  if (!metric || metric.denominator === 0) {
    return `${metric?.numerator ?? 0}/0（无有效分母）`;
  }
  const percent = (metric.rate * 100).toFixed(1);
  return `${metric.numerator}/${metric.denominator}（${percent}%）`;
}

function printSummary(review, outputPath) {
  const status = STATUS_LABELS[review.review_status] ?? review.review_status;
  console.log(
    `决策复核 ${review.policy_id ?? "未记录策略"} · 任务 ${review.task.id ?? "未知"}@${review.task.version ?? "未知"} · 运行 ${review.target.run_id ?? "未知"}`,
  );
  console.log(`复核状态：${status}`);
  console.log(
    `真人有效样本：${review.human_samples}（原始记录 ${review.raw_human_records}，原始参与者 ${review.raw_participants}；忽略合成输入 ${review.ignored_synthetic_records}）`,
  );
  for (const group of review.groups) {
    const exclusions = group.exclusions.length
      ? group.exclusions.map((item) => `${item.label} ${item.count}`).join("、")
      : "无";
    console.log(
      `  分组 ${group.label}：有效 ${group.valid_tasks}；错误放行 ${metricText(group.metrics.false_release)}；误阻断 ${metricText(group.metrics.false_block)}；排除 ${exclusions}`,
    );
  }
  if (review.missing_evidence.length) {
    console.log(`缺证：${review.missing_evidence.join("；")}`);
  }
  if (review.notes.length) {
    console.log(`说明：${review.notes.join("；")}`);
  }
  console.log(`输出：${path.resolve(outputPath)}`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return;
  }
  if (!args.verification || !args.policy) {
    throw new Error(`必须同时指定 --verification 与 --policy\n${USAGE}`);
  }
  const verification = await readJson(args.verification, "核对清单");
  const policy = await readJson(args.policy, "冻结策略");
  let answers = [];
  if (args.answers) {
    let text;
    try {
      text = await readFile(args.answers, "utf8");
    } catch {
      throw new Error(`无法读取匿名作答: ${args.answers}`);
    }
    answers = parseAnswerFile(text);
  }
  const outputPath = validateOutputPath(args.output, [
    args.verification,
    args.policy,
    args.answers,
  ]);
  const review = reviewDecisions({ verification, policy, answers });
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(review, null, 2)}\n`, "utf8");
  printSummary(review, outputPath);
}

try {
  await main();
} catch (error) {
  console.error(error.message || String(error));
  process.exitCode = 1;
}
