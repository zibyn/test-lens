#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import path from "node:path";

import { runExploration } from "../lib/explore.js";

function parseArgs(argv) {
  const args = { origins: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`缺少参数: ${flag}`);
      return argv[i];
    };
    if (flag === "--request") args.request = next();
    else if (flag === "--url") args.url = next();
    else if (flag === "--goal") args.goal = next();
    else if (flag === "--authorized-origin") args.origins.push(next());
    else if (flag === "--api-url") args.apiUrl = next();
    else if (flag === "--budget-steps") args.maxSteps = Number(next());
    else if (flag === "--budget-model-calls") args.maxModelCalls = Number(next());
    else if (flag === "--budget-duration-ms") args.maxDurationMs = Number(next());
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`未知参数: ${flag}`);
  }
  return args;
}

const USAGE = `用法:
  node runner/bin/explore.js --request examples/explore-refund.json [--api-url http://localhost:8010] [--json]
  node runner/bin/explore.js --url http://127.0.0.1:4310/orders --goal "目标" --authorized-origin http://127.0.0.1:4310`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  let request;
  if (args.request) {
    const requestPath = path.resolve(process.cwd(), args.request);
    request = JSON.parse(await readFile(requestPath, "utf8"));
  } else {
    if (!args.url || !args.goal || args.origins.length === 0) {
      throw new Error("需要 --request，或同时提供 --url、--goal 与 --authorized-origin");
    }
    request = {
      kind: "exploration",
      url: args.url,
      goal: args.goal,
      authorized_origins: args.origins,
      budget: {
        max_steps: args.maxSteps,
        max_model_calls: args.maxModelCalls,
        max_duration_ms: args.maxDurationMs,
      },
    };
  }
  if (args.apiUrl) request = { ...request, api_url: args.apiUrl };
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let result;
  try {
    result = await runExploration(request, { signal: controller.signal });
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`探索记录: ${result.exploration_id || "未保存"}`);
    console.log(`停止原因: ${result.stop_reason}${result.stop_detail ? ` (${result.stop_detail})` : ""}`);
    console.log(`模型版本: ${result.model_version || "不可用"}`);
    console.log(`执行器版本: ${result.executor?.display || "未启动"}`);
    if (result.goal_basis) console.log(`目标到达依据: ${result.goal_basis}`);
    console.log(`步骤数: ${result.steps.length}，附件索引: ${path.join(result.local_dir, result.attachments_index)}`);
    if (result.missing_evidence.length > 0) {
      console.log(`缺失/原因: ${result.missing_evidence.join("；")}`);
    }
    if (result.platform_error) console.log(`平台交付失败: ${result.platform_error}`);
    console.log(`本地结果: ${path.join(result.local_dir, "result.json")}`);
  }
  if (result.status === "model_unavailable") return 2;
  if (result.status === "error" || result.status === "platform_error") return 1;
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`探索失败: ${error.message}`);
    process.exit(1);
  });
