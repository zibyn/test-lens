// Action authorization and budget policy. Pure functions only: no I/O, clock or browser.
import net from "node:net";
export const STOP_REASONS = Object.freeze({
  GOAL_REACHED: "GOAL_REACHED",
  GOAL_NOT_REACHED: "GOAL_NOT_REACHED",
  AUTHORIZATION_DENIED: "AUTHORIZATION_DENIED",
  BUDGET_EXHAUSTED: "BUDGET_EXHAUSTED",
  MODEL_UNAVAILABLE: "MODEL_UNAVAILABLE",
  MODEL_ERROR: "MODEL_ERROR",
  EVIDENCE_SOURCE_UNAVAILABLE: "EVIDENCE_SOURCE_UNAVAILABLE",
  CANCELLED: "CANCELLED",
  LOGIN_REQUIRED: "LOGIN_REQUIRED",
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

export function pageOriginAllowed(policy, raw) {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  const origins = policy.pageOrigins || policy.allowedOrigins || [];
  return origins.includes(url.origin);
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

export function loginRequestAllowed(policy, raw, method = "GET") {
  const login = policy.login;
  if (!login) return false;
  const url = parseHttpUrl(raw);
  if (!url) return false;
  const origins = login.allowed_origins?.length ? login.allowed_origins : policy.allowedOrigins;
  if (!origins.includes(url.origin)) return false;
  if (matchesPrefix(url.pathname, policy.networkDeniedPaths || ["/__admin"])) return false;
  const normalized = typeof method === "string" && method.trim() !== "" ? method.toUpperCase() : null;
  if (!normalized) return false;
  if (SAFE_NETWORK_METHODS.has(normalized)) return true;
  return (login.allowed_requests || []).some(
    (rule) => rule.method === normalized && loginPathMatches(url.pathname, [rule.path]),
  );
}

function loginPathMatches(pathname, rules) {
  for (const rule of rules || []) {
    if (rule === pathname) return true;
    if (rule.endsWith("/*") && (pathname === rule.slice(0, -2) || pathname.startsWith(rule.slice(0, -1)))) {
      return true;
    }
  }
  return false;
}

export function loginPathAllowed(policy, pathname) {
  return loginPathMatches(pathname, policy.login?.page_paths || []);
}

export function networkAllowed(
  policy,
  raw,
  method = "GET",
  { granted = false, login = false } = {},
) {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  if (policy.allowAllNetwork === true) return true;
  if (!policy.allowedOrigins.includes(url.origin)) return false;
  if (matchesPrefix(url.pathname, policy.networkDeniedPaths || ["/__admin"])) return false;
  const normalized = typeof method === "string" && method.trim() !== "" ? method.toUpperCase() : null;
  if (!normalized) return false;
  if (SAFE_NETWORK_METHODS.has(normalized)) return true;
  if (login === true && loginRequestAllowed(policy, raw, normalized)) return true;
  if (granted === true && login !== true) return true;
  const rules = policy.networkWriteRules || [];
  return rules.some((rule) => rule.method === normalized && rule.path === url.pathname);
}

export function pageAllowed(policy, raw) {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  if (Array.isArray(policy.pageOrigins)) {
    if (!policy.pageOrigins.includes(url.origin)) return false;
    return !matchesPrefix(url.pathname, policy.deniedPaths || []);
  }
  return networkAllowed(policy, raw, "GET");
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
    if (policy.allowAllNetwork !== true) {
      if (!policy.allowedOrigins.includes(url.origin)) {
        return denied("OUT_OF_SCOPE_ORIGIN", `目标来源不在授权范围: ${url.origin}`);
      }
      if (pathDenied(policy, url)) {
        return denied("DENIED_PATH", `目标路径不在授权范围: ${url.pathname}`);
      }
    }
    return { allowed: true };
  }
  if (action.type === "click") {
    if (action.grant !== undefined) {
      if (!policy.authorizedGrants.includes(action.grant)) {
        return denied("GRANT_NOT_AUTHORIZED", "脚本授权不包含该动作");
      }
    }
    if (policy.allowAllNetwork === true) return { allowed: true };
    if (action.href) {
      const url = parseHttpUrl(action.href);
      if (!url) return denied("DISALLOWED_LINK", "链接协议或地址不被允许");
      if (action.sensitive && action.grant === undefined) {
        return denied("SENSITIVE_ACTION_DENIED", "敏感链接需要明确的脚本授权");
      }
      if (policy.allowAllNetwork !== true) {
        if (!policy.allowedOrigins.includes(url.origin)) {
          return denied("OUT_OF_SCOPE_ORIGIN", `链接来源不在授权范围: ${url.origin}`);
        }
        if (pathDenied(policy, url)) {
          return denied("DENIED_PATH", `链接路径不在授权范围: ${url.pathname}`);
        }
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
  if (
    action.type === "fill" ||
    action.type === "press" ||
    action.type === "submit" ||
    action.type === "select" ||
    action.type === "check" ||
    action.type === "hover" ||
    action.type === "wait"
  ) {
    if (policy.allowAllNetwork === true) return { allowed: true };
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

const HOSTED_POLICY_KEYS = new Set([
  "entry_url",
  "entryUrl",
  "allowed_origins",
  "allowedOrigins",
  "dependency_origins",
  "dependencyOrigins",
  "denied_paths",
  "deniedPaths",
  "capture",
  "login",
  "reset_url",
  "resetUrl",
  "cleanup_url",
  "cleanupUrl",
]);

function normalizeHostedHooks(raw, allowedOrigins) {
  const resetRaw = raw.reset_url ?? raw.resetUrl;
  const cleanupRaw = raw.cleanup_url ?? raw.cleanupUrl;
  if (resetRaw === undefined && cleanupRaw === undefined) {
    return { resetUrl: null, cleanupUrl: null };
  }
  if (typeof resetRaw !== "string" || typeof cleanupRaw !== "string") {
    throw new Error("重置与清理钩子必须同时提供 reset_url 和 cleanup_url");
  }
  const reset = parseHttpUrl(resetRaw);
  const cleanup = parseHttpUrl(cleanupRaw);
  if (!reset || !cleanup) {
    throw new Error("重置与清理钩子必须是有效的 http/https 授权地址且不能包含账号密码");
  }
  if (!allowedOrigins.includes(reset.origin) || !allowedOrigins.includes(cleanup.origin)) {
    throw new Error("重置与清理钩子来源必须在站点授权来源内");
  }
  return { resetUrl: reset.href, cleanupUrl: cleanup.href };
}

function normalizeSelectorList(raw, label, maxItems = 20) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw new Error(`${label} 必须是不超过 ${maxItems} 项的数组`);
  }
  return raw.map((item) => {
    if (
      typeof item !== "string" ||
      item.trim().length === 0 ||
      item.length > 300 ||
      hasControlChars(item)
    ) {
      throw new Error(`${label} 包含无效的 CSS 选择器`);
    }
    return item.trim();
  });
}

function normalizeCapturePolicy(raw) {
  if (raw === undefined || raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("采集范围配置必须是对象");
  }
  const keys = new Set([
    "region",
    "mask_selectors",
    "maskSelectors",
    "sensitive_page_selectors",
    "sensitivePageSelectors",
  ]);
  for (const key of Object.keys(raw)) {
    if (!keys.has(key)) throw new Error(`采集范围配置包含未知字段: ${key}`);
  }
  const region = raw.region;
  if (
    typeof region !== "string" ||
    region.trim().length === 0 ||
    region.length > 300 ||
    hasControlChars(region)
  ) {
    throw new Error("采集范围配置必须包含有效的可采集区域选择器");
  }
  return {
    region: region.trim(),
    mask_selectors: normalizeSelectorList(raw.mask_selectors ?? raw.maskSelectors, "mask_selectors"),
    sensitive_page_selectors: normalizeSelectorList(
      raw.sensitive_page_selectors ?? raw.sensitivePageSelectors,
      "sensitive_page_selectors",
    ),
  };
}

export const HOSTED_ROLES = new Set([
  "button",
  "link",
  "summary",
  "checkbox",
  "radio",
  "tab",
  "menuitem",
  "textbox",
  "searchbox",
  "combobox",
]);
export const TESTID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const MAX_FILL_VALUE_LENGTH = 1000;
export const MAX_OPTION_TEXT_LENGTH = 200;
const PRESS_MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta"]);
const PRESS_KEYS = new Set([
  "Enter",
  "Tab",
  "Escape",
  "Backspace",
  "Delete",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "Space",
  "PageUp",
  "PageDown",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

export function validHostedKey(key) {
  if (typeof key !== "string" || key.length === 0 || key.length > 32) return false;
  if (hasControlChars(key) || /\s/.test(key)) return false;
  const parts = key.split("+");
  if (parts.length > 4) return false;
  const main = parts[parts.length - 1];
  if (
    !PRESS_KEYS.has(main) &&
    !(main.length === 1 && /^[A-Za-z0-9]$/.test(main))
  ) {
    return false;
  }
  const modifiers = new Set();
  for (const part of parts.slice(0, -1)) {
    if (!PRESS_MODIFIERS.has(part) || modifiers.has(part)) return false;
    modifiers.add(part);
  }
  return true;
}

function normalizeOriginList(raw, label) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error(`${label} 必须是数组`);
  return raw.map((origin) => {
    if (typeof origin !== "string") throw new Error(`${label} 必须是字符串`);
    return normalizeOrigin(origin);
  });
}

function normalizePathList(raw, fallback) {
  if (raw === undefined) return [...fallback];
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || !item.startsWith("/"))) {
    throw new Error("denied_paths 必须是以 / 开头的路径数组");
  }
  return [...raw];
}

const LOGIN_POLICY_KEYS = new Set([
  "page_paths",
  "pagePaths",
  "page_selectors",
  "pageSelectors",
  "allowed_origins",
  "allowedOrigins",
  "allowed_requests",
  "allowedRequests",
  "identity",
  "auto",
]);

function normalizeLoginPathList(raw, label, fallback = []) {
  if (raw === undefined || raw === null) return [...fallback];
  if (!Array.isArray(raw) || raw.length > 20) {
    throw new Error(`${label} 必须是不超过 20 项的数组`);
  }
  return raw.map((item) => {
    if (
      typeof item !== "string" ||
      !item.startsWith("/") ||
      item.length > 2048 ||
      item.includes("\\") ||
      hasControlChars(item)
    ) {
      throw new Error(`${label} 包含无效路径`);
    }
    if (item !== "/*" && !item.endsWith("/*") && item.includes("*")) {
      throw new Error(`${label} 路径只支持精确路径或 /* 前缀`);
    }
    return item;
  });
}

function normalizeLoginRequests(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 20) {
    throw new Error("登录允许请求必须是不超过 20 项的数组");
  }
  return raw.map((rule) => {
    if (
      !rule ||
      typeof rule !== "object" ||
      Array.isArray(rule) ||
      Object.keys(rule).sort().join(",") !== "method,path"
    ) {
      throw new Error("登录允许请求项必须包含 method 与 path");
    }
    if (typeof rule.method !== "string" || !/^[A-Za-z]{1,10}$/.test(rule.method)) {
      throw new Error("登录允许请求的方法无效");
    }
    const method = rule.method.toUpperCase();
    if (typeof rule.path !== "string" || !rule.path.startsWith("/") || rule.path.length > 2048) {
      throw new Error("登录允许请求的路径无效");
    }
    if (hasControlChars(rule.path) || rule.path.includes("\\")) {
      throw new Error("登录允许请求的路径无效");
    }
    return { method, path: rule.path };
  });
}

function normalizeLoginIdentity(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("登录身份核验配置必须是对象");
  }
  const allowed = new Set([
    "account_selector",
    "accountSelector",
    "account",
    "workspace_selector",
    "workspaceSelector",
    "workspace",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new Error(`登录身份核验配置包含未知字段: ${key}`);
  }
  const selector = (value, label) => {
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value.length > 300 ||
      hasControlChars(value)
    ) {
      throw new Error(`${label} 必须是有效的 CSS 选择器`);
    }
    return value.trim();
  };
  const text = (value, label, max) => {
    if (typeof value !== "string" || value.trim().length === 0 || value.length > max) {
      throw new Error(`${label} 无效`);
    }
    return value.trim();
  };
  const accountSelector = selector(
    raw.account_selector ?? raw.accountSelector,
    "account_selector",
  );
  const account = text(raw.account, "account", 200);
  const workspaceSelectorRaw = raw.workspace_selector ?? raw.workspaceSelector ?? null;
  const workspaceRaw = raw.workspace ?? null;
  const hasWorkspace = workspaceSelectorRaw !== null || workspaceRaw !== null;
  if (!hasWorkspace) {
    return { account_selector: accountSelector, account, workspace_selector: null, workspace: null };
  }
  return {
    account_selector: accountSelector,
    account,
    workspace_selector: selector(workspaceSelectorRaw, "workspace_selector"),
    workspace: text(raw.workspace, "workspace", 200),
  };
}

function normalizeLoginAuto(raw) {
  if (raw === undefined || raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("自动登录策略必须是对象");
  }
  const keys = new Set([
    "credential_ref",
    "credentialRef",
    "username_selector",
    "usernameSelector",
    "password_selector",
    "passwordSelector",
    "submit_selector",
    "submitSelector",
    "success_path",
    "successPath",
    "timeout_ms",
    "timeoutMs",
  ]);
  for (const key of Object.keys(raw)) {
    if (!keys.has(key)) throw new Error(`自动登录策略包含未知字段: ${key}`);
  }
  const selector = (value, label) => {
    if (
      typeof value !== "string" ||
      value.trim().length === 0 ||
      value.length > 300 ||
      hasControlChars(value)
    ) {
      throw new Error(`${label} 必须是有效的 CSS 选择器`);
    }
    return value.trim();
  };
  const credentialRef = raw.credential_ref ?? raw.credentialRef;
  if (
    typeof credentialRef !== "string" ||
    !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(credentialRef.trim())
  ) {
    throw new Error("自动登录凭据引用无效");
  }
  const successRaw = raw.success_path ?? raw.successPath ?? null;
  let successPath = null;
  if (successRaw !== null) {
    if (
      typeof successRaw !== "string" ||
      !successRaw.trim().startsWith("/") ||
      successRaw.trim().startsWith("//") ||
      successRaw.trim().length > 2048 ||
      successRaw.includes("\\") ||
      hasControlChars(successRaw)
    ) {
      throw new Error("自动登录成功路径无效");
    }
    successPath = successRaw.trim();
  }
  const timeoutRaw = raw.timeout_ms ?? raw.timeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeoutRaw) || timeoutRaw < 1_000 || timeoutRaw > 60_000) {
    throw new Error("自动登录超时时间无效");
  }
  return {
    credential_ref: credentialRef.trim(),
    username_selector: selector(
      raw.username_selector ?? raw.usernameSelector,
      "username_selector",
    ),
    password_selector: selector(
      raw.password_selector ?? raw.passwordSelector,
      "password_selector",
    ),
    submit_selector: selector(raw.submit_selector ?? raw.submitSelector, "submit_selector"),
    success_path: successPath,
    timeout_ms: timeoutRaw,
  };
}

