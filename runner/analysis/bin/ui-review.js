#!/usr/bin/env node
// Independent read-only UI review command: consumes verification.json and
// browser observations for one run and writes a separate ui-review.json.
import { readFile } from "node:fs/promises";
import path from "node:path";

import { renderUiReviewSummary, writeUiReview } from "../lib/ui-review.js";

function parseArgs(argv) {
  const args = { verification: null, observations: null, output: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`缺少参数: ${flag}`);
      return argv[i];
    };
    if (flag === "--verification" || flag === "-v") args.verification = next();
    else if (flag === "--observations" || flag === "-o") args.observations = next();
    else if (flag === "--output" || flag === "-w") args.output = next();
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`未知参数: ${flag}`);
  }
  return args;
}

const USAGE = `用法:
  node runner/analysis/bin/ui-review.js --verification <verification.json> --observations <ui-observations.json> [--output <ui-review.json>] [--json]`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (!args.verification) throw new Error("必须指定 --verification");
  if (!args.observations) throw new Error("必须指定 --observations");
  const verificationPath = path.resolve(process.cwd(), args.verification);
  const observationsPath = path.resolve(process.cwd(), args.observations);
  const outputPath = args.output
    ? path.resolve(process.cwd(), args.output)
    : path.join(path.dirname(observationsPath), "ui-review.json");
  if (outputPath === verificationPath || outputPath === observationsPath) {
    throw new Error("输出文件不能覆盖输入文件");
  }
  const verification = JSON.parse(await readFile(verificationPath, "utf8"));
  const observations = JSON.parse(await readFile(observationsPath, "utf8"));
  const review = await writeUiReview({ verification, observations, outputPath });
  if (args.json) console.log(JSON.stringify(review, null, 2));
  else {
    console.log(renderUiReviewSummary(review));
    console.log(`\n界面核对文件：${outputPath}`);
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`界面核对失败: ${error.message}`);
    process.exit(1);
  });
