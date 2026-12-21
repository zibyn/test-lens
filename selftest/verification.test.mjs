import assert from "node:assert/strict";
import { access, cp, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { verifySelftest } from "./verification.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const runRoot = path.resolve(here, "../runner/.runs/regressions");

async function findActualSelftestRuns() {
  let names;
  try {
    names = await readdir(runRoot);
  } catch {
    throw new Error(`未找到现有自测运行目录: ${runRoot}`);
  }
  const candidates = [];
  for (const name of names.sort().reverse()) {
    const dir = path.join(runRoot, name);
    try {
      const request = JSON.parse(await readFile(path.join(dir, "request.json"), "utf8"));
      const result = JSON.parse(await readFile(path.join(dir, "result.json"), "utf8"));
      if (request.script !== "selftest/regression.mjs" || result.status !== "completed") continue;
      if (!result.platform_readback) continue;
      await access(path.join(dir, "run-list.png"));
      candidates.push({
        name,
        dir,
        selection: result.selection.kind,
        buildId: result.platform_readback.run.build.id,
        runId: result.run_id,
      });
    } catch {
      // Not a complete self-test run directory.
    }
  }
  const full = candidates.find((item) => item.selection === "all");
  if (!full) throw new Error("未找到全量自测运行目录");
  const partial = candidates.find(
    (item) => item.selection === "selected" && item.buildId === full.buildId,
  ) ?? candidates.find((item) => item.selection === "selected");
  if (!partial) throw new Error("未找到局部自测运行目录");
  return { full, partial };
}

async function copyActualPairToTemp() {
  const { full, partial } = await findActualSelftestRuns();
  const root = await mkdtemp(path.join(os.tmpdir(), "test-lens-verification-"));
  const fullDir = path.join(root, full.name);
  const partialDir = path.join(root, partial.name);
  await cp(full.dir, fullDir, { recursive: true });
  await cp(partial.dir, partialDir, { recursive: true });
  return {
    fullDir,
    partialDir,
    full,
    partial,
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function passingPageChecks(runDirs) {
  const checks = [];
  for (const dir of runDirs) {
    const result = JSON.parse(await readFile(path.join(dir, "result.json"), "utf8"));
    const files = [];
    for (const name of ["run-list.png", "run-detail.png", "run-evidence.png"]) {
      try {
        await access(path.join(dir, name));
        files.push(name);
      } catch {
        // Screenshot not captured.
      }
    }
    checks.push({
      run_id: result.run_id,
      local_run_id: result.local_run_id,
      scope: result.selection.kind,
      status: "PASS",
      failure: null,
      viewport: { width: 1280, height: 720 },
      files,
    });
  }
  return checks;
}

test("移除局部试验截图时报告缺证且另一运行同名截图不能补位", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const vanished = path.join(pair.partialDir, "rep-1/attachments/001-system.png");
    await access(path.join(pair.fullDir, "rep-1/attachments/001-system.png"));
    await unlink(vanished);
    const verification = await verifySelftest({
      runDirs,
      pageChecks: await passingPageChecks(runDirs),
    });
    assert.equal(verification.status, "FAIL");
    assert.equal(verification.sealed.status, "PASS");
    assert.equal(verification.evidence.status, "FAIL");
    assert.ok(verification.evidence.missing.length > 0);
    const partial = verification.runs.find((run) => run.scope === "selected");
    const trial = partial.trials.find(
      (item) => item.case_id === "catalog" && item.row_id === "test_lens",
    );
    assert.equal(trial.evidence_status, "missing");
    assert.ok(trial.missing_evidence.length > 0);
    assert.equal(
      trial.evidence.find((entry) => entry.attachment_ref === "system").status,
      "missing",
    );
    const full = verification.runs.find((run) => run.scope === "all");
    assert.ok(
      full.trials
        .filter((item) => item.case_id === "catalog")
        .every((item) => item.evidence_status === "verified"),
    );
  } finally {
    await pair.cleanup();
  }
});

test("附件摘要不符时报告缺证", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const target = path.join(pair.partialDir, "rep-1/attachments/001-system.png");
    const bytes = await readFile(target);
    bytes[bytes.length - 1] ^= 0xff;
    await writeFile(target, bytes);
    const verification = await verifySelftest({
      runDirs,
      pageChecks: await passingPageChecks(runDirs),
    });
    assert.equal(verification.status, "FAIL");
    assert.equal(verification.evidence.status, "FAIL");
    const partial = verification.runs.find((run) => run.scope === "selected");
    const trial = partial.trials.find(
      (item) => item.case_id === "catalog" && item.row_id === "test_lens",
    );
    assert.equal(trial.evidence_status, "missing");
    const entry = trial.evidence.find((item) => item.attachment_ref === "system");
    assert.equal(entry.status, "missing");
    assert.ok(entry.missing_reason);
    assert.ok(trial.missing_evidence.length > 0);
  } finally {
    await pair.cleanup();
  }
});

