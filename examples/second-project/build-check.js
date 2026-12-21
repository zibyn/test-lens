// Second authorized project: register a build and query it back through the
// same external-evidence format, without adding platform-specific operations.
import { normalizeEvidence, redactText } from "../../runner/lib/evidence.js";
import { PlatformClient } from "../../runner/lib/platform.js";

function clip(text, max = 300) {
  return redactText(String(text ?? ""), max);
}

function selectionForSuite(suiteVersion, caseId, rowId) {
  const selectedPairs = [{ case_id: caseId, row_id: rowId }];
  const cases = suiteVersion?.data?.spec?.cases;
  const suiteKeys = [];
  if (Array.isArray(cases)) {
    for (const item of cases) {
      if (!item || typeof item !== "object" || !Array.isArray(item.rows)) continue;
      for (const row of item.rows) suiteKeys.push(`${item.id}/${row?.id}`);
    }
  }
  const selected = new Set([`${caseId}/${rowId}`]);
  const coversAll = suiteKeys.length > 0 && suiteKeys.every((key) => selected.has(key));
  return coversAll ? { kind: "all" } : { kind: "selected", pairs: selectedPairs };
}

export async function runBuildCheck(request, options = {}) {
  const env = options.env || process.env;
  const platform =
    options.platform || new PlatformClient(request.api_url || env.TEST_LENS_API_URL || "http://localhost:8010");
  const startedMs = Date.now();
  const steps = [];
  const evidence = [];
  const addEvidence = (source, object, facts) => {
    const entry = normalizeEvidence({
      source,
      step: evidence.length + 1,
      object,
      observedAtMs: Date.now(),
      facts,
    });
    evidence.push(entry);
    return entry;
  };
  const timed = async (name, fn) => {
    const started = performance.now();
    try {
      const result = await fn();
      steps.push({ step: steps.length + 1, name, outcome: "ok", duration_ms: Math.round(performance.now() - started) });
      return result;
    } catch (error) {
      steps.push({
        step: steps.length + 1,
        name,
        outcome: "error",
        duration_ms: Math.round(performance.now() - started),
        error: clip(error.message, 200),
      });
      throw error;
    }
  };

  const systemId = request.system_id;
  const buildName = request.build;
  const result = {
    kind: "second_project",
    status: "running",
    stop_reason: null,
    system_id: systemId,
    build: buildName,
    started_ms: startedMs,
    ended_ms: null,
    steps,
    evidence,
    run_id: null,
    build_id: null,
    platform_readback: null,
    platform_error: null,
  };

  try {
    const suiteVersion = await timed("check_task_version", () =>
      platform.getSuiteVersion(request.suite_id, request.suite_version),
    );

    const before = await timed("list_builds_before", () => platform.listBuilds(systemId));
    const beforeExists = before.items.some((item) => item.build === buildName);
    addEvidence("before", systemId, {
      count: before.items.length,
      exists: beforeExists,
    });

    const created = await timed("register_build", () =>
      platform.createBuild(systemId, { build: buildName }),
    );
    if (created.status !== 201) {
      throw new Error(`登记构建失败: HTTP ${created.status} ${created.data?.code || ""}`.trim());
    }
    result.build_id = created.data.id;

    const after = await timed("list_builds_after", () => platform.listBuilds(systemId));
    const found = after.items.find((item) => item.build === buildName);
    addEvidence("after", systemId, {
      count: after.items.length,
      exists: Boolean(found),
      build: found ? found.build : "",
    });

    const payload = {
      system_id: systemId,
      build_id: result.build_id,
      suite: { id: request.suite_id, version: request.suite_version },
      repeats: 1,
      selection: selectionForSuite(suiteVersion, request.case_id, request.row_id),
      source_label: request.source_label || "second-project-build-check",
      observations: [
        {
          case_id: request.case_id,
          row_id: request.row_id,
          rep: 1,
          source_id: `second-project-${startedMs}`,
          evidence,
        },
      ],
    };

    const run = await timed("import_run", () =>
      platform.importRun(payload, request.idempotency_key || `second-project-import-${startedMs}`),
    );
    result.run_id = run.id;
    const readbackRun = await platform.getRun(run.id);
    const trials = await platform.listTrials(run.id);
    const trialDetails = [];
    for (const trial of trials.items) {
      trialDetails.push(await platform.getTrial(trial.id));
    }
    const summary = await platform.getSummary(run.id);
    const gateDecision = await platform.getGateDecision(run.id);
    result.platform_readback = {
      run: readbackRun,
      trials: trialDetails.map((detail) => ({
        id: detail.trial.id,
        case_id: detail.trial.case_id,
        row_id: detail.trial.row_id,
        rep: detail.trial.rep,
        verdict: detail.trial.verdict,
        reason: detail.trial.reason,
        result: detail.result,
        evidence: detail.evidence,
      })),
      summary,
      gate_decision: gateDecision,
    };
    const verdict = trialDetails[0]?.trial?.verdict || null;
    result.status = verdict === "PASS" && gateDecision?.decision === "CLEAR" ? "completed" : "judged";
    result.stop_reason = "TASK_COMPLETED";
  } catch (error) {
    result.status = "error";
    result.stop_reason = "EXECUTION_ERROR";
    result.platform_error = clip(error.message, 400);
  }
  result.ended_ms = Date.now();
  return result;
}

export default runBuildCheck;

if (import.meta.url === `file://${process.argv[1]}`) {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { fileURLToPath, pathToFileURL } = await import("node:url");
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const requestPath = process.argv[2]
    ? path.resolve(process.cwd(), process.argv[2])
    : path.join(root, "examples/second-project/request.json");
  const request = JSON.parse(await fs.readFile(requestPath, "utf8"));
  const result = await runBuildCheck(request);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.status === "completed" ? 0 : 1);
}
