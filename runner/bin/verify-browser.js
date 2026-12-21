#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

import exploration from "../../selftest/explore.json" with { type: "json" };
import { openProject, selfTest, verifyScreenshots } from "../../selftest/run.mjs";
import { runExploration } from "../lib/explore.js";
import { checkModelAvailability } from "../lib/model.js";
import { validateRegressionRequest } from "../lib/regression.js";

async function verifyExploration(project) {
  const { origin, platform } = project;
  const request = { ...exploration, url: origin + "/", authorized_origins: [origin] };
  const unavailable = await runExploration(request, {
    ...project,
    env: { ...process.env, TEST_LENS_MODEL_COMMAND: "" },
  });
  assert.equal(unavailable.status, "model_unavailable");
  const stopped = await platform.getExploration(unavailable.exploration_id);
  assert.equal(stopped.stop_reason, "MODEL_UNAVAILABLE");
  assert.ok(stopped.missing_evidence.length > 0);
  assert.equal(stopped.steps.length, 0);
  assert.ok(!("verdict" in stopped) && !("gate_decision" in stopped));
  assert.throws(() => validateRegressionRequest(request));
  console.log("[通过] 无模型时保留未完成的探索记录，不生成回归判定");

  const availability = checkModelAvailability();
  if (!availability.available) {
    console.log(`[未验证] 真实模型探索，${availability.reason}`);
    return 2;
  }
  const result = await runExploration(request, project);
  if (["MODEL_UNAVAILABLE", "MODEL_ERROR"].includes(result.stop_reason)) {
    console.log(`[未验证] 真实模型探索，${result.stop_detail || result.stop_reason}`);
    return 2;
  }
  assert.equal(result.status, "completed", result.stop_detail);
  assert.equal(result.stop_reason, "GOAL_REACHED");
  assert.ok(result.model_version && result.executor?.display && result.goal_basis);
  const record = await platform.getExploration(result.exploration_id);
  assert.equal(record.stop_reason, result.stop_reason);
  assert.equal(record.steps.length, result.evidence.length);
  assert.ok(record.steps.some((step) => step.source === "ui" && step.facts.target === "展开健康检查"));
  assert.ok(record.steps.some((step) => step.source === "agent" && step.facts.goal_basis === result.goal_basis));
  await verifyScreenshots(result);
  console.log(`[通过] 工作台探索 ${result.exploration_id}，${result.goal_basis}`);
  return 0;
}

async function main() {
  const tests = spawnSync(process.execPath, ["--test", "test/*.test.js", "../frontend/tests/*.test.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."), stdio: "inherit",
  });
  if (tests.error) throw tests.error;
  assert.equal(tests.status, 0, "执行器或前端回归测试失败");
  await using resources = new AsyncDisposableStack();
  const project = await openProject(resources);
  await selfTest(project, "worktree");
  return await verifyExploration(project);
}

process.exitCode = await main();
