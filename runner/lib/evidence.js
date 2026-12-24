// Bounded evidence, text redaction and local attachment index helpers.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export const SOURCE_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const ATTACHMENT_REF_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,127}$/;
const MAX_FACT_DEPTH = 3;
const MAX_FACT_ITEMS = 50;
const MAX_FACT_STRING = 1000;
export const MAX_ATTACHMENTS = 20;
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;

export function redactText(value, maxLength = 2000) {
  if (typeof value !== "string") return "";
  let text = value
    .replace(/\r\n/g, "\n")
    .replace(/[\t ]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  text = text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(sk|pk|ghp|gho|ghu|ghs|glpat|xox[baprs])[-_][A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, "[redacted]");
  if (text.length > maxLength) return `${text.slice(0, maxLength)}…`;
  return text;
}

export function redactSecrets(value, secrets = [], maxLength = 1200) {
  let text = String(value ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      text = text.split(secret).join("[redacted]");
    }
  }
  text = text
    .replace(/:\/\/[^:@/\s]+:[^@/\s]+@/g, "://[redacted]@")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/\b(authorization|x-browser-executor-token)\s*[:=]\s*[^\s,;]+/gi, "$1: [redacted]");
  return redactText(text, maxLength);
}

export function sanitizeUrlForEvidence(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return `${url.protocol}[redacted]`;
    }
    const query = url.search ? "?[redacted]" : "";
    return `${url.origin}${url.pathname}${query}`;
  } catch {
    return "[invalid-url]";
  }
}

function assertFactValue(value, depth) {
  if (depth > MAX_FACT_DEPTH) throw new Error("事实摘要嵌套过深");
  if (value === null || typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("事实摘要包含非有限数值");
    return;
  }
  if (typeof value === "string") {
    if (value.length > MAX_FACT_STRING) throw new Error("事实摘要文本过长");
    return;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_FACT_ITEMS) throw new Error("事实摘要列表过长");
    for (const item of value) assertFactValue(item, depth + 1);
    return;
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value);
    if (keys.length > MAX_FACT_ITEMS) throw new Error("事实摘要字段过多");
    for (const key of keys) {
      if (!key || key.length > 64) throw new Error("事实摘要字段名无效");
      assertFactValue(value[key], depth + 1);
    }
    return;
  }
  throw new Error("事实摘要仅接受有限结构化 JSON 值");
}

export function normalizeEvidence({
  source,
  step,
  object,
  observedAtMs = Date.now(),
  facts = {},
  attachmentRef = null,
  missingReason = null,
  missingTarget = null,
  missingFactFields = null,
  windowCompleteness = null,
}) {
  if (typeof source !== "string" || !SOURCE_PATTERN.test(source)) {
    throw new Error(`无效的证据来源: ${String(source)}`);
  }
  if (!Number.isInteger(step) || step < 0 || step > 100_000) {
    throw new Error(`无效的证据步骤序号: ${String(step)}`);
  }
  if (typeof object !== "string" || object.length === 0 || object.length > 256) {
    throw new Error("证据对象标识无效");
  }
  if (!Number.isInteger(observedAtMs) || observedAtMs < 0) {
    throw new Error("证据观测时间无效");
  }
  if (!facts || typeof facts !== "object" || Array.isArray(facts)) {
    throw new Error("证据事实必须是对象");
  }
  assertFactValue(facts, 1);
  if (attachmentRef !== null && attachmentRef !== undefined) {
    if (typeof attachmentRef !== "string" || !ATTACHMENT_REF_PATTERN.test(attachmentRef)) {
      throw new Error("无效的附件引用");
    }
  }
  if (missingReason !== null && missingReason !== undefined) {
    if (
      typeof missingReason !== "string" ||
      missingReason.length === 0 ||
      missingReason.length > 500
    ) {
      throw new Error("无效的缺失证据说明");
    }
  }
  if (
    missingTarget !== null &&
    missingTarget !== undefined &&
    missingTarget !== "fact" &&
    missingTarget !== "attachment"
  ) {
    throw new Error("无效的缺失对象");
  }
  let factFields = null;
  if (missingFactFields !== null && missingFactFields !== undefined) {
    if (
      !Array.isArray(missingFactFields) ||
      missingFactFields.length === 0 ||
      missingFactFields.length > MAX_FACT_ITEMS
    ) {
      throw new Error("无效的缺失事实字段列表");
    }
    const seen = new Set();
    for (const field of missingFactFields) {
      if (typeof field !== "string" || field.length === 0 || field.length > 64 || seen.has(field)) {
        throw new Error("无效的缺失事实字段");
      }
      seen.add(field);
    }
    factFields = [...missingFactFields];
  }
  if (
    windowCompleteness !== null &&
    windowCompleteness !== undefined &&
    windowCompleteness !== "complete" &&
    windowCompleteness !== "incomplete" &&
    windowCompleteness !== "unknown"
  ) {
    throw new Error("无效的观察窗口声明");
  }
  const factKeys = Object.keys(facts);
  if (missingTarget === "attachment") {
    if (attachmentRef !== null && attachmentRef !== undefined) {
      throw new Error("附件缺失声明与附件引用矛盾");
    }
    if (factFields) throw new Error("附件缺失声明不能同时声明缺失事实字段");
  } else {
    if (factFields) {
      for (const field of factFields) {
        if (Object.hasOwn(facts, field)) {
          throw new Error(`事实字段 ${field} 同时被声明缺失并给出值`);
        }
      }
    }
    if (missingTarget === "fact" && factKeys.length > 0 && !factFields) {
      throw new Error("缺失事实声明必须指明缺失字段");
    }
    if (
      missingReason &&
      factKeys.length > 0 &&
      (missingTarget === null || missingTarget === undefined) &&
      !factFields
    ) {
      throw new Error("旧格式缺失声明无法区分缺失事实与附件，请明确缺失对象");
    }
  }
  const entry = {
    source,
    step,
    object,
    observed_at_ms: observedAtMs,
    facts,
    attachment_ref: attachmentRef ?? null,
    missing_reason: missingReason ?? null,
  };
  if (missingTarget !== null && missingTarget !== undefined) {
    entry.missing_target = missingTarget;
  }
  if (factFields) entry.missing_fact_fields = factFields;
  if (windowCompleteness !== null && windowCompleteness !== undefined) {
    entry.window_completeness = windowCompleteness;
  }
  return entry;
}

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export function isPngBuffer(buffer) {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 8 &&
    buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  );
}

