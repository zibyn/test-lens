#!/usr/bin/env node
// Local CI comparison command: calls the formal baseline comparison API and
// prints a Chinese summary plus machine-readable conclusion and exit status.
import { PlatformClient, PlatformError } from "../lib/platform.js";
import { decideOutcome, renderDecisionSummary } from "../lib/decision.js";

function parseArgs(argv) {
  const args = {
    runId: null,
    basisRunId: null,
    apiUrl: process.env.TEST_LENS_API_URL || "http://localhost:8010",
    policyVersion: "v1",
    json: false,
    output: null,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) throw new Error(`缺少参数: ${flag}`);
      return argv[i];
    };
    if (flag === "--run" || flag === "--candidate") args.runId = next();
    else if (flag === "--baseline" || flag === "--basis") args.basisRunId = next();
    else if (flag === "--api-url") args.apiUrl = next();
    else if (flag === "--policy-version") args.policyVersion = next();
    else if (flag === "--output") args.output = next();
    else if (flag === "--json") args.json = true;
    else if (flag === "--help" || flag === "-h") args.help = true;
    else throw new Error(`未知参数: ${flag}`);
  }
  return args;
}

const USAGE = `用法:
  node runner/bin/compare.js --run <候选运行ID> --baseline <对照运行ID> [--api-url http://localhost:8010] [--json] [--output 结论.json]`;

function errorResult({
  runId,
  basisRunId,
  code,
  message,
  status = null,
  partialScope = false,
  baselineIncomplete = false,
  candidateUnknown = false,
}) {
  const error = { code: code || "CONDITION_UNAVAILABLE", message, status };
  const outcome = { exit_code: 2, outcome: "insufficient", conclusion: "CONDITION" };
  const summary = renderDecisionSummary({
    runId,
    basisRunId,
    outcome,
    sealedDecision: null,
    comparisonDecision: null,
    comparison: null,
    error,
    partialScope,
    baselineIncomplete,
    candidateUnknown,
  });
  return {
    exit_code: 2,
    outcome: "insufficient",
    conclusion: "CONDITION",
    run_id: runId,
    basis_run_id: basisRunId,
    sealed_decision: null,
    comparison_decision: null,
    comparison_recomputed: null,
    comparison_evaluated_ms: null,
    error,
    reasons: [message],
    comparison: null,
    summary_zh: summary,
  };
}

