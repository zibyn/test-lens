#!/usr/bin/env node
// Independent read-only analysis command: consumes an exploration record or
// version comparison summary and writes a separate local analysis file.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { analyzeInput } from "../lib/analysis.js";

function parseArgs(argv) {
  const args = { input: null, output: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`缺少参数: ${flag}`);
      return argv[i];
    };
    if (flag === "--input" || flag === "-i") args.input = next();
    else if (flag === "--output" || flag === "-o") args.output = next();
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`未知参数: ${flag}`);
  }
  return args;
}

const USAGE = `用法:
  node runner/analysis/bin/analyze.js --input <探索记录或版本对比.json> [--output <分析.json>] [--json]`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (!args.input) throw new Error("必须指定 --input");
  const inputPath = path.resolve(process.cwd(), args.input);
  const outputPath = args.output
    ? path.resolve(process.cwd(), args.output)
    : inputPath.replace(/\.json$/i, "") + ".analysis.json";
  if (outputPath === inputPath) throw new Error("输出文件不能覆盖输入文件");
  const input = JSON.parse(await readFile(inputPath, "utf8"));
  const result = await analyzeInput(input, { env: process.env });
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.summary_zh);
    console.log(`\n分析文件：${outputPath}`);
  }
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`分析失败: ${error.message}`);
    process.exit(1);
  });
