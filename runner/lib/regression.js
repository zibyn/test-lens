import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, statSync } from "node:fs";
import { link, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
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
import { AttachmentStore, normalizeEvidence, redactText } from "./evidence.js";
import { PlatformClient } from "./platform.js";
import { defaultPolicy, STOP_REASONS } from "./policy.js";
import { parseSelection, resolveExternalRows, validId } from "./selection.js";

const RUNNER_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PROJECT_ROOT = path.resolve(RUNNER_ROOT, "..");
const DEFAULT_RUN_ROOT = path.join(RUNNER_ROOT, ".runs");
const SUBMISSIONS_DIR = "submissions";

export function newSubmissionKey() {
  return `regression-${randomUUID()}`;
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function credentialFreeUrl(value) {
  if (typeof value !== "string" || value.length === 0) return value ?? null;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return value.replace(/\/\/[^/@\s]+@/, "//");
  }
}

function normalizeApiUrl(value) {
  return credentialFreeUrl(String(value ?? "").replace(/\/+$/, ""));
}

function normalizeSubmissionKey(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  if (
    typeof raw !== "string" ||
    raw.length < 8 ||
    raw.length > 128 ||
    /[\u0000-\u001f\u007f]/.test(raw)
  ) {
    throw new Error("idempotency_key 必须是 8 到 128 个字符的字符串");
  }
  return raw;
}

async function readSubmissionRecord(recordPath) {
  let text;
  try {
    text = await readFile(recordPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    throw new Error(`本地执行身份记录损坏，已停止执行: ${recordPath}`);
  }
  if (!record || typeof record !== "object" || typeof record.state !== "string") {
    throw new Error(`本地执行身份记录无效，已停止执行: ${recordPath}`);
  }
  return record;
}

async function createSubmissionRecord(recordPath, record) {
  await mkdir(path.dirname(recordPath), { recursive: true });
  const tmp = path.join(
    path.dirname(recordPath),
    `.${path.basename(recordPath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  await writeFile(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  try {
    await link(tmp, recordPath);
    return true;
  } catch (error) {
    if (error?.code === "EEXIST") return false;
    throw error;
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

async function writeFileAtomic(filePath, content, { mode = 0o600 } = {}) {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  const handle = await open(tmp, "w", mode);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

async function updateSubmissionRecord(recordPath, record) {
  await writeFileAtomic(recordPath, `${JSON.stringify(record, null, 2)}\n`);
}

function resolveRecordPaths(record, runRoot) {
  if (!record || typeof record !== "object") return null;
  let localDir = null;
  if (typeof record.local_dir_rel === "string" && record.local_dir_rel.length > 0) {
    localDir = path.resolve(runRoot, record.local_dir_rel);
    if (localDir !== runRoot && !localDir.startsWith(`${runRoot}${path.sep}`)) {
      throw new Error(`本地执行身份记录损坏，已停止执行（身份 ${record.identity_id}）：本地目录超出运行目录`);
    }
  } else if (typeof record.local_dir === "string" && record.local_dir.length > 0) {
    localDir = record.local_dir;
  }
  if (!localDir) return null;
  let resultFile = null;
  if (typeof record.result_file_rel === "string" && record.result_file_rel.length > 0) {
    resultFile = path.resolve(runRoot, record.result_file_rel);
    if (resultFile !== runRoot && !resultFile.startsWith(`${runRoot}${path.sep}`)) {
      throw new Error(`本地执行身份记录损坏，已停止执行（身份 ${record.identity_id}）：结果文件超出运行目录`);
    }
  } else if (typeof record.result_file === "string" && record.result_file.length > 0) {
    resultFile = record.result_file;
  } else {
    resultFile = path.join(localDir, "result.json");
  }
  return { localDir, resultFile };
}

async function readResultFile(resultPath) {
  let text;
  try {
    text = await readFile(resultPath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw new Error(`上一执行结果记录无法读取，已停止执行: ${resultPath}`);
  }
  let result;
  try {
    result = JSON.parse(text);
  } catch {
    throw new Error(`上一执行结果记录损坏，已停止执行: ${resultPath}`);
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw new Error(`上一执行结果记录无效，已停止执行: ${resultPath}`);
  }
  return result;
}

function relocateResultPaths(result, localDir) {
  const previous = result.local_dir;
  if (typeof previous === "string" && previous === localDir) return result;
  if (typeof previous === "string" && previous.length > 0) {
    for (const rep of Array.isArray(result.reps) ? result.reps : []) {
      if (typeof rep.local_dir === "string" && rep.local_dir.startsWith(`${previous}${path.sep}`)) {
        rep.local_dir = path.join(localDir, path.relative(previous, rep.local_dir));
      }
    }
  }
  result.local_dir = localDir;
  return result;
}

function crossCheckRecoveryIdentity(record, result, resultPath) {
  if (
    record.local_run_id &&
    result.local_run_id &&
    record.local_run_id !== result.local_run_id
  ) {
    throw new Error(
      `恢复身份记录与结果文件冲突，已停止执行（${resultPath}）：本地运行编号 ${record.local_run_id} ≠ ${result.local_run_id}`,
    );
  }
  if (
    record.import_idempotency_key &&
    result.import_idempotency_key &&
    record.import_idempotency_key !== result.import_idempotency_key
  ) {
    throw new Error(
      `恢复身份记录与结果文件冲突，已停止执行（${resultPath}）：提交键不一致`,
    );
  }
  if (
    record.submission_key &&
    result.import_idempotency_key &&
    record.submission_key !== result.import_idempotency_key
  ) {
    throw new Error(
      `恢复身份记录与结果文件冲突，已停止执行（${resultPath}）：提交键不一致`,
    );
  }
  if (record.run_id && result.run_id && record.run_id !== result.run_id) {
    throw new Error(
      `恢复身份记录与结果文件冲突，已停止执行（${resultPath}）：正式运行编号不一致`,
    );
  }
}

function pendingEffectMessage(record) {
  return `同一提交仍在执行或尚未确认结束（本地身份 ${record.identity_id}），执行效果待确认，未重复启动；请核对本地记录或重新导出并使用新的 idempotency_key`;
}

function assertCompleteDelivery(result, record, resultPath) {
  const incomplete = (detail) => {
    throw new Error(`恢复载荷不完整或已损坏，已停止执行（${resultPath}）：${detail}`);
  };
  if (result.kind !== "regression") incomplete("结果类型不是 regression");
  if (!["completed", "error", "cleanup_failed"].includes(result.execution_status)) {
    incomplete("缺少执行状态");
  }
  if (!Array.isArray(result.reps) || result.reps.length === 0) incomplete("缺少执行结果");
  if (!result.cleanup || typeof result.cleanup !== "object" || !Array.isArray(result.cleanup.failures)) {
    incomplete("缺少清理结果");
  }
  if (!Array.isArray(result.evidence) || !Array.isArray(result.attachments)) {
    incomplete("缺少证据引用");
  }
  for (const rep of result.reps) {
    if (!rep || typeof rep !== "object" || !Array.isArray(rep.evidence) || !rep.cleanup) {
      incomplete("执行或清理结果不完整");
    }
  }
  if (typeof result.import_body !== "string" || result.import_body.length === 0) {
    incomplete("缺少原始导入体");
  }
  if (
    typeof result.import_body_sha256 !== "string" ||
    sha256Hex(result.import_body) !== result.import_body_sha256
  ) {
    incomplete("原始导入体校验失败");
  }
  if (
    typeof result.import_idempotency_key !== "string" ||
    result.import_idempotency_key.length < 8
  ) {
    incomplete("缺少提交键");
  }
  if (record.import_idempotency_key !== result.import_idempotency_key) {
    throw new Error(
      `恢复身份记录与结果文件冲突，已停止执行（${resultPath}）：提交键不一致`,
    );
  }
  if (!result.import_payload || typeof result.import_payload !== "object") {
    incomplete("缺少导入载荷");
  }
  let parsed;
  try {
    parsed = JSON.parse(result.import_body);
  } catch {
    incomplete("原始导入体无法解析");
  }
  if (stableStringify(parsed) !== stableStringify(result.import_payload)) {
    incomplete("原始导入体与载荷记录不一致");
  }
  if (
    typeof parsed.system_id !== "string" ||
    typeof parsed.build_id !== "string" ||
    !parsed.suite ||
    typeof parsed.suite.id !== "string" ||
    !Number.isInteger(parsed.suite.version) ||
    !Number.isInteger(parsed.repeats) ||
    !parsed.selection ||
    typeof parsed.selection !== "object" ||
    !Array.isArray(parsed.observations) ||
    parsed.observations.length !== result.reps.length
  ) {
    incomplete("导入载荷字段缺失或观测数量与执行结果不一致");
  }
  for (let index = 0; index < parsed.observations.length; index += 1) {
    const observation = parsed.observations[index];
    if (
      !observation ||
      typeof observation !== "object" ||
      typeof observation.case_id !== "string" ||
      typeof observation.row_id !== "string" ||
      !Number.isInteger(observation.rep) ||
      typeof observation.source_id !== "string" ||
      observation.source_id.length === 0 ||
      !Array.isArray(observation.evidence) ||
      typeof observation.execution_failed !== "boolean"
    ) {
      incomplete(`第 ${index + 1} 条观测不完整`);
    }
    if (stableStringify(observation.evidence) !== stableStringify(result.reps[index].evidence)) {
      incomplete(`第 ${index + 1} 条观测证据引用与执行结果不一致`);
    }
  }
  return parsed;
}

function hasCompleteReadback(result) {
  return Boolean(
    result &&
      typeof result.run_id === "string" &&
      result.run_id.length > 0 &&
      !result.platform_error &&
      result.platform_readback &&
      result.platform_readback.run &&
      Array.isArray(result.platform_readback.trials) &&
      result.platform_readback.summary &&
      result.platform_readback.gate_decision &&
      result.platform_readback.reports &&
      typeof result.platform_readback.reports.test === "string" &&
      typeof result.platform_readback.reports.analysis === "string",
  );
}

async function persistResult(resultPath, result) {
  await writeFileAtomic(resultPath, `${JSON.stringify(result, null, 2)}\n`);
}

function markPlatformFailure(result, error) {
  result.platform_error = clip(error?.message ?? String(error), 400);
  if (result.execution_status === "completed") {
    result.status = "platform_error";
    result.stop_reason = "PLATFORM_ERROR";
  }
}

function restoreExecutionOutcome(result) {
  result.platform_error = null;
  if (result.execution_status) {
    result.status = result.execution_status;
    result.stop_reason = result.execution_stop_reason;
  }
}

async function readbackRun(platform, runId) {
  const readbackRun = await platform.getRun(runId);
  if (!readbackRun || readbackRun.id !== runId) {
    throw new Error(`平台回读运行编号不一致: ${readbackRun?.id ?? "无"}`);
  }
  const trials = await platform.listTrials(runId);
  const trialDetails = [];
  for (let start = 0; start < trials.items.length; start += 10) {
    const batch = trials.items.slice(start, start + 10);
    trialDetails.push(...await Promise.all(batch.map((trial) => platform.getTrial(trial.id))));
  }
  return {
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
    summary: await platform.getSummary(runId),
    gate_decision: await platform.getGateDecision(runId),
    reports: {
      test: await platform.getReport(runId, "test"),
      analysis: await platform.getReport(runId, "analysis"),
    },
  };
}

async function deliverResult({ platform, result, record, recordPath, resultPath }) {
  let currentRecord = record;
  if (!result.run_id) {
    try {
      const run = await platform.importRunRaw(result.import_body, result.import_idempotency_key);
      if (!run || typeof run.id !== "string" || run.id.length === 0) {
        throw new Error("平台导入响应缺少正式运行编号");
      }
      result.run_id = run.id;
      result.platform_error = null;
      await persistResult(resultPath, result);
      currentRecord = {
        ...currentRecord,
        run_id: run.id,
        status: result.status,
        stop_reason: result.stop_reason,
        error: null,
      };
      await updateSubmissionRecord(recordPath, currentRecord);
    } catch (error) {
      markPlatformFailure(result, error);
      await persistResult(resultPath, result);
      currentRecord = {
        ...currentRecord,
        run_id: null,
        status: result.status,
        stop_reason: result.stop_reason,
        error: result.platform_error,
      };
      await updateSubmissionRecord(recordPath, currentRecord);
      return { result, record: currentRecord };
    }
  }
  try {
    result.platform_readback = await readbackRun(platform, result.run_id);
    restoreExecutionOutcome(result);
    await persistResult(resultPath, result);
  } catch (error) {
    markPlatformFailure(result, error);
    await persistResult(resultPath, result);
  }
  currentRecord = {
    ...currentRecord,
    run_id: result.run_id,
    status: result.status,
    stop_reason: result.stop_reason,
    error: result.platform_error ?? null,
  };
  await updateSubmissionRecord(recordPath, currentRecord);
  return { result, record: currentRecord };
}

function portableRelative(runRoot, target) {
  const relative = path.relative(runRoot, target);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return relative;
}

async function finalizeSubmissionRecord({ recordPath, record, result, paths, runRoot }) {
  const localDirRel = portableRelative(runRoot, paths.localDir);
  const resultFileRel = portableRelative(runRoot, paths.resultFile);
  const updated = {
    ...record,
    state: "finished",
    ended_ms: result.ended_ms ?? record.ended_ms ?? Date.now(),
    local_dir: paths.localDir,
    result_file: paths.resultFile,
    ...(localDirRel ? { local_dir_rel: localDirRel } : {}),
    ...(resultFileRel ? { result_file_rel: resultFileRel } : {}),
    run_id: result.run_id ?? null,
    status: result.status,
    stop_reason: result.stop_reason,
    error: result.platform_error ?? null,
  };
  await updateSubmissionRecord(recordPath, updated);
  return updated;
}

async function resolveExistingSubmission({
  record,
  submission,
  runRoot,
  effectiveApiUrl,
  options,
  recordPath,
}) {
  const { keySource, bodySha256 } = submission;
  if (record.body_sha256 && record.body_sha256 !== bodySha256) {
    throw new Error(
      "提交键已用于不同的回归请求（目标 API、执行参数或任务不同），已在执行前拒绝；如为有意重测请重新导出并使用新的 idempotency_key",
    );
  }
  const paths = resolveRecordPaths(record, runRoot);
  if (!paths) {
    throw new Error(`本地执行身份记录损坏，已停止执行（身份 ${record.identity_id}）：缺少本地目录`);
  }
  const result = await readResultFile(paths.resultFile);
  if (!result) {
    if (keySource === "legacy-content") {
      if (record.state !== "finished") {
        throw new Error(
          "旧请求未包含 idempotency_key，且相同内容已有执行仍在进行或尚未确认结束（执行效果待确认），未重复启动；请补充 idempotency_key 或重新导出请求后再执行",
        );
      }
      throw new Error(
        "旧请求未包含 idempotency_key，且已有相同内容的执行记录；请补充 idempotency_key 或重新导出请求（有意重测请使用新的提交键）",
      );
    }
    if (record.state === "finished") {
      throw new Error(
        record.error || `上一执行已结束但缺少结果记录（身份 ${record.identity_id}）`,
      );
    }
    throw new Error(pendingEffectMessage(record));
  }
  relocateResultPaths(result, paths.localDir);
  crossCheckRecoveryIdentity(record, result, paths.resultFile);
  if (!result.run_id && typeof record.run_id === "string" && record.run_id.length > 0) {
    result.run_id = record.run_id;
    crossCheckRecoveryIdentity(record, result, paths.resultFile);
  }
  if (keySource === "legacy-content") {
    if (result.run_id && hasCompleteReadback(result)) {
      throw new Error(
        "旧请求未包含 idempotency_key，且已有相同内容的执行记录；请补充 idempotency_key 或重新导出请求（有意重测请使用新的提交键）",
      );
    }
  }
  const recordForWork = {
    ...record,
    local_dir: paths.localDir,
    result_file: paths.resultFile,
    ...(portableRelative(runRoot, paths.localDir)
      ? { local_dir_rel: portableRelative(runRoot, paths.localDir) }
      : {}),
    ...(portableRelative(runRoot, paths.resultFile)
      ? { result_file_rel: portableRelative(runRoot, paths.resultFile) }
      : {}),
  };
  const getPlatform = () => {
    if (options.platform !== undefined) {
      if (!options.platform) {
        throw new Error("回归执行需要连接平台以读取已审核的构建和任务版本");
      }
      return options.platform;
    }
    return new PlatformClient(effectiveApiUrl);
  };
  if (result.run_id) {
    if (hasCompleteReadback(result)) {
      if (record.state !== "finished") {
        await finalizeSubmissionRecord({
          recordPath, record: recordForWork, result, paths, runRoot,
        });
      }
      return result;
    }
    const platform = getPlatform();
    const delivered = await deliverResult({
      platform,
      result,
      record: recordForWork,
      recordPath,
      resultPath: paths.resultFile,
    });
    await finalizeSubmissionRecord({
      recordPath, record: delivered.record, result, paths, runRoot,
    });
    return result;
  }
  assertCompleteDelivery(result, recordForWork, paths.resultFile);
  const platform = getPlatform();
  const delivered = await deliverResult({
    platform,
    result,
    record: recordForWork,
    recordPath,
    resultPath: paths.resultFile,
  });
  await finalizeSubmissionRecord({
    recordPath, record: delivered.record, result, paths, runRoot,
  });
  return result;
}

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
  if (!validId(task.system_id)) throw new Error("approved_task.system_id 无效");
  const repeats = task.repeats === undefined ? 1 : task.repeats;
  if (!Number.isInteger(repeats) || repeats < 1 || repeats > 10) {
    throw new Error("approved_task.repeats 必须在 1 到 10 之间");
  }
  const byName = "build" in task && typeof task.build === "string" && task.build.trim();
  const byId = "build_id" in task && validId(task.build_id);
  if ((!byName && !byId) || ("build" in task && "build_id" in task)) {
    throw new Error("approved_task 必须且只能指定有效的 build_id 或 build");
  }
  if ("selection" in task || "case_id" in request || "row_id" in request) {
    throw new Error("请用顶层 selection 指定运行范围");
  }
  const selection = parseSelection(request.selection, task);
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
  const policy = request.policy || {};
  const { authorized_grants: grants = [] } = policy;
  if (!Array.isArray(grants) || grants.some((grant) => typeof grant !== "string" || !grant.trim())) {
    throw new Error("policy.authorized_grants 必须是字符串数组");
  }
  let hooks;
  if ("reset_url" in target || "cleanup_url" in target || grants.length) {
    if (typeof target.reset_url !== "string" || typeof target.cleanup_url !== "string") {
      throw new Error("仅无授权动作的只读回归可同时省略 target.reset_url 和 target.cleanup_url");
    }
    const reset = httpUrl(target.reset_url, "target.reset_url");
    const cleanup = httpUrl(target.cleanup_url, "target.cleanup_url");
    if (!origins.includes(reset.origin) || !origins.includes(cleanup.origin)) {
      throw new Error("重置与清理入口必须在授权来源内");
    }
    hooks = { resetUrl: reset.href, cleanupUrl: cleanup.href };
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
      repeats,
    },
    selection,
    target: {
      url: targetUrl.href,
      authorizedOrigins: origins,
      auditOrigin,
      ...hooks,
    },
    policy: defaultPolicy({
      allowedOrigins: origins,
      authorizedGrants: grants,
      budget,
    }),
    scriptPath,
    apiUrl: request.api_url || null,
    sourceLabel: request.source_label || null,
    idempotencyKey: normalizeSubmissionKey(request.idempotency_key),
  };
}

function newRunId() {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
  const rand = Math.random().toString(36).slice(2, 8);
  return `regression-${stamp}-${rand}`;
}

function makeDatasetId(runId, ordinal) {
  const raw = `ds-${runId.slice(-12)}-${ordinal}`;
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

async function runRep({
  build,
  caseId,
  row,
  sources,
  rep,
  ordinal,
  runId,
  localDir,
  validated,
  browser,
  scriptModule,
  executor,
}) {
  const repDir = path.join(localDir, `rep-${ordinal}`);
  await mkdir(repDir, { recursive: true });
  const attachments = new AttachmentStore(repDir);
  await attachments.init();
  const policy = validated.policy;
  const evidence = [];
  const missingEvidence = [];
  const steps = [];
  const auditQueries = [];
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  const repStartedMs = Date.now();
  const datasetId = validated.target.resetUrl ? makeDatasetId(runId, ordinal) : null;
  const repResult = {
    case_id: caseId,
    row_id: row.id,
    rep,
    status: "running",
    stop_reason: null,
    dataset_id: datasetId,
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
    trace_redacted: null,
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
  const tracePath = path.join(repDir, "trace.zip");

  try {
    let resetData = null;
    if (datasetId) {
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
      resetData = reset.data;
    }

    session = await createIsolatedSession(browser, policy);
    const page = session.page;

    const ctx = {
      build: structuredClone(build),
      caseId,
      row: structuredClone(row),
      rep,
      runId,
      datasetId,
      target: structuredClone(validated.target),
      resetData,
      get currentObject() {
        return currentObject;
      },
      setObject(value) {
        if (typeof value !== "string" || value.length === 0 || value.length > 256) {
          throw new Error("证据对象标识无效");
        }
        currentObject = value;
      },
      async screenshot(ref, selector) {
        try {
          if (selector) await page.locator(selector).first().scrollIntoViewIfNeeded({ timeout: 5_000 });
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
      async queryAudit(pathOrUrl, { accept = [] } = {}) {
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
        if (!response.ok && !accept.includes(response.status)) {
          throw new Error(`审计查询失败: HTTP ${response.status}`);
        }
        return data;
      },
      recordEvidence({
        source,
        facts = {},
        attachmentRef = null,
        missingReason = null,
        missingTarget = null,
        missingFactFields = null,
        windowCompleteness = null,
      }) {
        const object = currentObject || pathOf(page.url());
        return addEvidence({
          source,
          object: object.slice(0, 256),
          facts,
          attachmentRef,
          missingReason,
          missingTarget,
          missingFactFields,
          windowCompleteness,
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
        const shotRef = options.screenshotRef ? await ctx.screenshot(options.screenshotRef) : null;
        const summary = actionSummary(action, options.label);
        if (sources.ui?.actions === "json") {
          uiEvidence ??= ctx.recordEvidence({ source: "ui", facts: { actions: [] } });
          if (uiEvidence.facts.actions.length < 50) uiEvidence.facts.actions.push(summary);
          if (shotRef) {
            uiEvidence.attachment_ref = shotRef;
            uiEvidence.missing_reason = null;
            delete uiEvidence.missing_target;
          } else if (options.screenshotRef && !uiEvidence.attachment_ref) {
            uiEvidence.missing_reason = "截图不可用";
            uiEvidence.missing_target = "attachment";
          }
        }
        steps.push({
          step: steps.length + 1,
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
        statSync(tracePath);
        repResult.trace_file = "trace.zip";
        repResult.trace_redacted = false;
      } catch {
        addMissing("Playwright trace 未写入本地调试文件");
      }
    }
  }

  if (repResult.reset?.ok) {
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
      detail: datasetId ? "环境未初始化，无需清理" : "只读回归，无需清理",
    };
  }

  repResult.evidence = evidence;
  repResult.steps = steps;
  const index = await attachments.writeIndex();
  repResult.attachments = index.items;
  repResult.attachments_index = index.index_file;

  await writeFile(path.join(repDir, "result.json"), `${JSON.stringify(repResult, null, 2)}\n`, "utf8");
  return repResult;
}

export async function runRegression(request, options = {}) {
  const env = options.env || process.env;
  const runRoot = path.resolve(options.runRoot || env.TEST_LENS_RUN_ROOT || DEFAULT_RUN_ROOT);
  const validated = validateRegressionRequest(request);
  const effectiveApiUrl = validated.apiUrl || env.TEST_LENS_API_URL || "http://localhost:8010";
  const scriptSha256 = sha256Hex(await readFile(validated.scriptPath));
  const bodySha256 = sha256Hex(stableStringify({
    api_url: normalizeApiUrl(effectiveApiUrl),
    task: validated.task,
    selection: validated.selection,
    target: {
      url: credentialFreeUrl(validated.target.url),
      authorized_origins: [...validated.target.authorizedOrigins].sort(),
      audit_origin: credentialFreeUrl(validated.target.auditOrigin),
      reset_url: credentialFreeUrl(validated.target.resetUrl ?? null),
      cleanup_url: credentialFreeUrl(validated.target.cleanupUrl ?? null),
    },
    policy: validated.policy,
    script: path.relative(PROJECT_ROOT, validated.scriptPath),
    script_sha256: scriptSha256,
    source_label: validated.sourceLabel,
  }));
  const key = validated.idempotencyKey;
  const keySource = key ? "request" : "legacy-content";
  const identityId = key
    ? `key-${sha256Hex(`submission-key:${key}`)}`
    : `legacy-${bodySha256}`;
  const recordPath = path.join(runRoot, "regressions", SUBMISSIONS_DIR, `${identityId}.json`);
  const submission = { key, keySource, bodySha256, identityId, recordPath };
  const existing = await readSubmissionRecord(recordPath);
  if (existing) {
    return await resolveExistingSubmission({
      record: existing,
      submission,
      runRoot,
      effectiveApiUrl,
      options,
      recordPath,
    });
  }

  const platform =
    options.platform === undefined
      ? new PlatformClient(effectiveApiUrl)
      : options.platform;
  if (!platform) throw new Error("回归执行需要连接平台以读取已审核的构建和任务版本");
  const { task, selection } = validated;
  const rows = await resolveExternalRows(platform, task, selection);
  if (rows.length * task.repeats > 1000) throw new Error("单批试验数不能超过 1000");
  const builds = await platform.listBuilds(task.systemId);
  const build = builds.items.find((item) =>
    item.system_id === task.systemId &&
    (task.buildId ? item.id === task.buildId : item.build === task.buildName),
  );
  if (!build) throw new Error(`未找到已审核构建版本: ${task.buildId || task.buildName}`);

  const runId = newRunId();
  const startedMs = Date.now();
  const localDir = path.join(runRoot, "regressions", runId);
  const resultPath = path.join(localDir, "result.json");
  await mkdir(localDir, { recursive: true });

  const result = {
    kind: "regression",
    run_id: null,
    local_run_id: runId,
    status: "running",
    stop_reason: null,
    approved_task: { ...task, buildId: build.id },
    selection,
    target: {
      url: credentialFreeUrl(validated.target.url),
      authorized_origins: validated.target.authorizedOrigins,
      audit_origin: credentialFreeUrl(validated.target.auditOrigin),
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

  const importKey = key || `browser-regression-${runId}`;
  const record = {
    identity_version: 1,
    identity_id: identityId,
    submission_key: key,
    key_source: keySource,
    body_sha256: bodySha256,
    state: "started",
    started_ms: startedMs,
    ended_ms: null,
    owner_pid: process.pid,
    local_run_id: runId,
    local_dir: localDir,
    result_file: resultPath,
    local_dir_rel: portableRelative(runRoot, localDir),
    result_file_rel: portableRelative(runRoot, resultPath),
    import_idempotency_key: importKey,
    run_id: null,
    status: null,
    stop_reason: null,
    error: null,
  };
  if (!(await createSubmissionRecord(recordPath, record))) {
    const raced = await readSubmissionRecord(recordPath);
    if (raced) {
      return await resolveExistingSubmission({
        record: raced,
        submission,
        runRoot,
        effectiveApiUrl,
        options,
        recordPath,
      });
    }
    throw new Error("无法建立本地执行身份记录，已停止执行");
  }

  let browser = options.browser || null;
  let ownsBrowser = false;
  let currentRecord = record;
  const paths = { localDir, resultFile: resultPath };
  try {
    const scriptModule = await import(
      `${pathToFileURL(validated.scriptPath).href}?run=${encodeURIComponent(runId)}`
    );
    const runScript = scriptModule.default || scriptModule.run;
    if (typeof runScript !== "function") {
      throw new Error("项目脚本必须导出默认函数或 run 函数");
    }

    try {
      if (!browser) {
        const launched = await launchChromium({ env });
        browser = launched.browser;
        ownsBrowser = true;
      }
      const exec = executorInfo(browser);
      result.executor = exec;

      const indexes = [];
      for (const { caseId, row, sources } of rows) {
        for (let rep = 1; rep <= task.repeats; rep += 1) {
          const output = await runRep({
            build,
            caseId,
            row,
            sources,
            rep,
            ordinal: result.reps.length + 1,
            runId,
            localDir,
            validated,
            browser,
            scriptModule: runScript,
            executor: exec,
          });
          const trial = { case_id: caseId, row_id: row.id, rep };
          const indexFile = path.relative(localDir, path.join(output.local_dir, output.attachments_index));
          indexes.push(indexFile);
          result.reps.push(output);
          result.steps.push(...output.steps.map((step) => ({ ...step, ...trial })));
          result.evidence.push(...output.evidence);
          result.missing_evidence.push(...output.missing_evidence);
          result.attachments.push(
            ...output.attachments.map((item) => ({ ...item, ...trial, index_file: indexFile })),
          );
          if (!output.cleanup.ok) {
            result.cleanup.ok = false;
            result.cleanup.failures.push({ ...trial, detail: output.cleanup.detail });
          }
        }
      }
      result.attachments_index = indexes.length === 1 ? indexes[0] : indexes;

      const error = result.reps.find((rep) => rep.status === "error");
      if (error) {
        result.status = "error";
        result.stop_reason = error.stop_reason || STOP_REASONS.EXECUTION_ERROR;
      } else if (!result.cleanup.ok) {
        result.status = "cleanup_failed";
        result.stop_reason = "CLEANUP_FAILED";
      } else {
        result.status = "completed";
        result.stop_reason = "SCRIPT_COMPLETED";
      }
      result.execution_status = result.status;
      result.execution_stop_reason = result.stop_reason;
      result.ended_ms = Date.now();
      result.model_calls = 0;

      const payload = {
        system_id: task.systemId,
        build_id: build.id,
        suite: { id: task.suiteId, version: task.suiteVersion },
        repeats: task.repeats,
        selection,
        source_label: validated.sourceLabel || `browser-regression-${runId}`,
        observations: result.reps.map(({ case_id, row_id, rep, evidence, status }, index) => ({
          case_id,
          row_id,
          rep,
          source_id: `browser-regression-${runId}-rep-${index + 1}`,
          evidence,
          execution_failed: status !== "completed",
        })),
      };
      const importBody = JSON.stringify(payload);
      result.submission_key = key;
      result.import_payload = payload;
      result.import_body = importBody;
      result.import_body_sha256 = sha256Hex(importBody);
      result.import_idempotency_key = importKey;
      await persistResult(resultPath, result);
      const delivered = await deliverResult({
        platform,
        result,
        record: currentRecord,
        recordPath,
        resultPath,
      });
      currentRecord = delivered.record;
    } finally {
      if (browser && ownsBrowser) await browser.close().catch(() => {});
    }

    await finalizeSubmissionRecord({
      recordPath,
      record: currentRecord,
      result,
      paths,
      runRoot,
    });
    return result;
  } catch (error) {
    await updateSubmissionRecord(recordPath, {
      ...currentRecord,
      state: "finished",
      ended_ms: Date.now(),
      status: "error",
      stop_reason: error?.stop_reason || STOP_REASONS.EXECUTION_ERROR,
      error: clip(error?.message ?? String(error), 400),
    }).catch(() => {});
    throw error;
  }
}