export function missingScreenshot(code, reason) {
  return { status: "MISSING", code, reason };
}

export function packageScreenshot(buffer, { region = null } = {}) {
  if (!isPngBuffer(buffer)) throw new Error("截图不是有效的 PNG 图像");
  if (buffer.length > MAX_ATTACHMENT_BYTES) throw new Error("截图超过大小上限");
  return {
    status: "AVAILABLE",
    media_type: "image/png",
    data_base64: buffer.toString("base64"),
    bytes: buffer.length,
    sha256: sha256Hex(buffer),
    redacted: true,
    description: "已裁剪至站点允许区域并遮挡敏感字段",
    region,
  };
}

export class AttachmentStore {
  constructor(runDir) {
    this.runDir = runDir;
    this.artifactsDir = path.join(runDir, "attachments");
    this.items = [];
  }

  async init() {
    await mkdir(this.artifactsDir, { recursive: true });
  }

  async addBuffer(ref, buffer, { mediaType = "image/png", extension = "png", kind = "screenshot" } = {}) {
    if (kind === "trace") {
      throw new Error("Playwright trace 含未脱敏输入，不进入受限脱敏附件索引");
    }
    if (typeof ref !== "string" || !ATTACHMENT_REF_PATTERN.test(ref)) {
      throw new Error("无效的附件引用");
    }
    if (this.items.some((item) => item.ref === ref)) {
      throw new Error(`重复的附件引用: ${ref}`);
    }
    if (this.items.length >= MAX_ATTACHMENTS) {
      throw new Error("附件数量超过本地索引上限");
    }
    if (!Buffer.isBuffer(buffer) || buffer.length > MAX_ATTACHMENT_BYTES) {
      throw new Error("附件大小超过本地索引上限");
    }
    const filename = `${String(this.items.length + 1).padStart(3, "0")}-${ref}.${extension}`;
    const relative = `attachments/${filename}`;
    await writeFile(path.join(this.runDir, relative), buffer);
    const item = {
      ref,
      kind,
      media_type: mediaType,
      bytes: buffer.length,
      sha256: sha256Hex(buffer),
      file: relative,
      redacted: true,
      created_ms: Date.now(),
    };
    this.items.push(item);
    return item;
  }

  async addFile(ref, filePath, { mediaType = "application/zip", extension = "zip", kind = "trace" } = {}) {
    const buffer = await readFile(filePath);
    return this.addBuffer(ref, buffer, { mediaType, extension, kind });
  }

  async writeIndex() {
    const indexPath = path.join(this.artifactsDir, "index.json");
    const index = {
      version: 1,
      run_dir: path.basename(this.runDir),
      max_items: MAX_ATTACHMENTS,
      max_bytes_per_file: MAX_ATTACHMENT_BYTES,
      items: this.items,
    };
    await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`, "utf8");
    return {
      index_file: "attachments/index.json",
      items: this.items,
    };
  }
}
