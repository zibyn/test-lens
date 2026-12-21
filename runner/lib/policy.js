// Action authorization and budget policy. Pure functions only: no I/O, clock or browser.
export const STOP_REASONS = Object.freeze({
  GOAL_REACHED: "GOAL_REACHED",
  GOAL_NOT_REACHED: "GOAL_NOT_REACHED",
  AUTHORIZATION_DENIED: "AUTHORIZATION_DENIED",
  BUDGET_EXHAUSTED: "BUDGET_EXHAUSTED",
  MODEL_UNAVAILABLE: "MODEL_UNAVAILABLE",
  MODEL_ERROR: "MODEL_ERROR",
  EVIDENCE_SOURCE_UNAVAILABLE: "EVIDENCE_SOURCE_UNAVAILABLE",
  CANCELLED: "CANCELLED",
  EXECUTION_ERROR: "EXECUTION_ERROR",
});

const DEFAULT_BUDGET = Object.freeze({
  maxSteps: 8,
  maxModelCalls: 8,
  maxDurationMs: 120_000,
});

const SAFE_NETWORK_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

function readBudgetField(raw, camel, snake) {
  if (raw[camel] !== undefined) return raw[camel];
  if (raw[snake] !== undefined) return raw[snake];
  return undefined;
}

const BUDGET_KEYS = new Set([
  "maxSteps",
  "max_steps",
  "maxModelCalls",
  "max_model_calls",
  "maxDurationMs",
  "max_duration_ms",
]);

export function normalizeBudget(raw, defaults = DEFAULT_BUDGET) {
  if (raw === undefined || raw === null) return { ...defaults };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("预算配置必须是对象");
  }
  for (const key of Object.keys(raw)) {
    if (!BUDGET_KEYS.has(key)) throw new Error(`预算包含未知字段: ${key}`);
  }
  const maxSteps = readBudgetField(raw, "maxSteps", "max_steps") ?? defaults.maxSteps;
  const maxModelCalls = readBudgetField(raw, "maxModelCalls", "max_model_calls") ?? defaults.maxModelCalls;
  const maxDurationMs = readBudgetField(raw, "maxDurationMs", "max_duration_ms") ?? defaults.maxDurationMs;
  if (!Number.isSafeInteger(maxSteps) || maxSteps < 1) {
    throw new Error("预算 maxSteps 必须是正整数");
  }
  if (!Number.isSafeInteger(maxModelCalls) || maxModelCalls < 0) {
    throw new Error("预算 maxModelCalls 必须是非负整数");
  }
  if (!Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1) {
    throw new Error("预算 maxDurationMs 必须是正整数");
  }
  return { maxSteps, maxModelCalls, maxDurationMs };
}

function normalizeWriteRules(rules) {
  if (rules === undefined) return [];
  if (!Array.isArray(rules)) throw new Error("networkWriteRules 必须是数组");
  return rules.map((rule) => {
    if (
      !rule ||
      typeof rule !== "object" ||
      typeof rule.method !== "string" ||
      rule.method.trim() === "" ||
      typeof rule.path !== "string" ||
      !rule.path.startsWith("/")
    ) {
      throw new Error("networkWriteRules 项必须包含 method 与绝对 path");
    }
    return { method: rule.method.toUpperCase(), path: rule.path };
  });
}

function denied(code, detail, stopReason = STOP_REASONS.AUTHORIZATION_DENIED) {
  return { allowed: false, stop_reason: stopReason, code, detail };
}

function normalizeOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`授权来源必须是 http/https: ${value}`);
  }
  return url.origin;
}

export function defaultPolicy(overrides = {}) {
  const budget = normalizeBudget(overrides.budget);
  return {
    allowedOrigins: Array.from(
      new Set((overrides.allowedOrigins || []).map((origin) => normalizeOrigin(origin))),
    ),
    authorizedGrants: [...(overrides.authorizedGrants || [])],
    deniedPaths: [...(overrides.deniedPaths || ["/__admin", "/api/"])],
    networkDeniedPaths: [...(overrides.networkDeniedPaths || ["/__admin"])],
    networkWriteRules: normalizeWriteRules(overrides.networkWriteRules),
    budget,
  };
}

function parseHttpUrl(raw) {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  return url;
}

export function originAllowed(policy, raw) {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  return policy.allowedOrigins.includes(url.origin);
}

function matchesPrefix(pathname, prefixes) {
  return prefixes.some(
    (prefix) =>
      pathname === prefix || pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
  );
}

