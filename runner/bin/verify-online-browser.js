#!/usr/bin/env node
// 服务端交付验收：串行运行隔离验收入口，输出区分工程验证、第三方接入与真人操作的脱敏记录。
// 不接触已部署服务，不读取或保存真实凭据与原始画面；缺少必需外部条件时明确标为未验证并返回非零。
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";

import { redactSecrets } from "../lib/evidence.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const RUN_ROOT = path.join(ROOT, "runner", ".runs", "acceptance");

const CHECKS = [
  {
    id: "browser-runtime",
    label: "服务端浏览器运行时（隔离 Compose）",
    script: "runner/bin/verify-browser-runtime.js",
    scope: "automated",
  },
  {
    id: "online-run",
    label: "网页首次无模型回归、证据回读与两账号隔离",
    script: "runner/bin/verify-online-run.js",
    scope: "automated",
  },
  {
    id: "online-exploration",
    label: "真实模型探索全链路（网页复核发布后关闭模型回放）",
    script: "runner/bin/verify-online-exploration.js",
    scope: "third-party",
  },
  {
    id: "online-view",
    label: "只读实时观看、断线重连与结束后拒绝",
    script: "runner/bin/verify-online-view.js",
    scope: "automated",
  },
  {
    id: "online-login",
    label: "同页登录接管、交还核验与超时回收",
    script: "runner/bin/verify-online-login.js",
    scope: "automated",
  },
  {
    id: "online-replay",
    label: "固定历史样本的复核发布与关闭模型复验",
    script: "runner/bin/verify-online-replay.js",
    scope: "automated",
  },
];

const EXTERNAL_CONDITIONS = [
  {
    id: "model",
    label: "获授权真实兼容模型端点",
    prompt:
      "未配置已授权的兼容模型端点。请在部署侧设置 EXPLORATION_MODEL_BASE_URL、EXPLORATION_MODEL_NAME 与 EXPLORATION_MODEL_API_KEY 后重试。",
  },
  {
    id: "real_site",
    label: "获授权真实站点",
    prompt:
      "未获得真实站点测试授权。请使用获准测试的站点与账号完成验收，不要用隔离测试站冒充真实站点。",
  },
  {
    id: "human_login",
    label: "真人同页登录",
    prompt:
      "未完成真人在受控登录页同页登录与交还。请由账号本人在部署验收中完成并记录脱敏任务编号，禁止用脚本代填验证码或复用 Cookie。",
  },
  {
    id: "cross_device",
    label: "另一台电脑实测",
    prompt:
      "只在单台电脑的隔离上下文中执行时不能视为跨设备实测。请从另一台没有开发环境的电脑用普通浏览器访问已部署 HTTPS 入口并记录结果。",
  },
];

const MANUAL_CHECKS = [
  {
    id: "ordinary_user_path",
    label: "另一台电脑用普通浏览器从登录到复验",
    prompt:
      "缺少人工记录：请在另一台电脑按文档完成登录、无模型回归、关闭工作台后重登查看三行结果与截图、目标探索、观看、接管登录、交还核验、复核发布，以及制造显示变化后的候选、问题、局部与全量复验。",
  },
  {
    id: "second_user_isolation",
    label: "用户乙无法访问甲的私人数据",
    prompt:
      "缺少人工记录：请以用户乙通过列表、复制链接、直接下载、连接与旧控制权逐一确认无法访问甲的私人数据。",
  },
  {
    id: "real_site_login",
    label: "获授权真实站点的探索、观看、接管登录与交还",
    prompt:
      "缺少人工记录：请在获授权真实站点完成一次探索，观看并接管同一页面登录，交还后核对身份与停止原因，且不保存或复用探索时的 Cookie 或验证码。",
  },
  {
    id: "failure_drills",
    label: "失败演练与回收",
    prompt:
      "缺少人工记录：请记录断网重连、取消、执行器中断、模型未就绪、登录等待过期、站点撤权和存储缺失时用户看到的原因、已保留证据、过期访问拒绝与下一任务可用，并确认只回收本次隔离容器。",
  },
];