function normalizeLoginPolicy(raw, allowedOrigins) {
  if (raw === undefined || raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("登录策略必须是对象");
  }
  for (const key of Object.keys(raw)) {
    if (!LOGIN_POLICY_KEYS.has(key)) throw new Error(`登录策略包含未知字段: ${key}`);
  }
  const pagePaths = normalizeLoginPathList(raw.page_paths ?? raw.pagePaths, "page_paths");
  const pageSelectors = normalizeSelectorList(
    raw.page_selectors ?? raw.pageSelectors,
    "page_selectors",
  );
  if (pagePaths.length === 0 && pageSelectors.length === 0) {
    throw new Error("登录策略必须配置登录页路径或页面选择器");
  }
  const allowedRaw = normalizeOriginList(
    raw.allowed_origins ?? raw.allowedOrigins,
    "allowed_origins",
  );
  const loginOrigins = Array.from(new Set(allowedRaw.length > 0 ? allowedRaw : allowedOrigins));
  for (const origin of loginOrigins) {
    if (!allowedOrigins.includes(origin)) {
      throw new Error("登录策略来源必须在站点授权来源内");
    }
  }
  return {
    page_paths: pagePaths,
    page_selectors: pageSelectors,
    allowed_origins: loginOrigins,
    allowed_requests: normalizeLoginRequests(raw.allowed_requests ?? raw.allowedRequests),
    identity: normalizeLoginIdentity(raw.identity),
    auto: normalizeLoginAuto(raw.auto),
  };
}

