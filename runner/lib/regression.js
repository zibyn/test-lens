// Scripted browser regression: trusted local project script, independent
// test data, read-only audit facts and formal import via ticket 01 API.
import { accessSync, constants, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  captureScreenshot,
  createIsolatedSession,
  executeAction,
  executorInfo,
  launchChromium,
  stopSession,
} from "./browser.js";
import {
  AttachmentStore,
  normalizeEvidence,
  redactText,
  sanitizeUrlForEvidence,
} from "./evidence.js";
import { PlatformClient } from "./platform.js";
import { defaultPolicy, STOP_REASONS } from "./policy.js";

const RUNNER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PROJECT_ROOT = path.resolve(RUNNER_ROOT, "..");
const DEFAULT_RUN_ROOT = path.join(RUNNER_ROOT, ".runs");

function httpUrl(value, label) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${label} 不是有效 URL`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`${label} 必须是 http 或 https`);
  }
  return url;
}

function clip(text, max = 300) {
  return redactText(String(text ?? ""), max);
}

function pathOf(url) {
  try {
    return new URL(url).pathname;
  } catch {
    return "/";
  }
}

export function validateRegressionRequest(request) {
  if (!request || typeof request !== "object") throw new Error("回归请求必须是对象");
  if (request.kind !== "regression") {
    throw new Error("只有已审核的 regression 请求可以执行；未审批探索记录不能作为脚本运行");
  }
  const task = request.approved_task;
  if (!task || typeof task !== "object") throw new Error("缺少已审核任务 approved_task");
  for (const field of ["system_id", "suite_id", "case_id", "row_id"]) {
    if (typeof task[field] !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(task[field])) {
      throw new Error(`approved_task.${field} 无效`);
    }
  }
  if (!Number.isInteger(task.suite_version) || task.suite_version < 1) {
    throw new Error("approved_task.suite_version 必须是正整数");
  }
  const repeats = task.repeats ?? 1;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) {
    throw new Error("approved_task.repeats 必须在 1 到 10 之间");
  }
  if (!task.build_id && !task.build) {
    throw new Error("approved_task 必须指定 build_id 或 build");
  }
  const target = request.target;
  if (!target || typeof target !== "object") throw new Error("缺少目标 target");
  const targetUrl = httpUrl(target.url, "target.url");
  if (!Array.isArray(target.authorized_origins) || target.authorized_origins.length === 0) {
    throw new Error("target.authorized_origins 不能为空");
  }
  const origins = target.authorized_origins.map((origin) => new URL(origin).origin);
  if (!origins.includes(targetUrl.origin)) {
    throw new Error("target.url 来源不在授权来源内");
  }
  const auditOrigin = httpUrl(target.audit_origin, "target.audit_origin").origin;
  const resetUrl = httpUrl(target.reset_url, "target.reset_url");
  const cleanupUrl = httpUrl(target.cleanup_url, "target.cleanup_url");
  if (!origins.includes(resetUrl.origin) || !origins.includes(cleanupUrl.origin)) {
    throw new Error("重置与清理入口必须在授权来源内");
  }
  if (typeof request.script !== "string" || request.script.length === 0) {
    throw new Error("缺少项目脚本 script");
  }
  const scriptPath = path.resolve(PROJECT_ROOT, request.script);
  if (!scriptPath.startsWith(`${PROJECT_ROOT}${path.sep}`)) {
    throw new Error("脚本必须位于项目目录内");
  }
  if (!/\.(?:m?js)$/.test(scriptPath)) throw new Error("脚本仅支持项目内的 .js/.mjs 文件");
  try {
    accessSync(scriptPath, constants.R_OK);
    if (!statSync(scriptPath).isFile()) throw new Error("not a file");
  } catch {
    throw new Error("项目脚本不存在或不可读");
  }
  const policy = request.policy || {};
  const grants = Array.isArray(policy.authorized_grants) ? policy.authorized_grants : [];
  if (grants.some((grant) => typeof grant !== "string" || grant.length === 0)) {
    throw new Error("policy.authorized_grants 必须是字符串数组");
  }
  const rawBudget = policy.budget || {};
  const budget = {
    maxSteps: Number(rawBudget.max_steps ?? rawBudget.maxSteps ?? 30),
    maxModelCalls: 0,
    maxDurationMs: Number(rawBudget.max_duration_ms ?? rawBudget.maxDurationMs ?? 120_000),
  };
  if (
    !Number.isInteger(budget.maxSteps) ||
    budget.maxSteps < 1 ||
    !Number.isInteger(budget.maxDurationMs) ||
    budget.maxDurationMs < 1
  ) {
    throw new Error("policy.budget 无效");
  }
  return {
    task: {
      systemId: task.system_id,
      buildId: task.build_id || null,
      buildName: task.build || null,
      suiteId: task.suite_id,
      suiteVersion: task.suite_version,
      caseId: task.case_id,
      rowId: task.row_id,
      repeats,
    },
    target: {
      url: targetUrl.href,
      authorizedOrigins: origins,
      auditOrigin,
      resetUrl: resetUrl.href,
      cleanupUrl: cleanupUrl.href,
    },
    policy: defaultPolicy({
      allowedOrigins: origins,
      authorizedGrants: grants,
      budget,
    }),
    scriptPath,
    apiUrl: request.api_url || null,
    sourceLabel: request.source_label || null,
    idempotencyKey: request.idempotency_key || null,
  };
}

function newRunId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 8);
  return `regression-${stamp}-${rand}`;
}

function makeDatasetId(runId, rep) {
  const raw = `ds-${runId.slice(-12)}-${rep}`;
  return raw.slice(0, 40);
}

async function postJson(url, body) {
  const started = performance.now();
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: response.status, ok: response.ok, data, durationMs: performance.now() - started };
}

function actionSummary(action, label) {
  if (label) return clip(label, 160);
  if (action.type === "navigate") return clip(`navigate ${pathOf(action.url)}`, 160);
  if (action.type === "fill") return clip(`fill ${action.selector}`, 160);
  if (action.type === "click") return clip(`click ${action.label || action.selector}`, 160);
  return clip(action.type, 160);
}

function regressionSelection(suiteVersion, task) {
  const selectedPairs = [{ case_id: task.caseId, row_id: task.rowId }];
  const cases = suiteVersion?.data?.spec?.cases;
  const suiteKeys = [];
  if (Array.isArray(cases)) {
    for (const item of cases) {
      if (!item || typeof item !== "object" || !Array.isArray(item.rows)) continue;
      for (const row of item.rows) suiteKeys.push(`${item.id}/${row?.id}`);
    }
  }
  const selected = new Set(selectedPairs.map((pair) => `${pair.case_id}/${pair.row_id}`));
  const coversAll = suiteKeys.length > 0 && suiteKeys.every((key) => selected.has(key));
  return coversAll ? { kind: "all" } : { kind: "selected", pairs: selectedPairs };
}

async function runRep({
  rep,
  runId,
  localDir,
  validated,
  platform,
  browser,
  scriptModule,
  executor,
}) {
  const repDir = path.join(localDir, `rep-${rep}`);
  await mkdir(repDir, { recursive: true });
  const attachments = new AttachmentStore(repDir);
  await attachments.init();
  const policy = validated.policy;
  const evidence = [];
  const missingEvidence = [];
  const steps = [];
  const auditQueries = [];
  const queue = [];
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  const repStartedMs = Date.now();
  const datasetId = makeDatasetId(runId, rep);
  const repResult = {
    rep,
    status: "running",
    stop_reason: null,
    dataset_id: datasetId,
    order_id: null,
    executor,
    model_calls: 0,
    reset: null,
    script_ms: null,
    error: null,
    missing_evidence: missingEvidence,
    steps,
    evidence: [],
    audit_queries: auditQueries,
    attachments: [],
    attachments_index: "attachments/index.json",
    trace_file: null,
    cleanup: null,
    local_dir: repDir,
  };

  const addMissing = (note) => {
    const text = clip(note, 500);
    if (text && !missingEvidence.includes(text) && missingEvidence.length < 100) {
      missingEvidence.push(text);
    }
  };
  const addEvidence = (fields) => {
    const entry = normalizeEvidence({
      ...fields,
      step: evidence.length + 1,
      observedAtMs: fields.observedAtMs ?? Date.now(),
    });
    evidence.push(entry);
    return entry;
  };

  let currentObject = null;
  let uiEvidence = null;
  let session = null;
  let datasetCreated = false;
  const tracePath = path.join(repDir, "trace.zip");

  try {
    // Independent test data is reset before any scripted browser work.
    const reset = await postJson(validated.target.resetUrl, { dataset: datasetId });
    repResult.reset = {
      status: reset.status,
      ok: reset.ok,
      duration_ms: Math.round(reset.durationMs),
      dataset_id: datasetId,
    };
    if (!reset.ok) {
      throw new Error(`测试数据重置失败: HTTP ${reset.status}`);
    }
    datasetCreated = true;
    if (reset.data && typeof reset.data === "object") {
      if (typeof reset.data.order_id === "string") repResult.order_id = reset.data.order_id;
      if (typeof reset.data.order_id === "string") currentObject = reset.data.order_id;
    }

    session = await createIsolatedSession(browser, policy);
    const page = session.page;

    const ctx = {
      rep,
      runId,
      datasetId,
      target: validated.target,
      get orderId() {
        return repResult.order_id;
      },
      get currentObject() {
        return currentObject;
      },
      setObject(value) {
        if (typeof value !== "string" || value.length === 0 || value.length > 256) {
          throw new Error("证据对象标识无效");
        }
        currentObject = value;
      },
      async screenshot(ref) {
        try {
          const buffer = await captureScreenshot(page);
          await attachments.addBuffer(ref, buffer, { mediaType: "image/png", extension: "png" });
          return ref;
        } catch {
          addMissing(`截图不可用: ${ref}`);
          return null;
        }
      },
      async textContent(selector) {
        const locator = page.locator(selector).first();
        await locator.waitFor({ state: "visible", timeout: 5_000 });
        return ((await locator.textContent({ timeout: 5_000 })) || "").trim();
      },
      async queryAudit(pathOrUrl) {
        const url = new URL(pathOrUrl, validated.target.auditOrigin);
        if (url.origin !== validated.target.auditOrigin) {
          throw new Error("只读审计查询必须指向配置的审计来源");
        }
        const started = performance.now();
        const response = await fetch(url, {
          method: "GET",
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        });
        const durationMs = performance.now() - started;
        const text = await response.text();
        let data = null;
        try {
          data = text ? JSON.parse(text) : null;
        } catch {
          data = null;
        }
        auditQueries.push({
          path: `${url.pathname}${url.search ? "?[redacted]" : ""}`,
          status: response.status,
          duration_ms: Math.round(durationMs),
        });
        if (!response.ok) {
          throw new Error(`审计查询失败: HTTP ${response.status}`);
        }
        return data;
      },
      recordEvidence({ source, facts = {}, attachmentRef = null, missingReason = null }) {
        const object = currentObject || pathOf(page.url());
        return addEvidence({
          source,
          object: object.slice(0, 256),
          facts,
          attachmentRef,
          missingReason,
        });
      },
      async act(action, options = {}) {
        usage.elapsedMs = Date.now() - repStartedMs;
        const outcome = await executeAction(session, policy, usage, action);
        if (!outcome.ok) {
          const error = new Error(
            `动作被拒绝或失败: ${outcome.code || outcome.stop_reason} ${outcome.detail || ""}`.trim(),
          );
          error.code = outcome.code;
          error.stop_reason = outcome.stop_reason;
          throw error;
        }
        let shotRef = null;
        let missingReason = null;
        if (options.screenshotRef) {
          shotRef = await ctx.screenshot(options.screenshotRef);
          if (!shotRef) missingReason = "截图不可用";
        }
        const object = currentObject || pathOf(page.url());
        const summary = actionSummary(action, options.label);
        if (!uiEvidence) {
          uiEvidence = addEvidence({
            source: "ui",
            object: object.slice(0, 256),
            facts: { actions: [] },
            attachmentRef: null,
            missingReason: null,
          });
        }
        if (uiEvidence.facts.actions.length < 50) {
          uiEvidence.facts.actions.push(summary);
        }
        if (shotRef) {
          uiEvidence.attachment_ref = shotRef;
          uiEvidence.missing_reason = null;
        } else if (missingReason && !uiEvidence.attachment_ref) {
          uiEvidence.missing_reason = missingReason;
        }
        steps.push({
          step: evidence.length,
          rep,
          action: action.type,
          target: summary,
          outcome: "ok",
          duration_ms: Math.round(outcome.durationMs),
          url: outcome.url,
          attachment_ref: shotRef,
        });
        return outcome;
      },
    };

    const scriptStartedMs = Date.now();
    try {
      await scriptModule(ctx);
      repResult.status = "completed";
      repResult.stop_reason = "SCRIPT_COMPLETED";
    } catch (error) {
      repResult.status = "error";
      repResult.stop_reason = error.stop_reason || STOP_REASONS.EXECUTION_ERROR;
      repResult.error = {
        code: error.code || "SCRIPT_ERROR",
        message: clip(error.message, 400),
      };
      addMissing(`脚本执行失败: ${clip(error.message, 300)}`);
    }
    repResult.script_ms = Date.now() - scriptStartedMs;
  } catch (error) {
    repResult.status = "error";
    repResult.stop_reason = STOP_REASONS.EXECUTION_ERROR;
    repResult.error = { code: "REP_SETUP_FAILED", message: clip(error.message, 400) };
    addMissing(`执行准备失败: ${clip(error.message, 300)}`);
  } finally {
    if (session) {
      await stopSession(session, tracePath);
      try {
        await attachments.addFile("trace", tracePath, {
          mediaType: "application/zip",
          extension: "zip",
          kind: "trace",
        });
        repResult.trace_file = "trace.zip";
      } catch {
        addMissing("Playwright trace 未写入本地附件索引");
      }
    }
  }

  if (datasetCreated) {
    try {
      const cleaned = await postJson(validated.target.cleanupUrl, { dataset_id: datasetId });
      const cleanedOk = cleaned.ok && cleaned.data && cleaned.data.ok !== false;
      repResult.cleanup = {
        attempted: true,
        ok: Boolean(cleanedOk),
        status: cleaned.status,
        duration_ms: Math.round(cleaned.durationMs),
        detail: cleanedOk
          ? `数据集 ${datasetId} 已清理`
          : `清理失败: HTTP ${cleaned.status} ${clip(JSON.stringify(cleaned.data), 200)}`,
      };
    } catch (error) {
      repResult.cleanup = {
        attempted: true,
        ok: false,
        status: 0,
        detail: `清理失败: ${clip(error.message, 200)}`,
      };
    }
  } else {
    repResult.cleanup = {
      attempted: false,
      ok: true,
      status: 0,
      detail: "环境未初始化，无需清理",
    };
  }

  repResult.evidence = evidence;
  repResult.steps = steps;
  const index = await attachments.writeIndex();
  repResult.attachments = index.items;
  repResult.attachments_index = index.index_file;

  // Evidence can be partial: still submit it so the platform marks missing facts as UNKNOWN.
  if (platform) {
    try {
      const task = validated.task;
      const suiteVersion = await platform.getSuiteVersion(task.suiteId, task.suiteVersion);
      let buildId = task.buildId;
      if (!buildId) {
        const builds = await platform.listBuilds(task.systemId);
        const found = builds.items.find((item) => item.build === task.buildName);
        if (!found) throw new Error(`未找到已审核构建版本: ${task.buildName}`);
        buildId = found.id;
      }
      const observation = {
        case_id: task.caseId,
        row_id: task.rowId,
        rep,
        source_id: `browser-regression-${runId}-rep-${rep}`,
        evidence,
      };
      const payload = {
        system_id: task.systemId,
        build_id: buildId,
        suite: { id: task.suiteId, version: task.suiteVersion },
        repeats: task.repeats,
        selection: regressionSelection(suiteVersion, task),
        source_label: validated.sourceLabel || `browser-regression-${runId}`,
        observations: [observation],
      };
      repResult.import_payload = payload;
      await writeFile(path.join(repDir, "result.json"), `${JSON.stringify(repResult, null, 2)}\n`, "utf8");
      return { repResult, payload, buildId };
    } catch (error) {
      repResult.platform_error = clip(error.message, 400);
      if (repResult.status === "completed") repResult.status = "platform_error";
    }
  }
  await writeFile(path.join(repDir, "result.json"), `${JSON.stringify(repResult, null, 2)}\n`, "utf8");
  return { repResult, payload: null, buildId: null };
}

export async function runRegression(request, options = {}) {
  const env = options.env || process.env;
  const runRoot = options.runRoot || env.TEST_LENS_RUN_ROOT || DEFAULT_RUN_ROOT;
  const validated = validateRegressionRequest(request);
  const platform =
    options.platform === undefined
      ? new PlatformClient(validated.apiUrl || env.TEST_LENS_API_URL || "http://localhost:8010")
      : options.platform;
  const runId = newRunId();
  const startedMs = Date.now();
  const localDir = path.join(runRoot, "regressions", runId);
  await mkdir(localDir, { recursive: true });

  const result = {
    kind: "regression",
    run_id: platform ? null : runId,
    local_run_id: runId,
    status: "running",
    stop_reason: null,
    approved_task: validated.task,
    target: {
      url: validated.target.url,
      authorized_origins: validated.target.authorizedOrigins,
      audit_origin: validated.target.auditOrigin,
    },
    executor: null,
    model_calls: 0,
    started_ms: startedMs,
    ended_ms: null,
    local_dir: localDir,
    reps: [],
    cleanup: { ok: true, failures: [] },
    steps: [],
    evidence: [],
    missing_evidence: [],
    attachments: [],
    attachments_index: null,
    platform_readback: null,
    platform_error: null,
  };

  const scriptModule = await import(
    `${pathToFileURL(validated.scriptPath).href}?run=${encodeURIComponent(runId)}`
  );
  const runScript = scriptModule.default || scriptModule.run;
  if (typeof runScript !== "function") {
    throw new Error("项目脚本必须导出默认函数或 run 函数");
  }

  let browser = options.browser || null;
  let ownsBrowser = false;
  try {
    if (!browser) {
      const launched = await launchChromium({ env });
      browser = launched.browser;
      ownsBrowser = true;
    }
    const exec = executorInfo(browser);
    result.executor = exec;

    const repOutputs = [];
    for (let rep = 1; rep <= validated.task.repeats; rep += 1) {
      const out = await runRep({
        rep,
        runId,
        localDir,
        validated,
        platform,
        browser,
        scriptModule: runScript,
        executor: exec,
      });
      repOutputs.push(out);
      result.reps.push(out.repResult);
      result.steps.push(...out.repResult.steps.map((step) => ({ ...step, rep })));
      result.evidence.push(...out.repResult.evidence);
      result.missing_evidence.push(...out.repResult.missing_evidence);
      result.attachments.push(
        ...out.repResult.attachments.map((item) => ({
          ...item,
          rep,
          index_file: `rep-${rep}/${out.repResult.attachments_index}`,
        })),
      );
      if (!out.repResult.cleanup.ok) {
        result.cleanup.ok = false;
        result.cleanup.failures.push({
          rep,
          detail: out.repResult.cleanup.detail,
        });
      }
    }
    if (result.reps.length === 1) {
      result.attachments_index = `rep-1/${result.reps[0].attachments_index}`;
    } else {
      result.attachments_index = result.reps.map((r) => `rep-${r.rep}/${r.attachments_index}`);
    }

    const anyError = result.reps.some((rep) => rep.status === "error");
    const anyPlatformError = result.reps.find((rep) => rep.platform_error);
    if (anyError) {
      result.status = "error";
      result.stop_reason = result.reps.find((rep) => rep.status === "error")?.stop_reason || STOP_REASONS.EXECUTION_ERROR;
    } else if (anyPlatformError) {
      result.status = "platform_error";
      result.platform_error = anyPlatformError.platform_error;
      result.stop_reason = "PLATFORM_ERROR";
    } else if (!result.cleanup.ok) {
      result.status = "cleanup_failed";
      result.stop_reason = "CLEANUP_FAILED";
    } else {
      result.status = "completed";
      result.stop_reason = "SCRIPT_COMPLETED";
    }

    if (platform) {
      const importable = repOutputs.filter((out) => out.payload !== null);
      if (importable.length > 0) {
        const first = importable[0].payload;
        const payload = {
          ...first,
          observations: importable.map((out) => out.payload.observations[0]),
        };
        try {
          const key =
            validated.idempotencyKey ||
            `browser-regression-${runId}`;
          const run = await platform.importRun(payload, key);
          result.run_id = run.id;
          const readbackRun = await platform.getRun(run.id);
          const trials = await platform.listTrials(run.id);
          const trialDetails = [];
          for (const trial of trials.items) {
            trialDetails.push(await platform.getTrial(trial.id));
          }
          let summary = null;
          let gateDecision = null;
          try {
            summary = await platform.getSummary(run.id);
            gateDecision = await platform.getGateDecision(run.id);
          } catch (error) {
            result.platform_error = clip(error.message, 400);
          }
          result.platform_readback = {
            run: readbackRun,
            trials: trialDetails.map((detail) => ({
              id: detail.trial.id,
              case_id: detail.trial.case_id,
              row_id: detail.trial.row_id,
              rep: detail.trial.rep,
              state: detail.trial.state,
              verdict: detail.trial.verdict,
              reason: detail.trial.reason,
              result: detail.result,
              evidence: detail.evidence,
              attempts: detail.attempts.length,
              artifacts: detail.artifacts.length,
            })),
            summary,
            gate_decision: gateDecision,
          };
        } catch (error) {
          result.platform_error = clip(error.message, 400);
          if (result.status === "completed") result.status = "platform_error";
        }
      }
    }
  } finally {
    if (browser && ownsBrowser) await browser.close().catch(() => {});
  }

  result.ended_ms = Date.now();
  result.model_calls = 0;
  await writeFile(path.join(localDir, "result.json"), `${JSON.stringify(result, null, 2)}\n`, "utf8");
  return result;
}
