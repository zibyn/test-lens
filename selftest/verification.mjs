// Local verification manifest for isolated self-test artifacts.
import { access, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { sha256Hex } from "../runner/lib/evidence.js";
import suite from "./suite.json" with { type: "json" };

const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const SCREENSHOTS = ["run-list.png", "run-detail.png", "run-evidence.png"];

const toPosix = (value) => value.split(path.sep).join("/");

function resolveWithin(baseDir, relative) {
  if (typeof relative !== "string" || relative.length === 0 || path.isAbsolute(relative)) {
    return null;
  }
  const base = path.resolve(baseDir);
  const resolved = path.resolve(base, relative);
  if (resolved === base || !resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

async function fileExists(file) {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

function definedRows() {
  return suite.cases.flatMap((item) => item.rows.map((row) => `${item.id}/${row.id}`));
}

async function readJson(file) {
  return JSON.parse(await readFile(file, "utf8"));
}

async function screenshotViewport(runDir) {
  for (const name of SCREENSHOTS) {
    try {
      const bytes = await readFile(path.join(runDir, name));
      if (bytes.length < 24 || bytes.readUInt32BE(0) !== 0x89504e47) continue;
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    } catch {
      // Try the next screenshot.
    }
  }
  return null;
}

function repRelativeDir(result, rep) {
  const entry = result.attachments?.find(
    (item) =>
      item.case_id === rep.case_id &&
      item.row_id === rep.row_id &&
      item.rep === rep.rep &&
      typeof item.index_file === "string",
  );
  if (entry) return path.dirname(path.dirname(entry.index_file));
  return path.basename(rep.local_dir || "");
}

const repKey = (rep) => `${rep.case_id}/${rep.row_id}#${rep.rep}`;

async function inspectRun(runDir, pageChecks) {
  const dir = path.resolve(runDir);
  const checks = [];
  const addCheck = (id, phase, ok, detail = null) => {
    checks.push({ id, phase, status: ok ? "PASS" : "FAIL", detail });
  };
  const result = await readJson(path.join(dir, "result.json"));
  const readback = result.platform_readback ?? {};
  const readRun = readback.run ?? {};
  const readTrials = Array.isArray(readback.trials) ? readback.trials : [];
  const localRunId = result.local_run_id;
  const runId = readRun.id ?? result.run_id ?? null;
  const supplied = pageChecks.find(
    (item) => item.run_id === runId || item.local_run_id === localRunId,
  );
  const task = result.approved_task ?? {};

  addCheck("result_status", "sealed", result.status === "completed", result.status);
  addCheck("model_calls", "sealed", result.model_calls === 0, result.model_calls);
  addCheck("run_id", "sealed", Boolean(runId) && runId === result.run_id, result.run_id);
  addCheck("readback_state", "sealed", readRun.state === "FINISHED", readRun.state);
  addCheck("system", "sealed", readRun.system?.id === task.systemId, task.systemId);
  addCheck(
    "build",
    "sealed",
    readRun.build?.id === task.buildId &&
      (task.buildName == null || readRun.build?.build === task.buildName),
    task.buildId,
  );
  addCheck(
    "task_version",
    "sealed",
    readRun.suite?.id === task.suiteId && readRun.suite?.version === task.suiteVersion,
    `${task.suiteId}@${task.suiteVersion}`,
  );
  addCheck(
    "selection",
    "sealed",
    isDeepStrictEqual(readRun.selection, result.selection),
    result.selection?.kind,
  );
  addCheck(
    "gate_decision",
    "sealed",
    Boolean(readback.gate_decision?.decision),
    readback.gate_decision?.decision ?? null,
  );
  addCheck(
    "trial_set",
    "sealed",
    readTrials.length === result.reps.length &&
      isDeepStrictEqual(
        readTrials.map(repKey).sort(),
        result.reps.map(repKey).sort(),
      ),
    `${readTrials.length}/${result.reps.length}`,
  );
  const summaryTotals = readback.summary?.totals;
  addCheck(
    "summary_totals",
    "sealed",
    summaryTotals?.planned === readTrials.length &&
      summaryTotals?.passed === readTrials.filter((trial) => trial.verdict === "PASS").length &&
      summaryTotals?.failed === readTrials.filter((trial) => trial.verdict === "FAIL").length,
    JSON.stringify(summaryTotals ?? null),
  );

  const requestExists = await fileExists(path.join(dir, "request.json"));
  addCheck("request_file", "post_seal", requestExists);
  if (requestExists) {
    try {
      const request = await readJson(path.join(dir, "request.json"));
      const requestTask = request.approved_task ?? {};
      addCheck(
        "request_selection",
        "sealed",
        isDeepStrictEqual(request.selection, result.selection),
        result.selection?.kind,
      );
      addCheck(
        "request_task",
        "sealed",
        requestTask.system_id === task.systemId &&
          requestTask.suite_id === task.suiteId &&
          requestTask.suite_version === task.suiteVersion &&
          (requestTask.build === task.buildName || requestTask.build_id === task.buildId),
        `${requestTask.suite_id}@${requestTask.suite_version}`,
      );
    } catch {
      addCheck("request_json", "post_seal", false, "request.json 无法解析");
    }
  }
  const testReportExists = await fileExists(path.join(dir, "test.md"));
  const analysisReportExists = await fileExists(path.join(dir, "analysis.md"));
  addCheck("report_files", "post_seal", testReportExists && analysisReportExists);

  const trials = [];
  const attachmentIndexes = [];
  for (const rep of result.reps) {
    const trialKey = repKey(rep);
    const trialMissing = [];
    const repRel = repRelativeDir(result, rep);
    const repDir = resolveWithin(dir, repRel);
    if (!repDir) {
      trialMissing.push(`${trialKey} 缺证：试验目录未授权 ${repRel}`);
    }
    let repResultOk = false;
    if (repDir) {
      try {
        const repResult = await readJson(path.join(repDir, "result.json"));
        repResultOk =
          repResult.case_id === rep.case_id &&
          repResult.row_id === rep.row_id &&
          repResult.rep === rep.rep &&
          repResult.status === rep.status &&
          isDeepStrictEqual(repResult.evidence, rep.evidence) &&
          isDeepStrictEqual(repResult.attachments, rep.attachments);
      } catch {
        repResultOk = false;
      }
    }
    addCheck(`rep_result:${trialKey}`, "post_seal", repResultOk);
    if (!repResultOk) {
      trialMissing.push(`${trialKey} 缺证：试验 result.json 缺失或与结果不一致`);
    }

    let indexItems = new Map();
    if (repDir) {
      const indexPath = resolveWithin(repDir, rep.attachments_index);
      if (!indexPath) {
        trialMissing.push(`${trialKey} 缺证：附件索引路径未授权 ${rep.attachments_index}`);
      } else {
        attachmentIndexes.push(toPosix(path.relative(dir, indexPath)));
        try {
          const index = await readJson(indexPath);
          if (!Array.isArray(index.items)) throw new Error("附件索引缺少 items");
          indexItems = new Map(index.items.map((item) => [item.ref, item]));
        } catch {
          trialMissing.push(`${trialKey} 缺证：附件索引不可用 ${rep.attachments_index}`);
        }
      }
    }

    const readTrial = readTrials.find(
      (trial) =>
        trial.case_id === rep.case_id &&
        trial.row_id === rep.row_id &&
        trial.rep === rep.rep,
    );
    const evidence = [];
    for (const entry of rep.evidence) {
      const item = indexItems.get(entry.attachment_ref);
      let status = entry.missing_reason ? "missing" : "verified";
      let reason = entry.missing_reason ?? null;
      let absolute = null;
      if (!item) {
        status = "missing";
        reason ??= `缺少附件索引: ${entry.attachment_ref}`;
      } else if (item.kind !== "screenshot" || item.redacted !== true) {
        status = "missing";
        reason ??= `附件索引无效: ${entry.attachment_ref}`;
      } else {
        absolute = resolveWithin(repDir, item.file);
        if (!absolute) {
          status = "missing";
          reason ??= `附件路径未授权: ${item.file}`;
        } else {
          try {
            const bytes = await readFile(absolute);
            if (bytes.length === 0 || bytes.length > MAX_ATTACHMENT_BYTES) {
              status = "missing";
              reason ??= `附件大小超出限制: ${item.file}`;
            } else if (bytes.length !== item.bytes) {
              status = "missing";
              reason ??= `附件大小不符: ${item.file}`;
            } else if (sha256Hex(bytes) !== item.sha256) {
              status = "missing";
              reason ??= `附件摘要不符: ${item.file}`;
            }
          } catch {
            status = "missing";
            reason ??= `附件不可用: ${item.file}`;
          }
        }
      }
      evidence.push({
        ...entry,
        missing_reason: reason,
        file: absolute ? toPosix(path.relative(dir, absolute)) : null,
        bytes: item?.bytes ?? null,
        sha256: item?.sha256 ?? null,
        status,
      });
    }
    for (const entry of evidence) {
      if (entry.status === "missing") {
        trialMissing.push(
          `${trialKey} ${entry.source} 缺证：${entry.missing_reason ?? "缺少证据"}`,
        );
      }
    }
    if (!readTrial) {
      trialMissing.push(`${trialKey} 缺证：平台回读缺少该试验`);
    } else if (!isDeepStrictEqual(readTrial.evidence, rep.evidence)) {
      trialMissing.push(`${trialKey} 缺证：平台回读证据与本地试验不一致`);
    }
    trials.push({
      case_id: rep.case_id,
      row_id: rep.row_id,
      rep: rep.rep,
      input_row: `${rep.case_id}/${rep.row_id}`,
      verdict: readTrial?.verdict ?? null,
      state: readTrial?.state ?? null,
      evidence_status: trialMissing.length === 0 ? "verified" : "missing",
      missing_evidence: trialMissing,
      evidence,
    });
  }
  if (repsComplete(result.reps, readTrials)) {
    addCheck("trial_verdicts", "sealed", readTrials.every((trial) => trial.verdict === "PASS"));
  }

  const screenshots = [];
  for (const name of SCREENSHOTS) {
    if (await fileExists(path.join(dir, name))) screenshots.push(name);
  }
  const files = {
    result: "result.json",
    request: requestExists ? "request.json" : null,
    test_report: testReportExists ? "test.md" : null,
    analysis_report: analysisReportExists ? "analysis.md" : null,
    screenshots,
    attachments_indexes: attachmentIndexes,
  };
  const viewport = supplied?.viewport ?? await screenshotViewport(dir);
  const browserVersion = result.executor?.browser_version ?? supplied?.browser_version ?? null;
  const missingEvidence = trials.flatMap((trial) => trial.missing_evidence);
  const selection = readRun.selection ?? result.selection;
  const scope = selection?.kind === "all" ? "all" : "selected";
  return {
    local_run_id: localRunId,
    run_id: runId,
    system: { id: readRun.system?.id ?? null, name: readRun.system?.name ?? null },
    build: {
      id: readRun.build?.id ?? null,
      version: readRun.build?.build ?? null,
      commit: readRun.build?.commit ?? null,
    },
    task: {
      suite_id: readRun.suite?.id ?? null,
      suite_version: readRun.suite?.version ?? null,
      suite_name: readRun.suite?.name ?? null,
    },
    selection,
    scope,
    executor: result.executor ?? null,
    browser_version: browserVersion,
    viewport,
    state: readRun.state ?? null,
    gate_decision: readback.gate_decision?.decision ?? null,
    trials,
    files,
    missing_evidence: missingEvidence,
    checks,
  };
}

function repsComplete(reps, readTrials) {
  return (
    readTrials.length === reps.length &&
    isDeepStrictEqual(readTrials.map(repKey).sort(), reps.map(repKey).sort())
  );
}

export async function verifySelftest({ runDirs, pageChecks = [], outputDir = runDirs[0] }) {
  const runs = [];
  for (const runDir of runDirs) {
    runs.push(await inspectRun(runDir, pageChecks));
  }

  const totalTrials = runs.reduce((sum, run) => sum + run.trials.length, 0);
  const allTrials = runs.flatMap((run) => run.trials);
  const passed = allTrials.filter((trial) => trial.verdict === "PASS").length;
  const failed = allTrials.filter((trial) => trial.verdict === "FAIL").length;
  const unknown = totalTrials - passed - failed;
  const sealedChecksPass = runs.every((run) =>
    run.checks
      .filter((check) => check.phase === "sealed")
      .every((check) => check.status === "PASS"),
  );
  const sealedStatus =
    sealedChecksPass &&
    runs.every(
      (run) =>
        run.state === "FINISHED" &&
        run.gate_decision === "CLEAR" &&
        run.trials.every((trial) => trial.verdict === "PASS"),
    )
      ? "PASS"
      : "FAIL";

  const distinctRows = [...new Set(allTrials.map((trial) => trial.input_row))].sort();
  const fullRows = [
    ...new Set(
      runs
        .filter((run) => run.scope === "all")
        .flatMap((run) => run.trials.map((trial) => trial.input_row)),
    ),
  ];
  const defined = definedRows();
  const coverage = {
    runs: runs.length,
    trials: totalTrials,
    distinct_input_rows: distinctRows.length,
    defined_input_rows: defined.length,
    complete:
      runs.some((run) => run.scope === "all") &&
      defined.every((row) => fullRows.includes(row)) &&
      fullRows.every((row) => defined.includes(row)),
    rows: distinctRows,
  };

  const allEvidence = runs.flatMap((run) =>
    run.trials.flatMap((trial) => trial.evidence),
  );
  const missing = runs.flatMap((run) => run.missing_evidence);
  const evidence = {
    status:
      allEvidence.length > 0 &&
      missing.length === 0 &&
      allEvidence.every((entry) => entry.status === "verified")
        ? "PASS"
        : "FAIL",
    trials: totalTrials,
    verified_trials: allTrials.filter((trial) => trial.evidence_status === "verified")
      .length,
    missing,
  };

  const pageCheckItems = runs.map((run) => {
    const supplied = pageChecks.find(
      (item) => item.run_id === run.run_id || item.local_run_id === run.local_run_id,
    );
    return {
      run_id: run.run_id,
      local_run_id: run.local_run_id,
      scope: run.scope,
      status: supplied?.status ?? "missing",
      failure: supplied?.failure ?? null,
      viewport: run.viewport,
      browser_version: run.browser_version,
      files: supplied?.files ?? [],
    };
  });
  const pagesPass =
    pageCheckItems.length === runs.length &&
    pageCheckItems.every((item) => item.status === "PASS");
  const allChecksPass = runs.every((run) =>
    run.checks.every((check) => check.status === "PASS"),
  );

  const verification = {
    version: 1,
    kind: "selftest-verification",
    status:
      sealedStatus === "PASS" &&
      coverage.complete &&
      evidence.status === "PASS" &&
      pagesPass &&
      allChecksPass
        ? "PASS"
        : "FAIL",
    sealed: {
      status: sealedStatus,
      runs: runs.map((run) => ({
        run_id: run.run_id,
        local_run_id: run.local_run_id,
        state: run.state,
        gate_decision: run.gate_decision,
      })),
      trials: totalTrials,
      passed,
      failed,
      unknown,
      pass_rate: totalTrials > 0 ? passed / totalTrials : null,
    },
    coverage,
    evidence,
    page_checks: pageCheckItems,
    dimensions: {
      functional: {
        status: "checked",
        trials: totalTrials,
        passed,
        failed,
      },
      ui: {
        status: "checked",
        page_checks: pageCheckItems.length,
        passed: pageCheckItems.filter((item) => item.status === "PASS").length,
        failed: pageCheckItems.filter((item) => item.status === "FAIL").length,
      },
      human_understanding: {
        label: "真人理解",
        status: "not_collected",
        passed: null,
      },
      model_exploration: {
        label: "模型探索",
        status: "not_collected",
        passed: null,
      },
      product_effect: {
        label: "产品效果",
        status: "not_collected",
        passed: null,
      },
    },
    runs,
  };
  await writeFile(
    path.join(path.resolve(outputDir), "verification.json"),
    `${JSON.stringify(verification, null, 2)}\n`,
    "utf8",
  );
  return verification;
}