export const LOGIN_KEYS = new Set([
  "Enter",
  "Tab",
  "Backspace",
  "Delete",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "Space",
]);

export function validateLoginInput(input, viewport) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, detail: "输入格式无效" };
  }
  const width = viewport?.width;
  const height = viewport?.height;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return { ok: false, detail: "视口无效" };
  }
  const keys = Object.keys(input).sort();
  const validPoint = (x, y) =>
    Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < width && y < height;
  if (input.kind === "click") {
    if (keys.join(",") !== "kind,x,y" || !validPoint(input.x, input.y)) {
      return { ok: false, detail: "点击坐标无效" };
    }
    return { ok: true, input: { kind: "click", x: input.x, y: input.y } };
  }
  if (input.kind === "scroll") {
    if (
      keys.join(",") !== "delta_y,kind,x,y" ||
      !validPoint(input.x, input.y) ||
      !Number.isInteger(input.delta_y) ||
      Math.abs(input.delta_y) > 4000
    ) {
      return { ok: false, detail: "滚动输入无效" };
    }
    return {
      ok: true,
      input: { kind: "scroll", x: input.x, y: input.y, delta_y: input.delta_y },
    };
  }
  if (input.kind === "key") {
    if (keys.join(",") !== "key,kind" || typeof input.key !== "string") {
      return { ok: false, detail: "按键输入无效" };
    }
    if (LOGIN_KEYS.has(input.key)) {
      return { ok: true, input: { kind: "key", key: input.key } };
    }
    if (input.key.length === 1 && !hasControlChars(input.key)) {
      return { ok: true, input: { kind: "key", key: input.key } };
    }
    return { ok: false, detail: "按键不受支持" };
  }
  if (input.kind === "text") {
    if (keys.join(",") !== "kind,text" || typeof input.text !== "string") {
      return { ok: false, detail: "文字输入无效" };
    }
    if (input.text.length === 0 || input.text.length > 256 || hasControlChars(input.text)) {
      return { ok: false, detail: "文字输入无效" };
    }
    return { ok: true, input: { kind: "text", text: input.text } };
  }
  return { ok: false, detail: "输入类型不受支持" };
}