const MANUAL_STATUSES = new Set(["PASS", "FAIL", "UNVERIFIED"]);
const EXTERNAL_IDS = new Set(EXTERNAL_CONDITIONS.map((item) => item.id));
const MANUAL_IDS = new Set(MANUAL_CHECKS.map((item) => item.id));

function readDotEnv() {
  const file = path.join(ROOT, ".env");
  if (!existsSync(file)) return {};
  const values = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    let value = trimmed.slice(index + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }
  return values;
}

const dotEnv = readDotEnv();
const secretKeys = /(KEY|TOKEN|PASSWORD|SECRET)/i;
const secrets = [
  ...Object.entries({ ...dotEnv, ...process.env })
    .filter(([key, value]) => secretKeys.test(key) && typeof value === "string" && value.length >= 4)
    .map(([, value]) => value),
];

function sanitize(value, maxLength = 2000) {
  return redactSecrets(String(value ?? ""), secrets, maxLength);
}

function cleanText(value, label, maxLength = 500, { required = false } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new Error(`人工验收记录缺少 ${label}`);
    return null;
  }
  if (typeof value !== "string") throw new Error(`人工验收记录字段 ${label} 必须是字符串`);
  if (/data:image\//i.test(value) || /base64,/i.test(value) || value.length > maxLength * 4) {
    throw new Error(`人工验收记录不得包含原始画面或超长内容：${label}`);
  }
  const text = sanitize(value, maxLength).trim();
  if (required && !text) throw new Error(`人工验收记录字段 ${label} 不能为空`);
  return text;
}

function readManualRecord(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`无法读取人工验收记录 ${file}: ${error.message}`);
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("人工验收记录必须是 JSON 对象");
  }
  if (raw.version !== 1) throw new Error("人工验收记录 version 必须为 1");
  const deployment = raw.deployment && typeof raw.deployment === "object" ? raw.deployment : {};
  const sources = Array.isArray(deployment.sources) ? deployment.sources.slice(0, 20) : [];
  const external = {};
  for (const id of EXTERNAL_IDS) {
    const value = raw.external && typeof raw.external === "object" ? raw.external[id] : undefined;
    if (value !== undefined && typeof value !== "boolean") {
      throw new Error(`人工验收记录 external.${id} 必须是布尔值`);
    }
    external[id] = value ?? null;
  }
  const checks = {};
  const entries = Array.isArray(raw.human_checks) ? raw.human_checks : [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") throw new Error("human_checks 条目必须是对象");
    if (!MANUAL_IDS.has(entry.id)) throw new Error(`未知人工检查编号: ${entry.id}`);
    if (checks[entry.id]) throw new Error(`重复人工检查编号: ${entry.id}`);
    if (!MANUAL_STATUSES.has(entry.status)) {
      throw new Error(`人工检查 ${entry.id} 的 status 必须是 PASS、FAIL 或 UNVERIFIED`);
    }
    if (typeof entry.first_independent !== "boolean") {
      throw new Error(`人工检查 ${entry.id} 必须用 first_independent 注明是否首次独立完成`);
    }
    let elapsed = entry.elapsed_seconds;
    if (elapsed === undefined || elapsed === null) {
      if (entry.status !== "UNVERIFIED") {
        throw new Error(`人工检查 ${entry.id} 缺少首次完成耗时 elapsed_seconds`);
      }
      elapsed = null;
    } else if (typeof elapsed !== "number" || !Number.isFinite(elapsed) || elapsed < 0) {
      throw new Error(`人工检查 ${entry.id} 的 elapsed_seconds 必须是非负数字`);
    }
    const assistance = cleanText(entry.assistance, `${entry.id}.assistance`, 300, {
      required: entry.status !== "UNVERIFIED",
    });
    const notes = cleanText(entry.notes ?? "", `${entry.id}.notes`, 1000) ?? "";
    checks[entry.id] = {
      status: entry.status,
      first_independent: entry.first_independent,
      elapsed_seconds: elapsed,
      assistance: assistance ?? "",
      notes,
    };
  }
  return {
    deployment: {
      version: cleanText(deployment.version, "deployment.version", 160),
      base_url: cleanText(deployment.base_url, "deployment.base_url", 400),
      conditions: cleanText(deployment.conditions, "deployment.conditions", 1000),
      sources: sources
        .map((item) => cleanText(item, "deployment.sources", 300))
        .filter(Boolean),
    },
    external,
    human_checks: checks,
  };
}