test("未授权路径和跨运行引用报告缺证", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const indexPath = path.join(pair.partialDir, "rep-1/attachments/index.json");
    const index = JSON.parse(await readFile(indexPath, "utf8"));
    const borrowed = `../../${pair.full.name}/rep-1/attachments/001-system.png`;
    await access(path.resolve(pair.partialDir, "rep-1", borrowed));
    index.items[0].file = borrowed;
    await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`);
    const verification = await verifySelftest({
      runDirs,
      pageChecks: await passingPageChecks(runDirs),
    });
    assert.equal(verification.status, "FAIL");
    assert.equal(verification.evidence.status, "FAIL");
    const partial = verification.runs.find((run) => run.scope === "selected");
    const trial = partial.trials.find(
      (item) => item.case_id === "catalog" && item.row_id === "test_lens",
    );
    assert.equal(trial.evidence_status, "missing");
    const entry = trial.evidence.find((item) => item.attachment_ref === "system");
    assert.equal(entry.status, "missing");
    assert.equal(entry.file, null);
    assert.ok(partial.missing_evidence.some((note) => note.includes("未授权")));
  } finally {
    await pair.cleanup();
  }
});

test("页面核对失败时保留已采集结果和失败点", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const pageChecks = await passingPageChecks(runDirs);
    const partialCheck = pageChecks.find((item) => item.scope === "selected");
    partialCheck.status = "FAIL";
    partialCheck.failure = {
      step: "detail-warning",
      message: "缺少仍需全量回归提示",
    };
    const verification = await verifySelftest({ runDirs, pageChecks });
    assert.equal(verification.status, "FAIL");
    assert.equal(verification.sealed.status, "PASS");
    assert.equal(verification.sealed.pass_rate, 1);
    assert.equal(verification.evidence.status, "PASS");
    assert.equal(verification.coverage.trials, 6);
    assert.equal(verification.runs.length, 2);
    assert.ok(
      verification.runs.every(
        (run) =>
          run.trials.length > 0 &&
          run.trials.every((trial) => trial.evidence_status === "verified"),
      ),
    );
    const failed = verification.page_checks.find((item) => item.scope === "selected");
    assert.equal(failed.status, "FAIL");
    assert.deepEqual(failed.failure, {
      step: "detail-warning",
      message: "缺少仍需全量回归提示",
    });
  } finally {
    await pair.cleanup();
  }
});

test("未采集的真人、模型和产品效果不显示通过", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const verification = await verifySelftest({
      runDirs,
      pageChecks: await passingPageChecks(runDirs),
    });
    for (const key of ["human_understanding", "model_exploration", "product_effect"]) {
      const dimension = verification.dimensions[key];
      assert.equal(dimension.status, "not_collected");
      assert.equal(dimension.passed, null);
      assert.notEqual(dimension.status, "PASS");
    }
  } finally {
    await pair.cleanup();
  }
});

test("试验回读证据与本地试验不一致时报告缺证", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const fullResult = JSON.parse(
      await readFile(path.join(pair.fullDir, "result.json"), "utf8"),
    );
    const partialPath = path.join(pair.partialDir, "result.json");
    const partialResult = JSON.parse(await readFile(partialPath, "utf8"));
    partialResult.platform_readback.trials[0].evidence =
      fullResult.platform_readback.trials[0].evidence;
    await writeFile(partialPath, `${JSON.stringify(partialResult, null, 2)}\n`);
    const verification = await verifySelftest({
      runDirs,
      pageChecks: await passingPageChecks(runDirs),
    });
    assert.equal(verification.status, "FAIL");
    assert.equal(verification.evidence.status, "FAIL");
    const partial = verification.runs.find((run) => run.scope === "selected");
    const trial = partial.trials.find(
      (item) => item.case_id === "catalog" && item.row_id === "test_lens",
    );
    assert.equal(trial.evidence_status, "missing");
    assert.ok(partial.missing_evidence.length > 0);
  } finally {
    await pair.cleanup();
  }
});

test("正常清单列出两次运行、五个不同输入行、六次试验并单列页面核对", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const verification = await verifySelftest({
      runDirs,
      pageChecks: await passingPageChecks(runDirs),
    });
    const written = JSON.parse(
      await readFile(path.join(pair.fullDir, "verification.json"), "utf8"),
    );
    assert.deepEqual(written, verification);
    assert.equal(verification.status, "PASS");
    assert.equal(verification.runs.length, 2);
    assert.deepEqual(
      verification.runs.map((run) => run.run_id).sort(),
      [pair.full.runId, pair.partial.runId].sort(),
    );
    assert.equal(verification.coverage.runs, 2);
    assert.equal(verification.coverage.distinct_input_rows, 5);
    assert.equal(verification.coverage.trials, 6);
    assert.equal(verification.coverage.complete, true);
    assert.equal(verification.sealed.trials, 6);
    assert.equal(verification.sealed.passed, 6);
    assert.equal(verification.sealed.pass_rate, 1);
    assert.equal(verification.page_checks.length, 2);
    assert.ok(verification.page_checks.every((item) => item.status === "PASS"));
    for (const [index, run] of verification.runs.entries()) {
      const runDir = runDirs[index];
      assert.match(run.run_id, /^run_/);
      assert.equal(run.system.id, "test-lens");
      assert.equal(run.build.version, "worktree");
      assert.equal(run.task.suite_id, "test-lens-selftest");
      assert.equal(run.task.suite_version, 1);
      assert.equal(run.scope, run.selection.kind);
      assert.match(run.browser_version, /^chromium /);
      assert.deepEqual(run.viewport, { width: 1280, height: 720 });
      for (const trial of run.trials) {
        assert.ok(trial.evidence.length > 0);
        for (const entry of trial.evidence) {
          assert.equal(entry.status, "verified");
          assert.equal(path.isAbsolute(entry.file), false);
          assert.equal(entry.file.includes(".."), false);
          await access(path.join(runDir, entry.file));
        }
      }
    }
  } finally {
    await pair.cleanup();
  }
});
