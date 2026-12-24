#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";

import { runRegression } from "../lib/regression.js";

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`缺少参数: ${flag}`);
      return argv[i];
    };
    if (flag === "--request") args.request = next();
    else if (flag === "--api-url") args.apiUrl = next();
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`未知参数: ${flag}`);
  }
  return args;
}

const USAGE = `用法:
  node runner/bin/regression.js --request <导出的请求文件.json> [--api-url http://localhost:8010] [--json]`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  if (!args.request) throw new Error("需要 --request 指定已审核的回归请求文件");
  const requestPath = path.resolve(process.cwd(), args.request);
  let request = JSON.parse(await readFile(requestPath, "utf8"));
  if (args.apiUrl) request = { ...request, api_url: args.apiUrl };
  const result = await runRegression(request);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const gate = result.platform_readback?.gate_decision?.decision || "未读取";
    console.log(`正式运行: ${result.run_id || "待确认（未取得运行编号）"}`);
    console.log(`执行状态: ${result.status} (${result.stop_reason})`);
    console.log(`执行器版本: ${result.executor?.display || "未启动"}`);
    console.log(`模型调用: ${result.model_calls}`);
    console.log(`门禁结论: ${gate}`);
    for (const rep of result.reps) {
      const trial = result.platform_readback?.trials.find((item) =>
        item.case_id === rep.case_id && item.row_id === rep.row_id && item.rep === rep.rep,
      );
      console.log(`试验 ${rep.case_id}/${rep.row_id}#${rep.rep}=${trial?.verdict || "无判定"}，步骤 ${rep.steps.length}`);
      if (rep.error) console.log(`脚本错误: ${rep.error.code} - ${rep.error.message}`);
    }
    const attempted = result.reps.some((rep) => rep.cleanup.attempted);
    console.log(`清理: ${attempted ? (result.cleanup.ok ? "成功" : "失败") : "无需清理"}`);
    if (!result.cleanup.ok) {
      for (const failure of result.cleanup.failures) {
        console.log(`清理失败（${failure.case_id}/${failure.row_id}#${failure.rep}）: ${failure.detail}`);
      }
    }
    if (result.platform_error) console.log(`平台错误: ${result.platform_error}`);
    console.log(`本地结果: ${path.join(result.local_dir, "result.json")}`);
  }
  if (result.status === "completed" && result.platform_readback?.gate_decision?.decision === "CLEAR") {
    return 0;
  }
  if (result.status === "completed" || result.status === "cleanup_failed") return 1;
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`回归执行失败: ${error.message}`);
    process.exit(1);
  });
