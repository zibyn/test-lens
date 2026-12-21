import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";

import suite from "./suite.json" with { type: "json" };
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

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function makePng(width, height) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const typeBytes = Buffer.from(type, "ascii");
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])) >>> 0);
    return Buffer.concat([length, typeBytes, data, checksum]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc((width + 1) * height);
  return Buffer.concat([
    signature,
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function writeSyntheticRun(root, { name, runId, buildId, selection, rows }) {
  const dir = path.join(root, name);
  await mkdir(dir, { recursive: true });
  const screenshot = makePng(1280, 720);
  const attachment = makePng(16, 16);
  for (const shot of ["run-list.png", "run-detail.png", "run-evidence.png"]) {
    await writeFile(path.join(dir, shot), screenshot);
  }
  const executor = {
    name: "playwright",
    version: "playwright synthetic",
    browser_version: "chromium 140.0.0.0",
    display: "synthetic",
  };
  const reps = [];
  const attachments = [];
  const trials = [];
  const observedBase = runId.endsWith("full") ? 1000 : 2000;
  for (const [index, row] of rows.entries()) {
    const repDir = path.join(dir, `rep-${index + 1}`);
    await mkdir(path.join(repDir, "attachments"), { recursive: true });
    await writeFile(path.join(repDir, "attachments/001-system.png"), attachment);
    const item = {
      ref: "system",
      kind: "screenshot",
      media_type: "image/png",
      bytes: attachment.length,
      sha256: sha256(attachment),
      file: "attachments/001-system.png",
      redacted: true,
      created_ms: 1,
    };
    const evidence = [
      {
        source: "system",
        step: 1,
        object: "test-lens",
        observed_at_ms: observedBase + index,
        facts: { name: "Test Lens" },
        attachment_ref: "system",
        missing_reason: null,
      },
    ];
    const rep = {
      case_id: row.case_id,
      row_id: row.row_id,
      rep: 1,
      status: "completed",
      stop_reason: "SCRIPT_COMPLETED",
      executor,
      model_calls: 0,
      error: null,
      missing_evidence: [],
      steps: [],
      evidence,
      attachments: [item],
      attachments_index: "attachments/index.json",
      trace_file: null,
      trace_redacted: null,
      local_dir: repDir,
    };
    await writeFile(path.join(repDir, "result.json"), `${JSON.stringify(rep, null, 2)}\n`);
    await writeFile(
      path.join(repDir, "attachments/index.json"),
      `${JSON.stringify({ items: [item] }, null, 2)}\n`,
    );
    reps.push(rep);
    attachments.push({
      ...item,
      case_id: row.case_id,
      row_id: row.row_id,
      rep: 1,
      index_file: `rep-${index + 1}/attachments/index.json`,
    });
    trials.push({
      id: `tr_${runId}_${index + 1}`,
      case_id: row.case_id,
      row_id: row.row_id,
      rep: 1,
      state: "DONE",
      verdict: "PASS",
      reason: null,
      evidence,
    });
  }
  const indexes = reps.map((_, index) => `rep-${index + 1}/attachments/index.json`);
  const result = {
    kind: "regression",
    run_id: runId,
    local_run_id: name,
    status: "completed",
    stop_reason: "SCRIPT_COMPLETED",
    approved_task: {
      systemId: "test-lens",
      buildId,
      buildName: "worktree",
      suiteId: "test-lens-selftest",
      suiteVersion: 1,
      repeats: 1,
    },
    selection,
    executor,
    model_calls: 0,
    local_dir: dir,
    reps,
    attachments,
    attachments_index: indexes.length === 1 ? indexes[0] : indexes,
    platform_readback: {
      run: {
        id: runId,
        state: "FINISHED",
        system: { id: "test-lens", name: "Test Lens" },
        build: { id: buildId, build: "worktree", commit: null },
        suite: { id: "test-lens-selftest", version: 1, name: "Test Lens 自测" },
        selection,
      },
      trials,
      summary: {
        totals: { planned: rows.length, passed: rows.length, failed: 0 },
      },
      gate_decision: { decision: "CLEAR" },
    },
  };
  await writeFile(path.join(dir, "result.json"), `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(
    path.join(dir, "request.json"),
    `${JSON.stringify(
      {
        script: "selftest/regression.mjs",
        approved_task: {
          system_id: "test-lens",
          build: "worktree",
          suite_id: "test-lens-selftest",
          suite_version: 1,
          repeats: 1,
        },
        selection,
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(path.join(dir, "test.md"), `# test ${runId}\n`);
  await writeFile(path.join(dir, "analysis.md"), `# analysis ${runId}\n`);
  return { name, dir, selection: selection.kind, buildId, runId };
}

async function writeSyntheticPair(root) {
  const allRows = suite.cases.flatMap((item) =>
    item.rows.map((row) => ({ case_id: item.id, row_id: row.id })),
  );
  const buildId = "bld_synthetic";
  const full = await writeSyntheticRun(root, {
    name: "regression-synthetic-full",
    runId: "run_synthetic_full",
    buildId,
    selection: { kind: "all" },
    rows: allRows,
  });
  const partial = await writeSyntheticRun(root, {
    name: "regression-synthetic-partial",
    runId: "run_synthetic_partial",
    buildId,
    selection: { kind: "selected", pairs: [{ case_id: "catalog", row_id: "test_lens" }] },
    rows: [{ case_id: "catalog", row_id: "test_lens" }],
  });
  return { full, partial };
}

async function copyActualPairToTemp() {
  let actual = null;
  try {
    actual = await findActualSelftestRuns();
  } catch {
    // Clean checkout: fall back to a minimal fixture matching the self-test layout.
  }
  const root = await mkdtemp(path.join(os.tmpdir(), "test-lens-verification-"));
  if (!actual) {
    const { full, partial } = await writeSyntheticPair(root);
    return {
      fullDir: full.dir,
      partialDir: partial.dir,
      full,
      partial,
      cleanup: () => rm(root, { recursive: true, force: true }),
    };
  }
  const { full, partial } = actual;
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

async function passingPageChecks(runDirs, { metadata = false } = {}) {
  const checks = [];
  for (const dir of runDirs) {
    const result = JSON.parse(await readFile(path.join(dir, "result.json"), "utf8"));
    const files = [];
    for (const name of ["run-list.png", "run-detail.png", "run-evidence.png"]) {
      try {
        const bytes = await readFile(path.join(dir, name));
        files.push(
          metadata
            ? {
                name,
                bytes: bytes.length,
                sha256: createHash("sha256").update(bytes).digest("hex"),
              }
            : name,
        );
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

test("局部运行内的符号链接不能指向另一运行的截图", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const target = path.join(pair.partialDir, "rep-1/attachments/001-system.png");
    const source = path.join(pair.fullDir, "rep-1/attachments/001-system.png");
    await unlink(target);
    await symlink(source, target);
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
    assert.ok(trial.missing_evidence.some((note) => note.includes("未授权")));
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

test("页面截图删除后页面核对失败并保留已采集结果", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const pageChecks = await passingPageChecks(runDirs, { metadata: true });
    await unlink(path.join(pair.partialDir, "run-list.png"));
    const verification = await verifySelftest({ runDirs, pageChecks });
    assert.equal(verification.status, "FAIL");
    assert.equal(verification.sealed.status, "PASS");
    assert.equal(verification.evidence.status, "PASS");
    assert.equal(verification.coverage.trials, 6);
    const failed = verification.page_checks.find((item) => item.scope === "selected");
    assert.equal(failed.status, "FAIL");
    assert.ok(failed.failure?.message.includes("run-list.png"));
    const passed = verification.page_checks.find((item) => item.scope === "all");
    assert.equal(passed.status, "PASS");
  } finally {
    await pair.cleanup();
  }
});

test("页面截图摘要不符时页面核对失败", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const pageChecks = await passingPageChecks(runDirs, { metadata: true });
    const file = path.join(pair.fullDir, "run-detail.png");
    const bytes = await readFile(file);
    bytes[bytes.length - 1] ^= 0xff;
    await writeFile(file, bytes);
    const verification = await verifySelftest({ runDirs, pageChecks });
    assert.equal(verification.status, "FAIL");
    const failed = verification.page_checks.find((item) => item.scope === "all");
    assert.equal(failed.status, "FAIL");
    assert.ok(failed.failure?.message.includes("run-detail.png"));
  } finally {
    await pair.cleanup();
  }
});

test("页面截图不是有效 PNG 时页面核对失败", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const pageChecks = await passingPageChecks(runDirs, { metadata: true });
    const file = path.join(pair.fullDir, "run-list.png");
    const replacement = Buffer.from("not a png");
    await writeFile(file, replacement);
    const entry = pageChecks
      .find((item) => item.scope === "all")
      .files.find((item) => item.name === "run-list.png");
    entry.bytes = replacement.length;
    entry.sha256 = createHash("sha256").update(replacement).digest("hex");
    const verification = await verifySelftest({ runDirs, pageChecks });
    assert.equal(verification.status, "FAIL");
    const failed = verification.page_checks.find((item) => item.scope === "all");
    assert.equal(failed.status, "FAIL");
    assert.ok(failed.failure?.message.includes("run-list.png"));
  } finally {
    await pair.cleanup();
  }
});

test("封存试验失败时清单标记封存失败并记录失败点", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const resultPath = path.join(pair.partialDir, "result.json");
    const result = JSON.parse(await readFile(resultPath, "utf8"));
    const trial = result.platform_readback.trials.find(
      (item) => item.case_id === "catalog" && item.row_id === "test_lens",
    );
    trial.verdict = "FAIL";
    trial.reason = "synthetic failure";
    result.platform_readback.summary.totals.passed = 0;
    result.platform_readback.summary.totals.failed = 1;
    await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
    const verification = await verifySelftest({
      runDirs,
      pageChecks: await passingPageChecks(runDirs),
    });
    assert.equal(verification.status, "FAIL");
    assert.equal(verification.sealed.status, "FAIL");
    assert.equal(verification.sealed.failed, 1);
    const partial = verification.runs.find((run) => run.scope === "selected");
    assert.equal(partial.trials[0].verdict, "FAIL");
    const check = partial.checks.find((item) => item.id === "trial_verdicts");
    assert.equal(check.status, "FAIL");
    assert.ok(check.detail.includes("catalog/test_lens"));
    assert.ok(check.detail.includes("FAIL"));
    const written = JSON.parse(
      await readFile(path.join(pair.fullDir, "verification.json"), "utf8"),
    );
    assert.equal(written.sealed.status, "FAIL");
  } finally {
    await pair.cleanup();
  }
});

test("页面核对未提供视口时从截图 PNG 推导视口", async () => {
  const pair = await copyActualPairToTemp();
  try {
    const runDirs = [pair.fullDir, pair.partialDir];
    const pageChecks = await passingPageChecks(runDirs);
    for (const check of pageChecks) delete check.viewport;
    const verification = await verifySelftest({ runDirs, pageChecks });
    assert.equal(verification.status, "PASS");
    for (const run of verification.runs) {
      assert.deepEqual(run.viewport, { width: 1280, height: 720 });
    }
    for (const check of verification.page_checks) {
      assert.deepEqual(check.viewport, { width: 1280, height: 720 });
    }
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
