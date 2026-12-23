#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";

import { openProject, selfTest } from "../../selftest/run.mjs";

async function main() {
  const tests = spawnSync(process.execPath, ["--test", "test/*.test.js", "../frontend/tests/*.test.mjs"], {
    cwd: path.resolve(import.meta.dirname, ".."), stdio: "inherit",
  });
  if (tests.error) throw tests.error;
  assert.equal(tests.status, 0, "执行器或前端回归测试失败");
  await using resources = new AsyncDisposableStack();
  const project = await openProject(resources);
  await selfTest(project, "worktree");
  console.log("[说明] 真实模型探索验收由 make verify-online-exploration 使用部署侧授权模型执行；未授权时报告未验证。");
  return 0;
}

process.exitCode = await main();