async function runComparison(args) {
  const { runId, basisRunId, apiUrl, policyVersion } = args;
  if (!runId || !basisRunId) {
    throw new Error("必须同时指定 --run 与 --baseline");
  }
  const client = new PlatformClient(apiUrl);
  let run;
  try {
    run = await client.getRun(runId);
  } catch (error) {
    if (error instanceof PlatformError && error.status === 404) {
      let exploration = false;
      try {
        const probe = await client.request("GET", `/api/v1/explorations/${runId}`, {
          expect: [200, 404],
        });
        exploration = probe.status === 200;
      } catch {
        exploration = false;
      }
      if (exploration || runId.startsWith("exp_")) {
        return errorResult({
          runId,
          basisRunId,
          code: "NOT_A_RELEASE_RUN",
          message: `探索记录 ${runId} 不能作为发布依据；只有测试运行的单次报告可以对比`,
          status: 404,
        });
      }
      return errorResult({
        runId,
        basisRunId,
        code: error.code,
        message: `候选运行不存在: ${runId}`,
        status: 404,
      });
    }
    return errorResult({
      runId,
      basisRunId,
      code: error.code || "NETWORK_ERROR",
      message: error.message,
      status: error.status || null,
    });
  }
  if (run.state !== "FINISHED" && run.state !== "CANCELLED") {
    return errorResult({
      runId,
      basisRunId,
      code: "RUN_NOT_FINISHED",
      message: `候选运行尚未结束（状态 ${run.state}），不能作为发布依据`,
    });
  }
  let basis;
  try {
    basis = await client.getRun(basisRunId);
  } catch (error) {
    return errorResult({
      runId,
      basisRunId,
      code: error.code || "NETWORK_ERROR",
      message: `对照运行不可用: ${error.message}`,
      status: error.status || null,
    });
  }
  if (basis.state !== "FINISHED") {
    return errorResult({
      runId,
      basisRunId,
      code: "BASELINE_UNAVAILABLE",
      message: `对照运行未完成（状态 ${basis.state}），不能作为对照运行`,
    });
  }
  let body;
  try {
    const response = await client.request("POST", `/api/v1/runs/${runId}/comparisons`, {
      body: { basis_run_id: basisRunId, policy_version: policyVersion },
      expect: [200],
    });
    body = response.data;
  } catch (error) {
    if (error instanceof PlatformError) {
      return errorResult({
        runId,
        basisRunId,
        code: error.code,
        message: error.message,
        status: error.status,
      });
    }
    return errorResult({
      runId,
      basisRunId,
      code: "EXECUTION_ERROR",
      message: error.message,
      status: null,
    });
  }

  const comparison = body.comparison;
  const sealed = body.sealed_decision || {};
  const comparisonDecisionDetail = body.comparison_decision || body.gate_decision || {};
  const comparisonDecision = comparisonDecisionDetail.decision || null;
  const sealedDecision = sealed.decision || null;
  const outcome = decideOutcome({
    sealedDecision,
    comparisonDecision,
    comparable: Boolean(comparison),
  });
  const changes = comparison?.changes || [];
  const partialKinds = [run.selection?.kind, basis.selection?.kind].filter(
    (kind) => kind && kind !== "all",
  );
  const partialScope = partialKinds.length > 0;
  const baselineIncomplete = (comparison?.rule_evidence || []).some(
    (entry) => entry.side === "baseline" && entry.status === "UNKNOWN",
  );
  const candidateUnknown = (comparison?.rule_evidence || []).some(
    (entry) => entry.side === "candidate" && entry.status === "UNKNOWN",
  );
  const summary = renderDecisionSummary({
    runId,
    basisRunId,
    outcome,
    sealedDecision,
    comparisonDecision,
    sealedPolicy: sealed.policy_version,
    comparisonPolicy: comparisonDecisionDetail.policy_version,
    comparison,
    partialScope,
    partialKinds,
    baselineIncomplete,
    candidateUnknown,
  });
  return {
    exit_code: outcome.exit_code,
    outcome: outcome.outcome,
    conclusion: outcome.conclusion,
    run_id: runId,
    basis_run_id: basisRunId,
    sealed_decision: sealedDecision,
    comparison_decision: comparisonDecision,
    sealed_policy_version: sealed.policy_version || null,
    comparison_policy_version: comparisonDecisionDetail.policy_version || null,
    comparison_recomputed: comparison?.recomputed ?? null,
    comparison_evaluated_ms: comparison?.evaluated_ms ?? null,
    error: null,
    reasons: [],
    comparison,
    summary_zh: summary,
    change_count: changes.length,
  };
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  if (args.help) {
    console.log(USAGE);
    return 0;
  }
  let result;
  try {
    result = await runComparison(args);
  } catch (error) {
    result = errorResult({
      runId: args.runId || "未指定",
      basisRunId: args.basisRunId || "未指定",
      code: "EXECUTION_ERROR",
      message: error.message,
    });
  }
  if (args.output) {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(args.output, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  }
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.summary_zh);
    console.log(`机器可读结论：${JSON.stringify({
      run_id: result.run_id,
      basis_run_id: result.basis_run_id,
      exit_code: result.exit_code,
      outcome: result.outcome,
      conclusion: result.conclusion,
      sealed_decision: result.sealed_decision,
      comparison_decision: result.comparison_decision,
      error: result.error,
    })}`);
  }
  return result.exit_code;
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    console.error(`对比命令异常: ${error.message}`);
    process.exit(2);
  });