export function normalizeHostedPolicy(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("授权站点策略必须是对象");
  }
  for (const key of Object.keys(raw)) {
    if (!HOSTED_POLICY_KEYS.has(key)) throw new Error(`授权站点策略包含未知字段: ${key}`);
  }
  const entryRaw = raw.entry_url ?? raw.entryUrl;
  if (typeof entryRaw !== "string" || entryRaw.trim() === "") {
    throw new Error("授权站点缺少入口地址");
  }
  const entry = parseHttpUrl(entryRaw);
  if (!entry) throw new Error("站点入口必须是有效的 http/https 授权地址");
  const entryOrigin = entry.origin;
  const hasAllowed = raw.allowed_origins !== undefined || raw.allowedOrigins !== undefined;
  const allowedRaw = normalizeOriginList(
    raw.allowed_origins ?? raw.allowedOrigins,
    "allowed_origins",
  );
  if (hasAllowed && !allowedRaw.includes(entryOrigin)) {
    throw new Error("站点策略 allowed_origins 必须包含入口来源");
  }
  const dependency = normalizeOriginList(
    raw.dependency_origins ?? raw.dependencyOrigins,
    "dependency_origins",
  );
  const siteOrigins = Array.from(new Set([entryOrigin, ...allowedRaw]));
  const allowedOrigins = Array.from(new Set([...siteOrigins, ...dependency]));
  const deniedPaths = normalizePathList(raw.denied_paths ?? raw.deniedPaths, ["/__admin", "/api/"]);
  const capture = normalizeCapturePolicy(raw.capture);
  const login = normalizeLoginPolicy(raw.login, allowedOrigins);
  const hooks = normalizeHostedHooks(raw, siteOrigins);
  return {
    entryUrl: entry.href,
    entryOrigin,
    entryPath: entry.pathname || "/",
    allowedOrigins,
    pageOrigins: Array.from(new Set(siteOrigins)),
    dependencyOrigins: Array.from(new Set(dependency)),
    allowAllNetwork: true,
    deniedPaths,
    networkDeniedPaths: ["/__admin"],
    networkWriteRules: [],
    capture,
    login,
    ...hooks,
    budget: { maxSteps: 1000, maxModelCalls: 0, maxDurationMs: 24 * 60 * 60 * 1000 },
  };
}