function pathDenied(policy, url) {
  return matchesPrefix(url.pathname, policy.deniedPaths || []);
}

export function networkAllowed(policy, raw, method = "GET", { granted = false } = {}) {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  if (!policy.allowedOrigins.includes(url.origin)) return false;
  if (matchesPrefix(url.pathname, policy.networkDeniedPaths || ["/__admin"])) return false;
  const normalized = typeof method === "string" && method.trim() !== "" ? method.toUpperCase() : null;
  if (!normalized) return false;
  if (SAFE_NETWORK_METHODS.has(normalized)) return true;
  if (granted === true) return true;
  const rules = policy.networkWriteRules || [];
  return rules.some((rule) => rule.method === normalized && rule.path === url.pathname);
}

export function checkBudget(policy, usage = {}, kind = "action", action = null) {
  const budget = policy.budget || DEFAULT_BUDGET;
  if (Number(usage.elapsedMs || 0) >= budget.maxDurationMs) {
    return denied("DURATION_EXCEEDED", "超过执行时长预算", STOP_REASONS.BUDGET_EXHAUSTED);
  }
  if (kind === "model" && Number(usage.modelCalls || 0) >= budget.maxModelCalls) {
    return denied("MODEL_CALLS_EXCEEDED", "超过模型调用预算", STOP_REASONS.BUDGET_EXHAUSTED);
  }
  if (kind === "action" && (!action || action.type !== "finish") && Number(usage.steps || 0) >= budget.maxSteps) {
    return denied("STEPS_EXCEEDED", "超过动作步数预算", STOP_REASONS.BUDGET_EXHAUSTED);
  }
  return { allowed: true };
}

export function authorizeAction(policy, usage, action) {
  if (!action || typeof action !== "object" || typeof action.type !== "string") {
    return denied("INVALID_ACTION", "动作格式无效");
  }
  const budget = checkBudget(policy, usage, "action", action);
  if (!budget.allowed) return budget;
  if (action.type === "navigate") {
    const url = parseHttpUrl(action.url);
    if (!url) return denied("INVALID_URL", "跳转地址不是有效的 http/https 地址");
    if (!policy.allowedOrigins.includes(url.origin)) {
      return denied("OUT_OF_SCOPE_ORIGIN", `目标来源不在授权范围: ${url.origin}`);
    }
    if (pathDenied(policy, url)) {
      return denied("DENIED_PATH", `目标路径不在授权范围: ${url.pathname}`);
    }
    return { allowed: true };
  }
  if (action.type === "click") {
    if (action.grant !== undefined) {
      if (!policy.authorizedGrants.includes(action.grant)) {
        return denied("GRANT_NOT_AUTHORIZED", "脚本授权不包含该动作");
      }
    }
    if (action.href) {
      const url = parseHttpUrl(action.href);
      if (!url) return denied("DISALLOWED_LINK", "链接协议或地址不被允许");
      if (action.sensitive && action.grant === undefined) {
        return denied("SENSITIVE_ACTION_DENIED", "敏感链接需要明确的脚本授权");
      }
      if (!policy.allowedOrigins.includes(url.origin)) {
        return denied("OUT_OF_SCOPE_ORIGIN", `链接来源不在授权范围: ${url.origin}`);
      }
      if (pathDenied(policy, url)) {
        return denied("DENIED_PATH", `链接路径不在授权范围: ${url.pathname}`);
      }
      return { allowed: true };
    }
    if (action.sensitive && action.grant === undefined) {
      return denied("SENSITIVE_ACTION_DENIED", "敏感操作需要明确的脚本授权");
    }
    if (!action.viewSafe && action.grant === undefined) {
      return denied("UNCLASSIFIED_CONTROL_DENIED", "未授权的页面操作默认拒绝");
    }
    return { allowed: true };
  }
  if (action.type === "fill" || action.type === "submit") {
    if (action.grant === undefined) {
      return denied("SENSITIVE_ACTION_DENIED", "输入与提交需要明确的脚本授权");
    }
    if (!policy.authorizedGrants.includes(action.grant)) {
      return denied("GRANT_NOT_AUTHORIZED", "脚本授权不包含该动作");
    }
    return { allowed: true };
  }
  if (action.type === "finish") {
    return { allowed: true };
  }
  return denied("INVALID_ACTION", `未知动作类型: ${action.type}`);
}