function gitVersion() {
  const result = spawnSync("git", ["rev-parse", "--short", "HEAD"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (result.status !== 0) return null;
  const commit = result.stdout.trim();
  const dirty = spawnSync("git", ["status", "--porcelain"], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 10_000,
  });
  const modified = dirty.status === 0 && dirty.stdout.trim().length > 0;
  return modified ? `${commit}-dirty` : commit;
}

function lineWriter(stream) {
  let partial = "";
  return {
    push(chunk) {
      partial += chunk.toString("utf8");
      const lines = partial.split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) stream.write(`${sanitize(line, 4000)}\n`);
    },
    flush() {
      if (partial) stream.write(`${sanitize(partial, 4000)}\n`);
      partial = "";
    },
  };
}

function runCheck(check, baseEnv) {
  return new Promise((resolve) => {
    const scriptPath = path.join(ROOT, check.script);
    if (!existsSync(scriptPath)) {
      resolve({
        ...check,
        status: "fail",
        exit_code: null,
        notes: [`缺少入口脚本 ${check.script}`],
        output: "",
        duration_ms: 0,
      });
      return;
    }
    const started = Date.now();
    const child = spawn(process.execPath, [scriptPath], {
      cwd: ROOT,
      env: baseEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    const outWriter = lineWriter(process.stdout);
    const errWriter = lineWriter(process.stderr);
    child.stdout.on("data", (chunk) => {
      if (output.length < 512 * 1024) output += chunk.toString("utf8");
      outWriter.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      if (output.length < 512 * 1024) output += chunk.toString("utf8");
      errWriter.push(chunk);
    });
    child.on("error", (error) => {
      outWriter.flush();
      errWriter.flush();
      resolve({
        ...check,
        status: "fail",
        exit_code: null,
        notes: [`无法启动入口脚本: ${sanitize(error.message, 300)}`],
        output: sanitize(output, 20_000),
        duration_ms: Date.now() - started,
      });
    });
    child.on("close", (code, signal) => {
      outWriter.flush();
      errWriter.flush();
      const status = code === 0 ? "pass" : code === 2 ? "unverified" : "fail";
      const notes = [];
      if (signal) notes.push(`进程被信号终止: ${signal}`);
      if (code !== null && ![0, 2].includes(code)) notes.push(`退出码 ${code}`);
      for (const line of output.split(/\r?\n/)) {
        if (line.includes("[未验证]")) notes.push(sanitize(line.replace(/^\[未验证\]\s*/, ""), 500));
      }
      resolve({
        ...check,
        status,
        exit_code: code,
        notes: [...new Set(notes)],
        output: sanitize(output, 20_000),
        duration_ms: Date.now() - started,
      });
    });
  });
}

function evaluate(checks, manual) {
  const shaped = checks.map((check) => ({
    id: check.id,
    label: check.label,
    scope: check.scope,
    command: `node ${check.script}`,
    status: check.status,
    exit_code: check.exit_code,
    duration_ms: check.duration_ms,
    notes: check.notes,
  }));
  const automatedChecks = shaped.filter((check) => check.scope === "automated");
  const thirdPartyChecks = shaped.filter((check) => check.scope !== "automated");

  const automatedFail = automatedChecks.some((check) => check.status === "fail");
  const automatedUnverified = automatedChecks.some((check) => check.status === "unverified");
  const automatedStatus = automatedFail
    ? "FAIL"
    : automatedUnverified
      ? "UNVERIFIED"
      : "PASS";
  const thirdFail = thirdPartyChecks.some((check) => check.status === "fail");
  const thirdUnverified = thirdPartyChecks.some((check) => check.status === "unverified");

  const exploration = thirdPartyChecks.find((check) => check.id === "online-exploration");
  const explorationNotes = exploration?.notes ?? [];
  const modelNote =
    explorationNotes.find((note) => note.includes("模型")) ??
    EXTERNAL_CONDITIONS.find((item) => item.id === "model").prompt;

  const external = EXTERNAL_CONDITIONS.map((condition) => {
    if (condition.id === "model") {
      if (exploration?.status === "fail") {
        return { id: condition.id, label: condition.label, status: "FAIL", note: "智能探索入口执行失败" };
      }
      if (exploration?.status === "unverified") {
        return { id: condition.id, label: condition.label, status: "UNVERIFIED", note: modelNote };
      }
      const value = manual ? manual.external.model : null;
      if (value === true) {
        return {
          id: condition.id,
          label: condition.label,
          status: "PASS",
          note: "隔离智能探索检查使用部署侧模型端点通过",
        };
      }
      return {
        id: condition.id,
        label: condition.label,
        status: "UNVERIFIED",
        note: "自动化检查通过，但人工验收记录未确认真实部署使用了获授权模型端点。",
      };
    }
    const value = manual ? manual.external[condition.id] : null;
    if (value === true) {
      return { id: condition.id, label: condition.label, status: "PASS", note: "人工验收记录已确认" };
    }
    const note =
      value === false
        ? `${condition.prompt}（人工记录标记为未满足）`
        : manual
          ? `${condition.prompt}（人工记录未确认该条件）`
          : `${condition.prompt}（未提供人工验收记录）`;
    return { id: condition.id, label: condition.label, status: "UNVERIFIED", note };
  });

  const human = MANUAL_CHECKS.map((definition) => {
    const record = manual?.human_checks?.[definition.id];
    if (!record) {
      return {
        id: definition.id,
        label: definition.label,
        status: "UNVERIFIED",
        first_independent: null,
        elapsed_seconds: null,
        assistance: "",
        notes: definition.prompt,
      };
    }
    return {
      id: definition.id,
      label: definition.label,
      status: record.status,
      first_independent: record.first_independent,
      elapsed_seconds: record.elapsed_seconds,
      assistance: record.assistance,
      notes: record.notes,
    };
  });

  const externalFail = external.some((item) => item.status === "FAIL");
  const externalUnverified = external.some((item) => item.status === "UNVERIFIED");
  const humanFail = human.some((item) => item.status === "FAIL");
  const humanUnverified = human.some((item) => item.status === "UNVERIFIED");
  const anyFail = automatedFail || thirdFail || externalFail || humanFail;
  const anyUnverified =
    automatedUnverified || thirdUnverified || externalUnverified || humanUnverified;
  const fullStatus = anyFail ? "FAIL" : anyUnverified ? "UNVERIFIED" : "PASS";

  return {
    automatedChecks,
    thirdPartyChecks,
    automatedStatus,
    external,
    human,
    fullStatus,
  };
}

function markdownRecord({ startedAt, finishedAt, version, manual, checks, evaluation, outputDir }) {
  const lines = [];
  lines.push("# 服务端交付验收记录（脱敏）");
  lines.push("");
  lines.push(`- 完整验收状态：**${evaluation.fullStatus}**`);
  lines.push(`- 自动化范围状态：**${evaluation.automatedStatus}**`);
  lines.push(`- 生成时间：${startedAt} 至 ${finishedAt}`);
  lines.push(`- 本地记录目录：\`${path.relative(ROOT, outputDir)}\``);
  lines.push("");
  lines.push("## 版本与执行条件");
  lines.push("");
  lines.push(`- 代码版本：${version ?? "未记录"}`);
  lines.push(`- 部署版本：${manual?.deployment.version ?? "未提供人工记录"}`);
  lines.push(`- 访问入口：${manual?.deployment.base_url ?? "未提供人工记录"}`);
  lines.push(`- 执行条件：${manual?.deployment.conditions ?? "本机 Node.js 隔离实跑；未记录跨设备条件"}`);
  lines.push(`- 来源：${manual?.deployment.sources?.length ? manual.deployment.sources.join("；") : "隔离 Compose、隔离全栈与连接的 Chrome；不含已部署线上环境"}`);
  lines.push(`- 运行环境：Node.js ${process.version}，${process.platform}/${process.arch}`);
  lines.push("");
  lines.push("## 自动化范围（工程验证）");
  lines.push("");
  lines.push(`状态：**${evaluation.automatedStatus}**。每项均在独立进程串行运行，一项未就绪仍继续其余检查。`);
  lines.push("");
  lines.push("| 检查 | 命令 | 结果 | 未验证/失败提示 |");
  lines.push("| --- | --- | --- | --- |");
  for (const check of evaluation.automatedChecks) {
    const notes = check.notes.length ? check.notes.join("；") : "无";
    lines.push(
      `| ${check.label}（${check.id}） | \`${check.command}\` | ${check.status.toUpperCase()} | ${notes} |`,
    );
  }
  lines.push("");
  lines.push("## 第三方接入与外部条件");
  lines.push("");
  lines.push("| 检查/条件 | 命令 | 状态 | 提示 |");
  lines.push("| --- | --- | --- | --- |");
  for (const check of evaluation.thirdPartyChecks) {
    const notes = check.notes.length ? check.notes.join("；") : "无";
    lines.push(
      `| ${check.label}（${check.id}） | \`${check.command}\` | ${check.status.toUpperCase()} | ${notes} |`,
    );
  }
  for (const item of evaluation.external) {
    lines.push(`| ${item.label}（${item.id}） | 人工确认 | ${item.status} | ${item.note} |`);
  }
  lines.push("");
  lines.push("## 真人操作");
  lines.push("");
  lines.push("| 检查 | 状态 | 是否首次独立完成 | 首次完成耗时（秒） | 求助 | 说明 |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  for (const item of evaluation.human) {
    const first = item.first_independent === null ? "未填写" : item.first_independent ? "是" : "否";
    const elapsed =
      item.elapsed_seconds === null || item.elapsed_seconds === undefined
        ? "未记录"
        : String(item.elapsed_seconds);
    lines.push(
      `| ${item.label}（${item.id}） | ${item.status} | ${first} | ${elapsed} | ${item.assistance || "未记录"} | ${item.notes} |`,
    );
  }
  lines.push("");
  lines.push("## 限制与脱敏");
  lines.push("");
  lines.push("- 自动化检查只覆盖隔离实例、隔离测试站与受控站点，不代表其他站点兼容性或总体产品效果。");
  lines.push("- 缺少另一台电脑、获授权模型、真实站点授权或真人登录时，对应项保持未验证；不能用同机隔离上下文冒充跨设备实测。");
  lines.push("- 本记录只保留脱敏后的文本结果和任务编号，不包含真实凭据、Cookie、验证码或原始画面。");
  lines.push("- 旧项目侧探索 CLI 与外部写入探索结果接口已移除；模型验收统一由服务端托管入口执行，缺少授权时报告未验证。");
  lines.push("- 真实模型探索全链路（含网页复核发布与关闭模型回放）记录在 online-exploration；固定历史样本回放记录在 online-replay，两者分开保留。");
  lines.push("");
  lines.push("## 逐项输出摘要");
  lines.push("");
  for (const check of checks) {
    lines.push(`### ${check.label}（${check.id}）`);
    lines.push("");
    lines.push("```text");
    lines.push(check.output.trim() || "（无输出）");
    lines.push("```");
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function printSummary(evaluation) {
  console.log("");
  console.log("=== 服务端交付验收汇总 ===");
  for (const check of evaluation.automatedChecks) {
    const notes = check.notes.length ? ` · ${check.notes.join("；")}` : "";
    console.log(
      `[自动化] ${check.id.padEnd(19)} ${check.status.toUpperCase()}${notes}`,
    );
  }
  for (const check of evaluation.thirdPartyChecks) {
    const notes = check.notes.length ? ` · ${check.notes.join("；")}` : "";
    console.log(
      `[第三方] ${check.id.padEnd(19)} ${check.status.toUpperCase()}${notes}`,
    );
  }
  for (const item of evaluation.external) {
    console.log(`[外部条件] ${item.id.padEnd(17)} ${item.status}`);
  }
  for (const item of evaluation.human) {
    const extra =
      item.first_independent === null
        ? "未填写"
        : `首次独立=${item.first_independent ? "是" : "否"}，耗时=${item.elapsed_seconds ?? "未记录"}s，求助=${item.assistance || "未记录"}`;
    console.log(`[真人操作] ${item.id.padEnd(17)} ${item.status}（${extra}）`);
  }
  console.log(`自动化范围：${evaluation.automatedStatus}`);
  console.log(`完整验收：${evaluation.fullStatus}`);
  if (evaluation.fullStatus !== "PASS") {
    console.log(
      "完整验收未通过：自动化失败返回 1；仅有未验证项时返回 2。缺少外部条件或人工记录时不会写成全部通过。",
    );
  }
}

const USAGE = `串行运行隔离验收入口，生成区分自动化、第三方接入与真人操作的脱敏记录。

用法:
  make verify-online-browser
  node runner/bin/verify-online-browser.js [--manual <人工验收记录.json>]

环境变量:
  EXPLORATION_MODEL_BASE_URL / EXPLORATION_MODEL_NAME / EXPLORATION_MODEL_API_KEY  授权兼容模型端点
  人工验收记录格式见 docs/acceptance-template.md。`;

async function main() {
  const { values } = parseArgs({
    options: {
      manual: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const manual = values.manual
    ? readManualRecord(path.resolve(values.manual))
    : null;

  const startedAt = new Date();
  const startedMs = Date.now();
  console.log("服务端交付验收将串行运行隔离入口；不接触已部署的 test-lens 服务。");
  if (!manual) {
    console.log(
      "[未验证] 未提供人工验收记录（--manual）；跨设备、真实站点、真人登录与人工检查将保持未验证。",
    );
  }
  const childEnv = {
    ...process.env,
    TEST_LENS_MODEL_COMMAND: "",
  };
  const checks = [];
  for (const check of CHECKS) {
    console.log("");
    console.log(`>>> ${check.label} (${check.script})`);
    const result = await runCheck(check, childEnv);
    checks.push(result);
    console.log(
      `<<< ${check.id} 退出码=${result.exit_code ?? "无"} 结果=${result.status.toUpperCase()} 耗时=${((result.duration_ms ?? 0) / 1000).toFixed(1)}s`,
    );
  }
  const evaluation = evaluate(checks, manual);
  const finishedAt = new Date();
  const outputDir = path.join(
    RUN_ROOT,
    startedAt.toISOString().replace(/[:.]/g, "-"),
  );
  await mkdir(outputDir, { recursive: true });
  for (const check of checks) {
    await writeFile(
      path.join(outputDir, `${check.id}.log`),
      `${check.output}\n`,
      "utf8",
    );
  }
  const version = gitVersion();
  const record = {
    version: 1,
    kind: "server-delivery-acceptance",
    started_at: startedAt.toISOString(),
    finished_at: finishedAt.toISOString(),
    duration_ms: Date.now() - startedMs,
    build_version: version,
    deployment: manual?.deployment ?? null,
    automated_scope: {
      status: evaluation.automatedStatus,
      checks: evaluation.automatedChecks,
    },
    third_party_checks: evaluation.thirdPartyChecks,
    external_conditions: evaluation.external,
    human_checks: evaluation.human,
    full_acceptance: {
      status: evaluation.fullStatus,
      requires: [
        "自动化范围全部通过",
        "第三方检查与外部条件确认（模型、真实站点、真人登录、另一台电脑）",
        "真人检查记录包含状态、是否首次独立完成、首次完成耗时与求助",
      ],
    },
  };
  record.redacted = true;
  await writeFile(
    path.join(outputDir, "acceptance.json"),
    `${JSON.stringify(record, null, 2)}\n`,
    "utf8",
  );
  await writeFile(
    path.join(outputDir, "acceptance.md"),
    markdownRecord({
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      version,
      manual,
      checks,
      evaluation,
      outputDir,
    }),
    "utf8",
  );
  printSummary(evaluation);
  console.log(`脱敏验收记录 ${path.join(outputDir, "acceptance.md")}`);
  console.log(`结构化结果 ${path.join(outputDir, "acceptance.json")}`);
  return evaluation.fullStatus === "PASS" ? 0 : evaluation.fullStatus === "FAIL" ? 1 : 2;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    console.error(`[失败] ${sanitize(error?.message || String(error))}`);
    process.exitCode = 1;
  });