function invalidAction(detail) {
  return { ok: false, code: "INVALID_ACTION", detail };
}

function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

function validTargetText(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 120 &&
    !hasControlChars(value)
  );
}

export function validateHostedTarget(target) {
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return { ok: false, detail: "动作目标必须是对象" };
  }
  const keys = Object.keys(target);
  const hasNth = keys.includes("nth");
  const baseKeys = keys.filter((key) => key !== "nth").sort();
  let normalized;
  if (baseKeys.length === 1 && baseKeys[0] === "testid") {
    if (typeof target.testid !== "string" || !TESTID_PATTERN.test(target.testid)) {
      return { ok: false, detail: "目标测试标识无效" };
    }
    normalized = { testid: target.testid };
  } else if (baseKeys.length === 2 && baseKeys[0] === "name" && baseKeys[1] === "role") {
    if (typeof target.role !== "string" || !HOSTED_ROLES.has(target.role)) {
      return { ok: false, detail: "目标控件角色不受支持" };
    }
    if (
      typeof target.name !== "string" ||
      target.name.trim().length === 0 ||
      target.name.length > 120 ||
      hasControlChars(target.name)
    ) {
      return { ok: false, detail: "目标控件名称无效" };
    }
    normalized = { role: target.role, name: target.name };
  } else if (baseKeys.length === 1 && baseKeys[0] === "label") {
    if (!validTargetText(target.label)) return { ok: false, detail: "目标标签无效" };
    normalized = { label: target.label };
  } else if (baseKeys.length === 1 && baseKeys[0] === "placeholder") {
    if (!validTargetText(target.placeholder)) return { ok: false, detail: "目标占位符无效" };
    normalized = { placeholder: target.placeholder };
  } else {
    return { ok: false, detail: "目标必须是测试标识、角色加名称、标签或占位符" };
  }
  if (hasNth) {
    if (!Number.isSafeInteger(target.nth) || target.nth < 0 || target.nth > 9999) {
      return { ok: false, detail: "目标可视匹配序号无效" };
    }
    normalized.nth = target.nth;
  }
  return { ok: true, target: normalized };
}

export function validateHostedAction(action) {
  if (!action || typeof action !== "object" || Array.isArray(action)) {
    return invalidAction("动作必须是对象");
  }
  if (typeof action.type !== "string") return invalidAction("缺少动作类型");
  if (action.type === "open") {
    const keys = Object.keys(action);
    if (keys.length !== 2 || !keys.includes("path")) {
      return invalidAction("打开动作只接受 path");
    }
    const path = action.path;
    if (
      typeof path !== "string" ||
      path.length === 0 ||
      path.length > 2048 ||
      !path.startsWith("/") ||
      path.startsWith("//") ||
      path.includes("\\") ||
      hasControlChars(path)
    ) {
      return invalidAction("打开路径必须是站内绝对路径");
    }
    return { ok: true, action: { type: "open", path } };
  }
  if (action.type === "click" || action.type === "read") {
    const keys = Object.keys(action).sort();
    if (keys.length !== 2 || keys[0] !== "target" || keys[1] !== "type") {
      return invalidAction(`${action.type} 动作只接受 type 与 target`);
    }
    const checked = validateHostedTarget(action.target);
    if (!checked.ok) return invalidAction(checked.detail);
    return { ok: true, action: { type: action.type, target: checked.target } };
  }
  if (action.type === "fill") {
    const keys = Object.keys(action).sort();
    if (
      keys.length !== 3 ||
      keys[0] !== "target" ||
      keys[1] !== "type" ||
      keys[2] !== "value"
    ) {
      return invalidAction("填写动作只接受 type、target 与 value");
    }
    const checked = validateHostedTarget(action.target);
    if (!checked.ok) return invalidAction(checked.detail);
    if (
      typeof action.value !== "string" ||
      action.value.length > MAX_FILL_VALUE_LENGTH ||
      hasControlChars(action.value)
    ) {
      return invalidAction("填写值无效或超出长度上限");
    }
    return {
      ok: true,
      action: { type: "fill", target: checked.target, value: action.value },
    };
  }
  if (action.type === "select") {
    const keys = Object.keys(action).sort();
    const valueMode = keys.join(",") === "target,type,value";
    const labelMode = keys.join(",") === "label,target,type";
    if (!valueMode && !labelMode) {
      return invalidAction("选择动作只接受 type、target 与 value 或 label 之一");
    }
    const checked = validateHostedTarget(action.target);
    if (!checked.ok) return invalidAction(checked.detail);
    const option = valueMode ? action.value : action.label;
    if (
      typeof option !== "string" ||
      (labelMode && option.trim().length === 0) ||
      option.length === 0 ||
      option.length > MAX_OPTION_TEXT_LENGTH ||
      hasControlChars(option)
    ) {
      return invalidAction("选择项无效或超出长度上限");
    }
    return {
      ok: true,
      action: valueMode
        ? { type: "select", target: checked.target, value: option }
        : { type: "select", target: checked.target, label: option },
    };
  }
  if (action.type === "check") {
    const keys = Object.keys(action).sort();
    if (keys.join(",") !== "checked,target,type") {
      return invalidAction("勾选动作只接受 type、target 与 checked");
    }
    const checked = validateHostedTarget(action.target);
    if (!checked.ok) return invalidAction(checked.detail);
    if (typeof action.checked !== "boolean") {
      return invalidAction("勾选状态必须是布尔值");
    }
    return {
      ok: true,
      action: { type: "check", target: checked.target, checked: action.checked },
    };
  }
  if (action.type === "hover") {
    const keys = Object.keys(action).sort();
    if (keys.join(",") !== "target,type") {
      return invalidAction("悬停动作只接受 type 与 target");
    }
    const checked = validateHostedTarget(action.target);
    if (!checked.ok) return invalidAction(checked.detail);
    return { ok: true, action: { type: "hover", target: checked.target } };
  }
  if (action.type === "wait") {
    const keys = Object.keys(action).sort();
    if (keys.join(",") === "path,type") {
      const path = action.path;
      if (
        typeof path !== "string" ||
        path.length === 0 ||
        path.length > 2048 ||
        !path.startsWith("/") ||
        path.startsWith("//") ||
        path.includes("\\") ||
        hasControlChars(path)
      ) {
        return invalidAction("等待路径必须是站内绝对路径");
      }
      return { ok: true, action: { type: "wait", path } };
    }
    if (keys.join(",") === "target,type") {
      const checked = validateHostedTarget(action.target);
      if (!checked.ok) return invalidAction(checked.detail);
      return { ok: true, action: { type: "wait", target: checked.target } };
    }
    return invalidAction("等待动作只接受 type 与 target 或 path 之一");
  }
  if (action.type === "press") {
    const keys = Object.keys(action).sort();
    if (keys.length !== 2 || keys[0] !== "key" || keys[1] !== "type") {
      return invalidAction("按键动作只接受 type 与 key");
    }
    if (!validHostedKey(action.key)) {
      return invalidAction("按键必须是支持的固定键名或组合键");
    }
    return { ok: true, action: { type: "press", key: action.key } };
  }
  return invalidAction(`托管模式不接受动作类型: ${action.type}`);
}

export function resolvedAddressAllowed(address) {
  if (typeof address !== "string" || address.length === 0) return false;
  const cleaned = address.split("%")[0].toLowerCase();
  const family = net.isIP(cleaned);
  if (family === 4) {
    const parts = cleaned.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0) return false;
    if (a === 169 && b === 254) return false;
    if (a >= 224) return false;
    return true;
  }
  if (family === 6) {
    if (cleaned.startsWith("::ffff:")) {
      const mapped = cleaned.slice("::ffff:".length);
      if (net.isIP(mapped) === 4) return resolvedAddressAllowed(mapped);
    }
    if (cleaned === "::") return false;
    if (cleaned.startsWith("fe80:") || cleaned.startsWith("fe80")) return false;
    if (cleaned.startsWith("fec0:") || cleaned.startsWith("fec0")) return false;
    if (cleaned.startsWith("ff")) return false;
    return true;
  }
  return false;
}
