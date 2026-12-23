// Isolated Playwright browser sessions: network allowlist, snapshots and bounded actions.
import { accessSync, constants, existsSync, mkdirSync, readdirSync } from "node:fs";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { chromium } from "playwright";

import {
  missingScreenshot,
  packageScreenshot,
  redactText,
  sanitizeUrlForEvidence,
} from "./evidence.js";
import {
  authorizeAction,
  HOSTED_ROLES,
  loginPathAllowed,
  networkAllowed,
  pageAllowed,
  pageOriginAllowed,
  resolvedAddressAllowed,
  STOP_REASONS,
  TESTID_PATTERN,
  validateHostedTarget,
} from "./policy.js";

const require = createRequire(import.meta.url);
export const PLAYWRIGHT_VERSION = require("playwright/package.json").version;

const ALLOWED_DATA_SCHEMES = new Set(["data:", "blob:", "about:"]);
const MAX_SESSION_OPERATIONS = 2000;

export function recordSessionOperation(session, entry) {
  if (!session || !Array.isArray(session.operations)) return;
  if (session.operations.length >= MAX_SESSION_OPERATIONS) return;
  session.operations.push({
    seq: session.operations.length + 1,
    at: Date.now(),
    ...entry,
  });
}

function isExecutable(filePath) {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveChromeExecutable(env = process.env) {
  const configured = env.TEST_LENS_CHROMIUM_EXECUTABLE;
  if (configured) return isExecutable(configured) ? configured : null;
  const cacheRoot = path.join(os.homedir(), ".cache", "ms-playwright");
  if (existsSync(cacheRoot)) {
    const dirs = readdirSync(cacheRoot)
      .filter((name) => /^chromium-\d+$/.test(name))
      .sort((a, b) => Number(b.split("-")[1]) - Number(a.split("-")[1]));
    for (const dir of dirs) {
      for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) {
        const candidate = path.join(cacheRoot, dir, sub);
        if (isExecutable(candidate)) return candidate;
      }
    }
  }
  for (const candidate of ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"]) {
    if (isExecutable(candidate)) return candidate;
  }
  return null;
}

const COMMON_LAUNCH_ARGS = [
  "--disable-dev-shm-usage",
  "--disable-background-networking",
  "--disable-component-update",
  "--disable-sync",
  "--disable-default-apps",
  "--disable-domain-reliability",
  "--disable-client-side-phishing-detection",
  "--no-first-run",
  "--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter,Translate,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,PrivacySandboxSettings4",
];

export function resolveHostedChromiumExecutable() {
  const candidate = chromium.executablePath();
  return isExecutable(candidate) ? candidate : null;
}

export async function launchChromium({ env = process.env, hosted = false, sessionDir = null } = {}) {
  if (hosted) {
    // Hosted sessions must use the Chromium paired with the lockfile Playwright
    // and keep the Chromium sandbox enabled. Never inherit the CLI --no-sandbox.
    const executablePath = resolveHostedChromiumExecutable();
    if (!executablePath) {
      throw new Error("缺少与已锁定 Playwright 版本配套的 Chromium，托管浏览器不可用");
    }
    const options = {
      headless: true,
      chromiumSandbox: true,
      executablePath,
      args: [...COMMON_LAUNCH_ARGS],
    };
    if (sessionDir) {
      const configDir = path.join(sessionDir, "config");
      const cacheDir = path.join(sessionDir, "cache");
      mkdirSync(configDir, { recursive: true });
      mkdirSync(cacheDir, { recursive: true });
      options.env = {
        ...env,
        HOME: sessionDir,
        XDG_CONFIG_HOME: configDir,
        XDG_CACHE_HOME: cacheDir,
      };
    }
    const browser = await chromium.launch(options);
    return { browser, executablePath, sandboxed: true };
  }
  const executablePath = resolveChromeExecutable(env);
  const options = {
    headless: true,
    args: ["--no-sandbox", ...COMMON_LAUNCH_ARGS],
  };
  if (executablePath) options.executablePath = executablePath;
  const browser = await chromium.launch(options);
  return { browser, executablePath: executablePath || "(playwright default)", sandboxed: false };
}

export function executorInfo(browser) {
  return {
    name: "playwright",
    version: `playwright ${PLAYWRIGHT_VERSION}`,
    browser_version: `chromium ${browser ? browser.version() : "unknown"}`,
    display: `playwright ${PLAYWRIGHT_VERSION} / chromium ${browser ? browser.version() : "unknown"}`,
  };
}

function stripBrackets(hostname) {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function originHostPort(origin) {
  const url = new URL(origin);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return { hostname: stripBrackets(url.hostname), port, protocol: url.protocol };
}

function connectAllowed(policy, hostname, port) {
  const host = stripBrackets(hostname);
  return policy.allowedOrigins.some((origin) => {
    const allowed = originHostPort(origin);
    return allowed.hostname === host && allowed.port === port;
  });
}

async function resolveTargetAddress(hostname, port, { allowAll = false } = {}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("目标端口无效");
  }
  const host = stripBrackets(hostname);
  if (net.isIP(host)) {
    if (!allowAll && !resolvedAddressAllowed(host)) {
      throw new Error("目标地址被隔离策略禁止");
    }
    return { address: host, family: net.isIP(host) };
  }
  let results;
  try {
    results = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error("目标域名解析失败");
  }
  for (const item of results) {
    if (allowAll || resolvedAddressAllowed(item.address)) {
      return { address: item.address, family: item.family };
    }
  }
  throw new Error("目标解析地址被隔离策略禁止");
}

function createAllowlistProxy(policy, violations, pageRequestOrigins, networkState, hosted = false) {
  const sockets = new Set();
  const recordBlocked = (url, method, resourceType, force = false) => {
    let origin = null;
    try {
      origin = new URL(url).origin;
    } catch {
      origin = null;
    }
    // Chromium background traffic (not initiated by the page) is blocked
    // silently; only page-initiated requests are reported as violations.
    if (!force && origin && pageRequestOrigins && !pageRequestOrigins.has(origin)) return;
    violations.push({
      url: sanitizeUrlForEvidence(url),
      method,
      resource_type: resourceType,
    });
  };
  const upstreamHeaders = (target, headers) => {
    const result = { ...headers, host: target.host };
    delete result["proxy-connection"];
    return result;
  };
  const handleHttp = async (req, res) => {
    let parsed = null;
    try {
      parsed = new URL(req.url || "", "http://127.0.0.1");
    } catch {
      parsed = null;
    }
    const method = req.method || "GET";
    if (
      !parsed ||
      (policy.allowAllNetwork !== true &&
        !networkAllowed(policy, parsed.href, method, {
          granted: Boolean(networkState?.writeGrantActive),
          login: Boolean(networkState?.loginActive),
        }))
    ) {
      recordBlocked(parsed ? parsed.href : "[invalid-url]", method, "proxy");
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("blocked by Test Lens network policy");
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      recordBlocked(parsed.href, method, "proxy");
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("blocked by Test Lens network policy");
      return;
    }
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    let resolved;
    try {
      resolved = await resolveTargetAddress(parsed.hostname, port, {
        allowAll: policy.allowAllNetwork === true,
      });
    } catch {
      recordBlocked(parsed.href, method, "proxy-address");
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("blocked by Test Lens network policy");
      return;
    }
    const client = parsed.protocol === "https:" ? https : http;
    const upstreamOptions = {
      hostname: resolved.address,
      family: resolved.family,
      port,
      path: `${parsed.pathname}${parsed.search}`,
      method,
      headers: upstreamHeaders(parsed, req.headers),
    };
    if (parsed.protocol === "https:") {
      upstreamOptions.servername = stripBrackets(parsed.hostname);
    }
    const upstream = client.request(upstreamOptions, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });
    upstream.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, {
          "Content-Type": "text/plain; charset=utf-8",
          "X-Test-Lens-Upstream-Error": "1",
        });
      }
      res.end("upstream error");
    });
    req.pipe(upstream);
  };
  const server = http.createServer((req, res) => {
    handleHttp(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("upstream error");
    });
  });
  server.on("connect", async (req, clientSocket, head) => {
    const hostHeader = String(req.url || "");
    let hostname = hostHeader;
    let port = 443;
    if (hostHeader.startsWith("[")) {
      const end = hostHeader.indexOf("]");
      if (end > 0) {
        hostname = hostHeader.slice(1, end);
        if (hostHeader[end + 1] === ":") port = Number(hostHeader.slice(end + 2));
      }
    } else {
      const colon = hostHeader.lastIndexOf(":");
      if (colon > 0) {
        hostname = hostHeader.slice(0, colon);
        port = Number(hostHeader.slice(colon + 1));
      }
    }
    if (
      !Number.isInteger(port) ||
      (policy.allowAllNetwork !== true && !connectAllowed(policy, hostname, port))
    ) {
      recordBlocked(`https://${stripBrackets(hostname)}:${port}/`, "CONNECT", "proxy-connect");
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    let resolved;
    try {
      resolved = await resolveTargetAddress(hostname, port, {
        allowAll: policy.allowAllNetwork === true,
      });
    } catch {
      recordBlocked(`https://${stripBrackets(hostname)}:${port}/`, "CONNECT", "proxy-connect");
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect({ host: resolved.address, family: resolved.family, port }, () => {
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
    sockets.add(clientSocket);
    sockets.add(upstream);
    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
    };
    clientSocket.on("close", cleanup);
    upstream.on("close", cleanup);
  });
  server.on("upgrade", async (req, clientSocket, head) => {
    let target = null;
    try {
      const raw = String(req.url || "");
      if (/^https?:\/\//i.test(raw)) target = new URL(raw);
      else if (/^wss?:\/\//i.test(raw)) {
        const converted = raw.replace(/^ws/i, "http");
        target = new URL(converted);
      } else {
        const host = req.headers.host || "";
        const scheme = req.socket.encrypted ? "https:" : "http:";
        target = new URL(raw, `${scheme}//${host}`);
      }
    } catch {
      target = null;
    }
    const method = req.method || "GET";
    if (
      !target ||
      (policy.allowAllNetwork !== true &&
        !networkAllowed(policy, target.href, "GET", { granted: false }))
    ) {
      recordBlocked(target ? target.href : "[invalid-url]", "WEBSOCKET", "websocket", true);
      clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const port = target.port ? Number(target.port) : target.protocol === "https:" ? 443 : 80;
    let resolved;
    try {
      resolved = await resolveTargetAddress(target.hostname, port, {
        allowAll: policy.allowAllNetwork === true,
      });
    } catch {
      recordBlocked(target.href, "WEBSOCKET", "websocket", true);
      clientSocket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const requestLines = [`${method} ${target.pathname}${target.search} HTTP/1.1`];
    for (const [key, value] of Object.entries(req.headers)) {
      if (key === "proxy-connection") continue;
      const values = Array.isArray(value) ? value : [value];
      for (const item of values) {
        requestLines.push(`${key === "host" ? "Host" : key}: ${key === "host" ? target.host : item}`);
      }
    }
    const connectOptions = { host: resolved.address, family: resolved.family, port };
    if (target.protocol === "https:") connectOptions.servername = stripBrackets(target.hostname);
    const upstream = target.protocol === "https:" ? tls.connect(connectOptions) : net.connect(connectOptions);
    upstream.on(target.protocol === "https:" ? "secureConnect" : "connect", () => {
      upstream.write(`${requestLines.join("\r\n")}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
    });
    upstream.on("error", () => clientSocket.destroy());
    clientSocket.on("error", () => upstream.destroy());
    sockets.add(clientSocket);
    sockets.add(upstream);
    const cleanup = () => {
      sockets.delete(clientSocket);
      sockets.delete(upstream);
    };
    clientSocket.on("close", cleanup);
    upstream.on("close", cleanup);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : null;
      if (!port) {
        reject(new Error("无法启动浏览器隔离代理"));
        return;
      }
      resolve({
        port,
        close() {
          return new Promise((closeResolve) => {
            for (const socket of sockets) socket.destroy();
            server.close(() => closeResolve());
          });
        },
      });
    });
  });
}

export async function createIsolatedSession(
  browser,
  policy,
  { viewport = { width: 1280, height: 720 }, hosted = false } = {},
) {
  const violations = [];
  const pageRequestOrigins = new Set();
  const networkState = { writeGrantActive: false, loginActive: false };
  const proxy = await createAllowlistProxy(policy, violations, pageRequestOrigins, networkState, hosted);
  const context = await browser.newContext({
    viewport,
    locale: "zh-CN",
    serviceWorkers: "block",
    acceptDownloads: false,
    proxy: { server: `http://127.0.0.1:${proxy.port}` },
  });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const url = request.url();
    let scheme = "";
    try {
      scheme = new URL(url).protocol;
    } catch {
      scheme = "";
    }
    if (ALLOWED_DATA_SCHEMES.has(scheme)) {
      await route.continue().catch(() => {});
      return;
    }
    if (
      networkAllowed(policy, url, request.method(), {
        granted: networkState.writeGrantActive,
        login: networkState.loginActive,
      })
    ) {
      await route.continue().catch(() => {});
      return;
    }
    violations.push({
      url: sanitizeUrlForEvidence(url),
      method: request.method(),
      resource_type: request.resourceType(),
    });
    await route.abort("blockedbyclient").catch(() => {});
  });
  const session = {
    context,
    page: null,
    violations,
    proxy,
    networkState,
    handledViolations: 0,
    hosted,
    operations: [],
  };
  context.on("request", (request) => {
    try {
      pageRequestOrigins.add(new URL(request.url()).origin);
    } catch {
      // ignore non-http request urls
    }
    let frameUrl = "";
    try {
      frameUrl = sanitizeUrlForEvidence(request.frame()?.url() || "");
    } catch {
      frameUrl = "";
    }
    recordSessionOperation(session, {
      kind: "request",
      method: request.method(),
      url: sanitizeUrlForEvidence(request.url()),
      resource_type: request.resourceType(),
      frame_url: frameUrl,
    });
  });
  context.on("response", (response) => {
    const request = response.request();
    recordSessionOperation(session, {
      kind: "response",
      method: request.method(),
      url: sanitizeUrlForEvidence(response.url()),
      status: response.status(),
      resource_type: request.resourceType(),
    });
  });
  context.on("requestfailed", (request) => {
    recordSessionOperation(session, {
      kind: "request_failed",
      method: request.method(),
      url: sanitizeUrlForEvidence(request.url()),
      resource_type: request.resourceType(),
      error: redactText(request.failure()?.errorText || "", 200),
    });
  });
  if (typeof context.routeWebSocket === "function") {
    await context.routeWebSocket("**/*", (webSocket) => {
      const url = webSocket.url();
      let allowed = false;
      try {
        const converted = url.replace(/^ws:/i, "http:").replace(/^wss:/i, "https:");
        allowed = networkAllowed(policy, converted, "GET", { granted: false });
      } catch {
        allowed = false;
      }
      recordSessionOperation(session, {
        kind: allowed ? "websocket" : "request_failed",
        url: sanitizeUrlForEvidence(url),
        ...(allowed ? {} : { error: "blocked by Test Lens network policy" }),
      });
      if (!allowed) {
        violations.push({
          url: sanitizeUrlForEvidence(url),
          method: "WEBSOCKET",
          resource_type: "websocket",
        });
        webSocket.close({ code: 1008, reason: "blocked by Test Lens network policy" }).catch(() => {});
        return;
      }
      webSocket.connectToServer();
    });
  }
  if (!hosted) {
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
  }
  const page = await context.newPage();
  session.page = page;
  page.on("framenavigated", (frame) => {
    if (frame !== page.mainFrame()) return;
    recordSessionOperation(session, {
      kind: "navigation",
      url: sanitizeUrlForEvidence(frame.url()),
    });
  });
  page.on("pageerror", (error) => {
    recordSessionOperation(session, {
      kind: "page_error",
      message: redactText(error?.message || String(error), 300),
    });
  });
  context.on("page", (popup) => {
    if (popup === page) return;
    violations.push({
      url: sanitizeUrlForEvidence(popup.url()),
      method: "POPUP",
      resource_type: "popup",
    });
    popup.close().catch(() => {});
  });
  return session;
}

export async function stopSession(session, tracePath = null) {
  if (!session.hosted) {
    try {
      if (tracePath) await session.context.tracing.stop({ path: tracePath });
      else await session.context.tracing.stop();
    } catch {
      // tracing stop failure must not hide the browser result
    }
  }
  await session.context.close().catch(() => {});
  if (session.proxy) await session.proxy.close().catch(() => {});
}

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:"]);

function classifyControl(element) {
  const tag = element.tag;
  const typeAttr = (element.type_attr || "").toLowerCase();
  const inputType = (element.input_type || "").toLowerCase();
  const markedSensitive = element.policy === "sensitive" || element.sensitive_attr === true;
  const submitControl =
    (tag === "button" && (typeAttr === "submit" || (typeAttr === "" && element.in_form))) ||
    (tag === "input" && (inputType === "submit" || inputType === "image"));
  if (markedSensitive || submitControl) return { sensitive: true, viewSafe: false };
  let viewSafe = false;
  if (tag === "a" && element.href) {
    try {
      viewSafe = SAFE_LINK_PROTOCOLS.has(new URL(element.href).protocol);
    } catch {
      viewSafe = false;
    }
  } else if (tag === "summary") {
    viewSafe = true;
  } else if (tag === "button") {
    viewSafe = typeAttr !== "submit" && typeAttr !== "reset";
  } else if (tag === "input" && ["button", "checkbox", "radio"].includes(inputType)) {
    viewSafe = true;
  }
  return { sensitive: false, viewSafe };
}

const HOSTED_LOGIN_PATH_PATTERN = /(^|\/)(login|signin|sign-in|auth)(\/|$)/i;

export async function pageSensitivity(page) {
  let current = "";
  try {
    current = page.url();
  } catch {
    current = "";
  }
  let pathname = "/";
  try {
    pathname = current ? new URL(current).pathname || "/" : "/";
  } catch {
    pathname = "/";
  }
  let hasPassword = false;
  let uncertain = false;
  try {
    hasPassword = await page.evaluate(() => {
      const visible = (el) => {
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return false;
        if (Number(style.opacity) === 0) return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      return Array.from(
        document.querySelectorAll('input[type="password"], input[autocomplete="current-password"]'),
      ).some(visible);
    });
  } catch {
    uncertain = true;
  }
  if (hasPassword || HOSTED_LOGIN_PATH_PATTERN.test(pathname)) {
    return { sensitive: true, code: "SENSITIVE_PAGE", reason: "疑似登录或敏感页面" };
  }
  return { sensitive: false, uncertain };
}

export async function snapshotPage(page) {
  const raw = await page.evaluate(() => {
    document.querySelectorAll("[data-testlens-id]").forEach((el) => {
      el.removeAttribute("data-testlens-id");
    });
    const selector =
      'a[href], button, input, select, textarea, summary, [role="button"], [data-testid]';
    const nodes = Array.from(document.querySelectorAll(selector));
    const elements = [];
    let counter = 0;
    for (const el of nodes) {
      if (elements.length >= 80) break;
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      if (rect.width <= 0 || rect.height <= 0) continue;
      if (style.display === "none" || style.visibility === "hidden") continue;
      if (el.closest("[hidden]")) continue;
      const disabled = Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true";
      counter += 1;
      const id = `e${counter}`;
      el.setAttribute("data-testlens-id", id);
      const tag = el.tagName.toLowerCase();
      const inputType =
        tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : null;
      let label = el.getAttribute("aria-label") || "";
      if (!label) {
        if (tag === "input" && ["submit", "button", "reset"].includes(inputType)) {
          label = el.value || "";
        } else if (tag === "input" || tag === "textarea" || tag === "select") {
          label =
            el.getAttribute("placeholder") ||
            el.getAttribute("name") ||
            inputType ||
            "";
        } else {
          label = (el.innerText || el.textContent || "").trim();
        }
      }
      label = label.replace(/\s+/g, " ").trim().slice(0, 120);
      let href = null;
      const rawHref = el.getAttribute("href");
      if (rawHref) {
        try {
          href = new URL(rawHref, location.href).href;
        } catch {
          href = rawHref;
        }
      }
      elements.push({
        id,
        tag,
        input_type: inputType,
        label,
        href,
        disabled,
        policy: el.dataset.policy || null,
        sensitive_attr: el.hasAttribute("data-sensitive"),
        type_attr: el.getAttribute("type"),
        in_form: Boolean(el.form),
        testid: el.dataset.testid || null,
      });
    }
    return {
      url: location.href,
      origin: location.origin,
      path: location.pathname,
      title: document.title || "",
      text: document.body ? document.body.innerText || "" : "",
      elements,
    };
  });

  const elements = raw.elements.map((element, index) => {
    let hrefPath = null;
    if (element.href) {
      try {
        const parsed = new URL(element.href);
        hrefPath = `${parsed.pathname}${parsed.search ? "?[redacted]" : ""}`;
      } catch {
        hrefPath = null;
      }
    }
    const classification = classifyControl(element);
    let role = null;
    if (element.tag === "a" && element.href) role = "link";
    else if (element.tag === "button") role = "button";
    else if (element.tag === "summary") role = "summary";
    else if (element.tag === "input" && element.input_type === "checkbox") role = "checkbox";
    else if (element.tag === "input" && element.input_type === "radio") role = "radio";
    return {
      index,
      selector: `[data-testlens-id="${element.id}"]`,
      tag: element.tag,
      role,
      input_type: element.input_type,
      label: element.label,
      href: element.href,
      href_path: hrefPath,
      disabled: element.disabled,
      policy: element.policy,
      testid: element.testid,
      viewSafe: classification.viewSafe,
      sensitive: classification.sensitive,
    };
  });

  return {
    url: raw.url,
    path: raw.path,
    title: raw.title,
    text: raw.text,
    elements,
    forModel: {
      url_path: raw.path,
      title: redactText(raw.title, 200),
      text: redactText(raw.text, 2400),
      elements: elements.map((element) => ({
        index: element.index,
        tag: element.tag,
        type: element.input_type,
        label: redactText(element.label, 120),
        href_path: element.href_path,
        disabled: element.disabled,
      })),
    },
  };
}

export function takeSessionViolation(session) {
  if (!session || !Array.isArray(session.violations)) return null;
  const handled = Number.isInteger(session.handledViolations) ? session.handledViolations : 0;
  if (session.violations.length <= handled) return null;
  const first = session.violations[handled];
  session.handledViolations = session.violations.length;
  return {
    ok: false,
    stop_reason: STOP_REASONS.AUTHORIZATION_DENIED,
    code: "NETWORK_OUT_OF_SCOPE",
    detail: `浏览器请求被隔离策略阻止: ${first.method} ${first.url} (${first.resource_type})`,
  };
}

export async function executeAction(session, policy, usage, action) {
  const pendingViolation = takeSessionViolation(session);
  if (pendingViolation) return { ...pendingViolation, durationMs: 0 };
  const decision = authorizeAction(policy, usage, action);
  if (!decision.allowed) {
    return {
      ok: false,
      stop_reason: decision.stop_reason,
      code: decision.code,
      detail: decision.detail,
      durationMs: 0,
    };
  }
  const page = session.page;
  const started = performance.now();
  const grantActive =
    (action.type === "click" || action.type === "submit") &&
    typeof action.grant === "string" &&
    policy.authorizedGrants.includes(action.grant);
  if (grantActive && session.networkState) session.networkState.writeGrantActive = true;
  try {
    if (action.type === "navigate") {
      const response = await page.goto(action.url, {
        waitUntil: "domcontentloaded",
        timeout: 15_000,
      });
      if (response && response.headers()["x-test-lens-upstream-error"] === "1") {
        throw new Error("目标站点不可达");
      }
    } else if (action.type === "click" || action.type === "submit") {
      const locator = page.locator(action.selector).first();
      await locator.waitFor({ state: "visible", timeout: 5_000 });
      await locator.click({ timeout: 5_000 });
      if (action.waitForSelector) {
        await page
          .locator(action.waitForSelector)
          .first()
          .waitFor({ state: "visible", timeout: 6_000 });
      }
      if (action.waitForUrl) {
        await page.waitForURL((url) => url.href.includes(action.waitForUrl), { timeout: 6_000 });
      }
      if (action.waitForLoadState !== false) {
        await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => {});
      }
    } else if (action.type === "fill") {
      const locator = page.locator(action.selector).first();
      await locator.waitFor({ state: "visible", timeout: 5_000 });
      await locator.fill(String(action.value ?? ""), { timeout: 5_000 });
      if (action.waitForSelector) {
        await page
          .locator(action.waitForSelector)
          .first()
          .waitFor({ state: "visible", timeout: 6_000 });
      }
    } else if (action.type === "press") {
      const navigation = page
        .waitForEvent("framenavigated", { timeout: 2_000 })
        .then(() => true)
        .catch(() => false);
      await page.keyboard.press(action.key, { timeout: 5_000 });
      await Promise.race([navigation, new Promise((resolve) => setTimeout(resolve, 300))]);
      if (action.waitForLoadState !== false) {
        await page.waitForLoadState("domcontentloaded", { timeout: 3_000 }).catch(() => {});
      }
    } else if (action.type === "select") {
      const locator = page.locator(action.selector).first();
      await locator.waitFor({ state: "visible", timeout: 5_000 });
      const option =
        action.optionLabel !== undefined
          ? { label: String(action.optionLabel) }
          : { value: String(action.value ?? "") };
      await locator.selectOption(option, { timeout: 5_000 });
    } else if (action.type === "check") {
      const locator = page.locator(action.selector).first();
      await locator.waitFor({ state: "visible", timeout: 5_000 });
      if (action.checked === true) await locator.check({ timeout: 5_000 });
      else await locator.uncheck({ timeout: 5_000 });
    } else if (action.type === "hover") {
      const locator = page.locator(action.selector).first();
      await locator.waitFor({ state: "visible", timeout: 5_000 });
      await locator.hover({ timeout: 5_000 });
    } else if (action.type === "wait") {
      if (typeof action.path === "string") {
        const expected = new URL(action.path, `${policy.entryOrigin || "http://localhost"}/`);
        await page.waitForURL(
          (url) => {
            if (policy.entryOrigin && url.origin !== policy.entryOrigin) return false;
            if (url.pathname !== expected.pathname) return false;
            return expected.search ? url.search === expected.search : true;
          },
          { timeout: 5_000 },
        );
      } else {
        await page
          .locator(action.selector)
          .first()
          .waitFor({ state: "visible", timeout: 5_000 });
      }
    } else if (action.type === "finish") {
      // no browser action
    } else {
      return {
        ok: false,
        stop_reason: STOP_REASONS.AUTHORIZATION_DENIED,
        code: "INVALID_ACTION",
        detail: `未知动作类型: ${action.type}`,
        durationMs: 0,
      };
    }
  } catch (error) {
    const durationMs = performance.now() - started;
    const networkStop = takeSessionViolation(session);
    if (networkStop) return { ...networkStop, durationMs };
    const waitTimeout =
      action.type === "wait" &&
      (error?.name === "TimeoutError" || /Timeout \d+ms exceeded/i.test(error?.message || ""));
    return {
      ok: false,
      stop_reason: STOP_REASONS.EXECUTION_ERROR,
      code: waitTimeout ? "WAIT_TIMEOUT" : "ACTION_FAILED",
      detail: redactText(error.message || String(error), 300),
      durationMs,
    };
  } finally {
    if (grantActive && session.networkState) session.networkState.writeGrantActive = false;
  }

  const durationMs = performance.now() - started;
  const networkStop = takeSessionViolation(session);
  if (networkStop) return { ...networkStop, durationMs };
  const currentUrl = page.url();
  if (currentUrl && currentUrl !== "about:blank" && !pageAllowed(policy, currentUrl)) {
    return {
      ok: false,
      stop_reason: STOP_REASONS.AUTHORIZATION_DENIED,
      code: pageOriginAllowed(policy, currentUrl) ? "DENIED_PATH" : "OUT_OF_SCOPE_ORIGIN",
      detail: `浏览器最终地址不在授权范围: ${sanitizeUrlForEvidence(currentUrl)}`,
      durationMs,
    };
  }
  if (action.type !== "finish") usage.steps = Number(usage.steps || 0) + 1;
  return {
    ok: true,
    durationMs,
    url: currentUrl ? sanitizeUrlForEvidence(currentUrl) : null,
  };
}

function hostedEntryPathAllowed(entryPath, pathname) {
  const entry = entryPath || "/";
  if (entry === "/") return true;
  if (entry.endsWith("/")) return pathname.startsWith(entry);
  return pathname === entry || pathname.startsWith(`${entry}/`);
}

export function hostedOpenUrl(policy, rawPath) {
  if (!policy || !policy.entryOrigin || typeof rawPath !== "string") return null;
  let url;
  try {
    url = new URL(rawPath, `${policy.entryOrigin}/`);
  } catch {
    return null;
  }
  if (url.origin !== policy.entryOrigin) return null;
  if (!hostedEntryPathAllowed(policy.entryPath, url.pathname)) return null;
  return url.href;
}

async function visibleHostedMatches(locator) {
  let count = 0;
  try {
    count = await locator.count();
  } catch {
    return [];
  }
  const visible = [];
  for (let index = 0; index < count; index += 1) {
    const candidate = locator.nth(index);
    if (await candidate.isVisible().catch(() => false)) visible.push(candidate);
  }
  return visible;
}

function hostedTargetLocator(page, target) {
  if (target.testid) return page.getByTestId(target.testid);
  if (target.role) return page.getByRole(target.role, { name: target.name, exact: true });
  if (target.label) return page.getByLabel(target.label, { exact: true });
  if (target.placeholder) return page.getByPlaceholder(target.placeholder, { exact: true });
  const error = new Error("目标定位方式无效");
  error.code = "TARGET_NOT_FOUND";
  throw error;
}

async function locateHostedTarget(page, target, { waitForVisible = false } = {}) {
  const locator = hostedTargetLocator(page, target);
  const deadline = Date.now() + 5000;
  const ready = (matches) => {
    if (matches.length === 0) return false;
    if (waitForVisible && Number.isInteger(target.nth)) return matches.length > target.nth;
    return true;
  };
  let visible = [];
  for (;;) {
    visible = await visibleHostedMatches(locator);
    if (ready(visible) || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  if (waitForVisible && !ready(visible)) {
    const error = new Error("等待目标可见超时");
    error.code = "WAIT_TIMEOUT";
    throw error;
  }
  if (visible.length === 0) {
    const error = new Error("未找到可见的目标控件");
    error.code = "TARGET_NOT_FOUND";
    throw error;
  }
  if (Number.isInteger(target.nth)) {
    if (target.nth >= visible.length) {
      const error = new Error("目标匹配序号超出可见控件数量");
      error.code = "TARGET_NOT_FOUND";
      throw error;
    }
    return visible[target.nth];
  }
  if (visible.length > 1) {
    const error = new Error(`匹配到 ${visible.length} 个可见控件，定位不唯一`);
    error.code = "TARGET_AMBIGUOUS";
    throw error;
  }
  return visible[0];
}

async function describeHostedElement(locator) {
  return locator.evaluate((el) => {
    const tag = el.tagName.toLowerCase();
    const inputType = tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : null;
    let href = null;
    const rawHref = el.getAttribute("href");
    if (rawHref) {
      try {
        href = new URL(rawHref, location.href).href;
      } catch {
        href = rawHref;
      }
    }
    const label = (el.getAttribute("aria-label") || el.innerText || el.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    return {
      tag,
      input_type: inputType,
      label,
      href,
      policy: el.dataset.policy || null,
      sensitive_attr: el.hasAttribute("data-sensitive"),
      type_attr: el.getAttribute("type"),
      in_form: Boolean(el.form),
    };
  });
}

// Executes structured hosted actions. The server resolves the target control,
// reclassifies it from the live DOM and enforces policy.
const LOGIN_PATH_PATTERN = /(^|\/)(login|signin|sign-in|auth)(\/|$)/i;

export async function hostedPageSensitivity(page, policy) {
  const current = page.url();
  if (!current || current === "about:blank" || !pageAllowed(policy, current)) {
    return { allowed: false, sensitive: false, pathname: null, uncertain: false, login: false };
  }
  let pageState;
  try {
    pageState = await page.evaluate(
      ({ sensitiveSelectors, loginSelectors }) => {
        const visible = (el) => {
          const style = window.getComputedStyle(el);
          if (style.display === "none" || style.visibility === "hidden") return false;
          if (Number(style.opacity) === 0) return false;
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };
        const hasPassword = Array.from(document.querySelectorAll('input[type="password"]')).some(
          visible,
        );
        const hasConfigured = sensitiveSelectors.some((selector) =>
          Array.from(document.querySelectorAll(selector)).some(visible),
        );
        const hasLoginSelector = loginSelectors.some((selector) =>
          Array.from(document.querySelectorAll(selector)).some(visible),
        );
        return { pathname: location.pathname, hasPassword, hasConfigured, hasLoginSelector };
      },
      {
        sensitiveSelectors: policy?.capture?.sensitive_page_selectors || [],
        loginSelectors: policy?.login?.page_selectors || [],
      },
    );
  } catch {
    return {
      allowed: true,
      sensitive: false,
      pathname: null,
      uncertain: true,
      login: false,
    };
  }
  let pathname = pageState.pathname || "/";
  try {
    pathname = new URL(current).pathname || "/";
  } catch {
    return { allowed: false, sensitive: false, pathname: null, uncertain: false, login: false };
  }
  const loginMatch =
    Boolean(policy?.login) &&
    (pageState.hasLoginSelector || loginPathAllowed(policy, pathname));
  if (loginMatch) {
    return {
      allowed: true,
      sensitive: true,
      pathname,
      uncertain: false,
      login: true,
      code: "LOGIN_REQUIRED",
      reason: "需要手动登录，未保存页面内容或截图",
    };
  }
  if (pageState.hasPassword || pageState.hasConfigured || LOGIN_PATH_PATTERN.test(pathname)) {
    return {
      allowed: true,
      sensitive: true,
      pathname,
      uncertain: false,
      login: false,
      code: "SENSITIVE_PAGE",
      reason: "疑似登录或敏感页面，未保存截图",
    };
  }
  return { allowed: true, sensitive: false, pathname, uncertain: false, login: false };
}

export async function snapshotHostedPage(page, policy) {
  const current = page.url();
  if (!current || current === "about:blank") {
    return { ok: false, code: "NOT_OPENED", reason: "页面尚未打开" };
  }
  if (!pageAllowed(policy, current)) {
    return {
      ok: false,
      code: pageOriginAllowed(policy, current) ? "DENIED_PATH" : "OUT_OF_SCOPE_ORIGIN",
      reason: `当前页面不在授权范围: ${sanitizeUrlForEvidence(current)}`,
    };
  }
  const sensitivity = await hostedPageSensitivity(page, policy);
  if (!sensitivity.allowed) {
    return { ok: false, code: "PAGE_NOT_ALLOWED", reason: "当前页面不在授权采集范围" };
  }
  if (sensitivity.sensitive) {
    return {
      ok: true,
      sensitive: true,
      login_required: sensitivity.login === true,
      code: sensitivity.login ? "LOGIN_REQUIRED" : "SENSITIVE_PAGE",
      reason: sensitivity.login
        ? "需要手动登录，未采集页面内容"
        : "疑似登录或敏感页面，未采集页面内容",
    };
  }
  let raw;
  try {
    raw = await page.evaluate(() => {
      document.querySelectorAll("[data-testlens-snap-id]").forEach((el) => {
        el.removeAttribute("data-testlens-snap-id");
      });
      const selector =
        'a[href], button, input, select, textarea, summary, [role="button"], [role="link"], [role="menuitem"], [role="tab"], [role="checkbox"], [role="radio"], [role="textbox"], [role="searchbox"], [role="combobox"], [contenteditable]:not([contenteditable="false"]), [data-testid]';
      const nodes = Array.from(document.querySelectorAll(selector));
      const positioned = [];
      for (let index = 0; index < nodes.length && positioned.length < 400; index += 1) {
        const node = nodes[index];
        const rect = node.getBoundingClientRect();
        const style = window.getComputedStyle(node);
        if (rect.width <= 0 || rect.height <= 0) continue;
        if (style.display === "none" || style.visibility === "hidden") continue;
        if (node.closest("[hidden]")) continue;
        // Radix/ARIA 模态层会把背景内容标记为 aria-hidden；快照不能把这些
        // 不可交互的控件交给模型，否则定位会 TARGET_NOT_FOUND。
        if (node.closest('[aria-hidden="true"], [inert]')) continue;
        positioned.push({
          el: node,
          index,
          inViewport:
            rect.bottom > 0 &&
            rect.top < window.innerHeight &&
            rect.right > 0 &&
            rect.left < window.innerWidth,
        });
      }
      // 优先保留当前可见视口内的控件，避免长侧栏挤掉主体区域的操作控件。
      const chosen = [
        ...positioned.filter((item) => item.inViewport),
        ...positioned.filter((item) => !item.inViewport),
      ]
        .slice(0, 80)
        .sort((left, right) => left.index - right.index);
      const elements = [];
      for (const { el } of chosen) {
        const snapId = `s${elements.length}`;
        el.setAttribute("data-testlens-snap-id", snapId);
        const tag = el.tagName.toLowerCase();
        const inputType =
          tag === "input" ? (el.getAttribute("type") || "text").toLowerCase() : null;
        const labelTexts = el.labels
          ? Array.from(el.labels)
              .map((item) => (item.innerText || item.textContent || "").trim())
              .filter(Boolean)
          : [];
        let label =
          el.getAttribute("aria-label") || el.getAttribute("title") || labelTexts.join(" ");
        if (!label) {
          if (tag === "input" && ["submit", "button", "reset"].includes(inputType)) {
            label = el.value || "";
          } else if (!["input", "textarea", "select"].includes(tag)) {
            label = (el.innerText || el.textContent || "").trim();
          }
        }
        label = label.replace(/\s+/g, " ").trim().slice(0, 120);
        const placeholder = (el.getAttribute("placeholder") || "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 120);
        let href = null;
        const rawHref = el.getAttribute("href");
        if (rawHref) {
          try {
            href = new URL(rawHref, location.href).href;
          } catch {
            href = rawHref;
          }
        }
        let checked = null;
        if (tag === "input" && (inputType === "checkbox" || inputType === "radio")) {
          checked = Boolean(el.checked);
        } else if (["checkbox", "radio"].includes(el.getAttribute("role"))) {
          checked = el.getAttribute("aria-checked") === "true";
        }
        let hasValue = null;
        if (tag === "input" || tag === "textarea") {
          hasValue = Boolean(el.value && el.value.length > 0);
        } else if (el.isContentEditable) {
          hasValue = Boolean((el.innerText || el.textContent || "").trim());
        }
        const options =
          tag === "select"
            ? Array.from(el.options)
                .slice(0, 20)
                .map((option) => ({
                  value: option.value,
                  label: option.textContent || "",
                }))
            : null;
        elements.push({
          snapId,
          tag,
          role: el.getAttribute("role"),
          type_attr: el.getAttribute("type"),
          input_type: inputType,
          label,
          placeholder,
          href,
          disabled: Boolean(el.disabled) || el.getAttribute("aria-disabled") === "true",
          readonly: Boolean(el.readOnly) || el.getAttribute("aria-readonly") === "true",
          checked,
          has_value: hasValue,
          options,
          policy: el.dataset.policy || null,
          sensitive_attr: el.hasAttribute("data-sensitive"),
          in_form: Boolean(el.form),
          testid: el.dataset.testid || el.getAttribute("data-testid") || null,
        });
      }
      return {
        path: location.pathname,
        title: document.title || "",
        text: document.body ? document.body.innerText || "" : "",
        elements,
      };
    });
  } catch {
    return { ok: false, code: "SNAPSHOT_FAILED", reason: "无法读取页面内容" };
  }
  const candidates = [];
  for (const element of raw.elements) {
    let hrefPath = null;
    if (element.href) {
      try {
        const parsed = new URL(element.href);
        hrefPath = `${parsed.pathname}${parsed.search ? "?[redacted]" : ""}`;
      } catch {
        hrefPath = null;
      }
    }
    let role = element.role && HOSTED_ROLES.has(element.role) ? element.role : null;
    if (!role) {
      if (element.tag === "a" && element.href) role = "link";
      else if (element.tag === "button") role = "button";
      else if (element.tag === "summary") role = "summary";
      else if (element.tag === "input" && element.input_type === "checkbox") role = "checkbox";
      else if (element.tag === "input" && element.input_type === "radio") role = "radio";
      else if (
        element.tag === "textarea" ||
        (element.tag === "input" &&
          ["text", "email", "tel", "url"].includes(element.input_type))
      ) {
        role = "textbox";
      } else if (element.tag === "input" && element.input_type === "search") {
        role = "searchbox";
      }
    }
    let target = null;
    if (typeof element.testid === "string" && TESTID_PATTERN.test(element.testid)) {
      target = { testid: element.testid };
    } else if (role && element.label) {
      const checked = validateHostedTarget({ role, name: element.label });
      if (checked.ok) target = checked.target;
    }
    if (!target && element.label) {
      const checked = validateHostedTarget({ label: element.label });
      if (checked.ok) target = checked.target;
    }
    if (!target && element.placeholder) {
      const checked = validateHostedTarget({ placeholder: element.placeholder });
      if (checked.ok) target = checked.target;
    }
    if (!target) continue;
    candidates.push({
      element,
      hrefPath,
      baseTarget: target,
      target: { ...target },
      snapId: element.snapId,
      classification: classifyControl(element),
    });
  }
  try {
    const matchesByKey = new Map();
    for (const candidate of candidates) {
      const key = JSON.stringify(candidate.baseTarget);
      if (!matchesByKey.has(key)) {
        let ids = [];
        try {
          const locator = hostedTargetLocator(page, candidate.baseTarget);
          const matches = await visibleHostedMatches(locator);
          for (const match of matches) {
            ids.push(
              await match
                .evaluate((el) => el.getAttribute("data-testlens-snap-id"))
                .catch(() => null),
            );
          }
        } catch {
          ids = [];
        }
        matchesByKey.set(key, ids);
      }
      const visibleIds = matchesByKey.get(key);
      if (visibleIds.length > 1) {
        const ownIndex = visibleIds.indexOf(candidate.snapId);
        if (ownIndex >= 0) candidate.target.nth = ownIndex;
      }
    }
    const elements = [];
    for (const candidate of candidates) {
      const { element, target } = candidate;
      const entry = {
        index: elements.length,
        tag: element.tag,
        type: element.input_type,
        label: redactText(element.label, 120),
        placeholder: redactText(element.placeholder, 120),
        href_path: candidate.hrefPath,
        disabled: element.disabled,
        readonly: element.readonly,
        target,
        view_safe: candidate.classification.viewSafe,
        sensitive: candidate.classification.sensitive,
      };
      if (element.checked !== null && element.checked !== undefined) {
        entry.checked = Boolean(element.checked);
      }
      if (typeof element.has_value === "boolean") {
        entry.has_value = element.has_value;
      }
      if (element.tag === "select" && !candidate.classification.sensitive) {
        entry.options = (Array.isArray(element.options) ? element.options : [])
          .slice(0, 20)
          .map((option) => ({
            value: redactText(String(option.value ?? ""), 120).slice(0, 120),
            label: redactText(String(option.label ?? ""), 120).slice(0, 120),
          }));
      }
      elements.push(entry);
    }
    return {
      ok: true,
      sensitive: false,
      path: raw.path || "/",
      title: redactText(raw.title, 200),
      text: redactText(raw.text, 2400),
      elements,
    };
  } finally {
    await page
      .evaluate(() => {
        document.querySelectorAll("[data-testlens-snap-id]").forEach((el) => {
          el.removeAttribute("data-testlens-snap-id");
        });
      })
      .catch(() => {});
  }
}

const MAX_VIEW_FRAME_BYTES = 512 * 1024;
const VIEW_JPEG_QUALITY = 45;
const LIVE_MASK_COLOR = "#9ca3af";
const VIEW_FRAME_WAIT_MS = 180;
const STATIC_VIEW_WAIT_MS = 80;

async function installLiveMaskInPage({ selector, color }) {
  const KEY = "__testLensLiveMask";
  const prior = window[KEY];
  if (prior && prior.selector === selector) {
    prior.show();
    return true;
  }
  if (prior) prior.dispose();
  try {
    document.querySelectorAll(selector);
  } catch {
    return false;
  }
  const host = document.createElement("test-lens-live-mask");
  host.setAttribute("aria-hidden", "true");
  host.style.cssText =
    "all:initial;position:fixed;inset:0;pointer-events:none;z-index:2147483647;display:block;";
  document.documentElement.appendChild(host);
  const root = host.attachShadow({ mode: "closed" });
  const layer = document.createElement("div");
  layer.style.cssText = "position:fixed;inset:0;overflow:hidden;pointer-events:none;";
  root.appendChild(layer);
  const pool = [];
  let visible = true;
  let raf = 0;
  const setStyle = (element, property, value) => {
    if (element.style[property] !== value) element.style[property] = value;
  };
  const render = () => {
    raf = 0;
    if (!visible) return;
    if (!host.isConnected) document.documentElement.appendChild(host);
    let elements;
    try {
      elements = document.querySelectorAll(selector);
    } catch {
      elements = [];
    }
    let used = 0;
    for (const element of elements) {
      if (element === host) continue;
      let rect;
      try {
        rect = element.getBoundingClientRect();
      } catch {
        continue;
      }
      if (
        rect.width <= 0 ||
        rect.height <= 0 ||
        rect.right <= 0 ||
        rect.bottom <= 0 ||
        rect.left >= window.innerWidth ||
        rect.top >= window.innerHeight
      ) {
        continue;
      }
      let mask = pool[used];
      if (!mask) {
        mask = document.createElement("div");
        mask.style.cssText = `position:fixed;pointer-events:none;background:${color};`;
        layer.appendChild(mask);
        pool.push(mask);
      }
      setStyle(mask, "display", "block");
      setStyle(mask, "left", `${rect.left}px`);
      setStyle(mask, "top", `${rect.top}px`);
      setStyle(mask, "width", `${rect.width}px`);
      setStyle(mask, "height", `${rect.height}px`);
      used += 1;
    }
    for (let index = used; index < pool.length; index += 1) {
      setStyle(pool[index], "display", "none");
    }
    raf = requestAnimationFrame(render);
  };
  const state = {
    selector,
    show() {
      visible = true;
      setStyle(host, "display", "block");
      if (!host.isConnected) document.documentElement.appendChild(host);
      if (!raf) raf = requestAnimationFrame(render);
    },
    hide() {
      visible = false;
      setStyle(host, "display", "none");
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    },
    dispose() {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      host.remove();
      delete window[KEY];
    },
  };
  window[KEY] = state;
  state.show();
  await new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
  return true;
}

async function disposeLiveMaskInPage() {
  const state = window.__testLensLiveMask;
  if (!state) return true;
  state.dispose();
  await new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  });
  return true;
}

function configuredMaskSelector(policy) {
  return ((policy?.capture && policy.capture.mask_selectors) || []).join(", ");
}

// Installs (or refreshes) a fixed, pointer-transparent shadow overlay that
// draws the same solid mask as the screenshot path over configured elements.
export async function showLiveMask(page, policy) {
  const selector = configuredMaskSelector(policy);
  if (!selector) {
    await disposeLiveMask(page);
    return true;
  }
  try {
    return await page.evaluate(installLiveMaskInPage, {
      selector,
      color: LIVE_MASK_COLOR,
    });
  } catch {
    return false;
  }
}

export async function disposeLiveMask(page) {
  try {
    await page.evaluate(disposeLiveMaskInPage);
  } catch {
    // page navigated or closed; the overlay went away with its document
  }
}

// Streams page frames through CDP Page.startScreencast instead of polling
// page.screenshot. Frames are coalesced to the latest unacknowledged image and
// only produced when the page paints.
export async function startLiveFrameSource(page) {
  const cdp = await page.context().newCDPSession(page);
  let latest = null;
  let version = 0;
  let closed = false;
  const waiters = new Set();
  const wakeWaiters = (frame) => {
    for (const waiter of Array.from(waiters)) {
      if (frame && frame.at > waiter.afterMs) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(frame);
      }
    }
  };
  const onNavigated = (frame) => {
    if (frame !== page.mainFrame()) return;
    version += 1;
    latest = null;
    wakeWaiters(null);
  };
  page.on("framenavigated", onNavigated);
  const onFrame = (event) => {
    if (closed) return;
    if (typeof event?.sessionId === "number") {
      cdp.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => {});
    }
    const data = event?.data;
    if (typeof data !== "string" || !data.startsWith("/9j/")) return;
    if (data.length > 1_100_000) return;
    const bytes = Buffer.byteLength(data, "base64");
    if (bytes <= 0 || bytes > MAX_VIEW_FRAME_BYTES) return;
    let viewport = { width: 1280, height: 720 };
    try {
      viewport = page.viewportSize() || viewport;
    } catch {
      // keep default viewport when the page is closing
    }
    latest = {
      data_base64: data,
      bytes,
      viewport,
      at: Date.now(),
      version: ++version,
    };
    wakeWaiters(latest);
  };
  cdp.on("Page.screencastFrame", onFrame);
  let viewport = { width: 1280, height: 720 };
  try {
    viewport = page.viewportSize() || viewport;
  } catch {
    // keep default viewport
  }
  try {
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: VIEW_JPEG_QUALITY,
      maxWidth: viewport.width,
      maxHeight: viewport.height,
      everyNthFrame: 1,
    });
  } catch (error) {
    page.off("framenavigated", onNavigated);
    cdp.off("Page.screencastFrame", onFrame);
    await cdp.detach().catch(() => {});
    throw error;
  }
  return {
    latest: () => latest,
    currentVersion: () => version,
    waitNextAfter(afterMs, timeoutMs) {
      if (closed) return Promise.resolve(null);
      if (latest && latest.at > afterMs) return Promise.resolve(latest);
      if (!(timeoutMs > 0)) return Promise.resolve(null);
      return new Promise((resolve) => {
        const waiter = {
          afterMs,
          resolve,
          timer: setTimeout(() => {
            waiters.delete(waiter);
            resolve(null);
          }, timeoutMs),
        };
        waiters.add(waiter);
      });
    },
    async captureJpeg() {
      if (closed) return null;
      const shotAt = Date.now();
      try {
        const result = await cdp.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: VIEW_JPEG_QUALITY,
          fromSurface: true,
        });
        const data = result?.data;
        if (typeof data !== "string" || !data.startsWith("/9j/")) return null;
        const bytes = Buffer.byteLength(data, "base64");
        if (bytes <= 0 || bytes > MAX_VIEW_FRAME_BYTES) return null;
        // Page.captureScreenshot makes Chromium emit a screencast frame for
        // the same pixels; wait for it so the stream and this fallback frame
        // share one version and a static page settles instead of re-capturing.
        const echo = await this.waitNextAfter(shotAt, 200);
        if (echo) {
          return {
            media_type: "image/jpeg",
            data_base64: echo.data_base64,
            bytes: echo.bytes,
            frame_version: echo.version,
          };
        }
        return {
          media_type: "image/jpeg",
          data_base64: data,
          bytes,
          frame_version: version,
        };
      } catch {
        return null;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      page.off("framenavigated", onNavigated);
      cdp.off("Page.screencastFrame", onFrame);
      for (const waiter of Array.from(waiters)) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(null);
      }
      await cdp.send("Page.stopScreencast").catch(() => {});
      await cdp.detach().catch(() => {});
    },
  };
}

async function captureScreenshotViewFrame(page, policy) {
  const maskSelectors = configuredMaskSelector(policy);
  const options = {
    type: "jpeg",
    quality: VIEW_JPEG_QUALITY,
    fullPage: false,
    animations: "disabled",
    caret: "hide",
    timeout: 1500,
  };
  if (maskSelectors) {
    options.mask = [page.locator(maskSelectors)];
    options.maskColor = LIVE_MASK_COLOR;
  }
  let buffer;
  try {
    buffer = await page.screenshot(options);
  } catch {
    return null;
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_VIEW_FRAME_BYTES) {
    return null;
  }
  return {
    media_type: "image/jpeg",
    data_base64: buffer.toString("base64"),
    bytes: buffer.length,
  };
}

// Captures one transient, masked page frame in memory for read-only live view.
// It evaluates page scope and sensitivity before capturing and again afterwards,
// discarding the frame if the page navigated to or became a sensitive page.
// With a live screencast source, the frame is the next frame painted after the
// first sensitivity check; a single screenshot seeds static pages and covers
// visual changes that happened during the check.
export async function captureViewFrame(page, policy, live = null, previous = null) {
  let viewport;
  try {
    viewport = page.viewportSize() || { width: 1280, height: 720 };
  } catch {
    viewport = { width: 1280, height: 720 };
  }
  let current = "";
  try {
    current = page.url();
  } catch {
    current = "";
  }
  if (!current || current === "about:blank") {
    return { state: "starting", viewport };
  }
  if (!pageAllowed(policy, current)) {
    return { state: "unavailable", viewport };
  }
  if (live) {
    const masked = await showLiveMask(page, policy);
    if (!masked) {
      return { state: "unavailable", viewport };
    }
  }
  let sensitivity;
  try {
    sensitivity = await hostedPageSensitivity(page, policy);
  } catch {
    return { state: "unavailable", viewport };
  }
  if (!sensitivity.allowed || sensitivity.uncertain) {
    return { state: "unavailable", viewport };
  }
  if (sensitivity.sensitive) {
    return { state: "waiting_login", viewport, login_required: sensitivity.login === true };
  }
  let frame;
  if (live) {
    const previousVersion =
      previous && Number.isSafeInteger(previous.version) ? previous.version : null;
    const unchangedBeforeCheck =
      previousVersion !== null && live.currentVersion() === previousVersion;
    const checkDoneAt = Date.now();
    const candidate = await live.waitNextAfter(
      checkDoneAt,
      unchangedBeforeCheck ? STATIC_VIEW_WAIT_MS : VIEW_FRAME_WAIT_MS,
    );
    if (candidate) {
      const identical =
        previous !== null &&
        candidate.bytes === previous.bytes &&
        candidate.data_base64 === previous.data_base64;
      frame = {
        media_type: "image/jpeg",
        data_base64: identical ? previous.data_base64 : candidate.data_base64,
        bytes: identical ? previous.bytes : candidate.bytes,
        frame_version: candidate.version,
        reused: identical,
      };
    } else if (previousVersion !== null && live.currentVersion() === previousVersion) {
      frame = {
        media_type: "image/jpeg",
        data_base64: previous.data_base64,
        bytes: previous.bytes,
        frame_version: previous.version,
        reused: true,
      };
    } else {
      const shot = await live.captureJpeg();
      if (!shot) {
        return { state: "unavailable", viewport };
      }
      frame = {
        ...shot,
        frame_version: Number.isSafeInteger(shot.frame_version)
          ? shot.frame_version
          : live.currentVersion(),
        reused: false,
      };
    }
  } else {
    const shot = await captureScreenshotViewFrame(page, policy);
    if (!shot) {
      return { state: "unavailable", viewport };
    }
    frame = { ...shot, frame_version: null, reused: false };
  }
  let after = "";
  try {
    after = page.url();
  } catch {
    return { state: "unavailable", viewport };
  }
  if (after !== current) {
    return { state: "unavailable", viewport };
  }
  let verified;
  try {
    verified = await hostedPageSensitivity(page, policy);
  } catch {
    return { state: "unavailable", viewport };
  }
  if (!verified.allowed || verified.uncertain) {
    return { state: "unavailable", viewport };
  }
  if (verified.sensitive) {
    return { state: "waiting_login", viewport, login_required: verified.login === true };
  }
  if (!frame.reused) {
    if (
      !Number.isSafeInteger(frame.bytes) ||
      frame.bytes <= 0 ||
      frame.bytes > MAX_VIEW_FRAME_BYTES ||
      !frame.data_base64.startsWith("/9j/")
    ) {
      return { state: "unavailable", viewport };
    }
  }
  return {
    state: "live",
    viewport,
    media_type: frame.media_type,
    data_base64: frame.data_base64,
    bytes: frame.bytes,
    frame_version: frame.frame_version,
    reused: frame.reused,
  };
}

export async function captureHostedScreenshot(page, policy) {
  const current = page.url();
  if (!current || current === "about:blank" || !pageAllowed(policy, current)) {
    return missingScreenshot("PAGE_NOT_ALLOWED", "当前页面不在授权采集范围，未保存截图");
  }
  const sensitivity = await hostedPageSensitivity(page, policy);
  if (sensitivity.uncertain) {
    return missingScreenshot("CAPTURE_FAILED", "无法确认页面安全状态，未保存截图");
  }
  if (!sensitivity.allowed) {
    return missingScreenshot("PAGE_NOT_ALLOWED", "当前页面不在授权采集范围，未保存截图");
  }
  if (sensitivity.sensitive) {
    return missingScreenshot("SENSITIVE_PAGE", "疑似登录或敏感页面，未保存截图");
  }
  const capture = policy?.capture;
  if (!capture || typeof capture.region !== "string" || !capture.region) {
    return missingScreenshot("CAPTURE_NOT_CONFIGURED", "站点未配置可采集区域，未保存截图");
  }
  const locator = page.locator(capture.region).first();
  try {
    await locator.waitFor({ state: "visible", timeout: 2000 });
  } catch {
    return missingScreenshot("CAPTURE_REGION_UNAVAILABLE", "未找到可见的可采集区域，未保存截图");
  }
  let box;
  try {
    await locator.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
    box = await locator.boundingBox();
  } catch {
    return missingScreenshot("CAPTURE_REGION_UNAVAILABLE", "未找到可见的可采集区域，未保存截图");
  }
  if (!box || box.width < 1 || box.height < 1) {
    return missingScreenshot("CAPTURE_REGION_UNAVAILABLE", "未找到可见的可采集区域，未保存截图");
  }
  const viewport = page.viewportSize() || { width: 1280, height: 720 };
  const x = Math.max(0, Math.floor(box.x));
  const y = Math.max(0, Math.floor(box.y));
  const right = Math.min(viewport.width, Math.floor(box.x + box.width));
  const bottom = Math.min(viewport.height, Math.floor(box.y + box.height));
  const width = right - x;
  const height = bottom - y;
  if (width < 1 || height < 1) {
    return missingScreenshot("CAPTURE_REGION_UNAVAILABLE", "可采集区域不在可见范围内，未保存截图");
  }
  const maskSelector = configuredMaskSelector(policy);
  const options = {
    type: "png",
    fullPage: false,
    animations: "disabled",
    caret: "hide",
    timeout: 8000,
    clip: { x, y, width, height },
  };
  if (maskSelector) {
    options.mask = [page.locator(maskSelector)];
    options.maskColor = "#9ca3af";
  }
  let buffer;
  try {
    buffer = await page.screenshot(options);
  } catch {
    return missingScreenshot("CAPTURE_FAILED", "无法完成截图，未保存截图");
  }
  try {
    return packageScreenshot(buffer, { region: { x, y, width, height } });
  } catch {
    return missingScreenshot("CAPTURE_FAILED", "截图超过大小上限或格式无效，未保存截图");
  }
}

async function withHostedScreenshot(session, policy, result) {
  if (!result.ok) {
    return {
      ...result,
      screenshot: missingScreenshot("ACTION_NOT_OK", "动作未成功完成，未保存截图"),
    };
  }
  const screenshot = await captureHostedScreenshot(session.page, policy);
  return { ...result, screenshot };
}

async function hostedActionResult(session, policy, result, started) {
  if (!result.ok) {
    return {
      ...result,
      screenshot: missingScreenshot("ACTION_NOT_OK", "动作未成功完成，未保存截图"),
    };
  }
  const current = session.page.url();
  if (!current || current === "about:blank") {
    return withHostedScreenshot(session, policy, result);
  }
  let sensitivity;
  try {
    sensitivity = await hostedPageSensitivity(session.page, policy);
  } catch {
    sensitivity = { allowed: true, sensitive: false, login: false, uncertain: true };
  }
  if (sensitivity.login === true && policy?.login) {
    return {
      ok: true,
      login_required: true,
      durationMs: performance.now() - started ?? result.durationMs,
      url: sanitizeUrlForEvidence(current),
      screenshot: missingScreenshot("LOGIN_REQUIRED", "需要手动登录，未保存截图"),
    };
  }
  return withHostedScreenshot(session, policy, result);
}

const MAX_LOGIN_FRAME_BYTES = 512 * 1024;

export async function captureLoginFrame(page, policy) {
  let viewport;
  try {
    viewport = page.viewportSize() || { width: 1280, height: 720 };
  } catch {
    viewport = { width: 1280, height: 720 };
  }
  let current = "";
  try {
    current = page.url();
  } catch {
    current = "";
  }
  if (!current || current === "about:blank" || !pageAllowed(policy, current)) {
    return { state: "unavailable", viewport };
  }
  let buffer;
  try {
    buffer = await page.screenshot({
      type: "jpeg",
      quality: 45,
      fullPage: false,
      animations: "disabled",
      caret: "hide",
      timeout: 1500,
    });
  } catch {
    return { state: "unavailable", viewport };
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0 || buffer.length > MAX_LOGIN_FRAME_BYTES) {
    return { state: "unavailable", viewport };
  }
  return {
    state: "controlling",
    viewport,
    media_type: "image/jpeg",
    data_base64: buffer.toString("base64"),
    bytes: buffer.length,
  };
}

export async function applyLoginInput(session, policy, input) {
  const page = session.page;
  const timeout = 5000;
  const started = performance.now();
  if (input.kind === "click") {
    await page.mouse.click(input.x, input.y, { timeout });
  } else if (input.kind === "scroll") {
    await page.mouse.move(input.x, input.y);
    await page.mouse.wheel(0, input.delta_y);
  } else if (input.kind === "key") {
    await page.keyboard.press(input.key, { timeout });
  } else if (input.kind === "text") {
    await page.keyboard.type(input.text, { timeout, delay: 5 });
  } else {
    throw new Error("不支持的输入");
  }
  await page.waitForLoadState("domcontentloaded", { timeout: 1500 }).catch(() => {});
  const violation = takeSessionViolation(session);
  if (violation) {
    return { ok: false, code: violation.code, detail: violation.detail };
  }
  const current = page.url();
  if (current && current !== "about:blank" && !pageAllowed(policy, current)) {
    return {
      ok: false,
      code: pageOriginAllowed(policy, current) ? "DENIED_PATH" : "OUT_OF_SCOPE_ORIGIN",
      detail: "登录后页面不在授权来源内",
    };
  }
  return { ok: true, durationMs: performance.now() - started };
}

export async function applyManualInput(session, policy, input) {
  const page = session.page;
  const timeout = 5000;
  const started = performance.now();
  const currentBefore = page.url();
  if (!currentBefore || currentBefore === "about:blank") {
    return { ok: false, code: "SITE_NOT_ALLOWED", detail: "页面尚未打开" };
  }
  if (!pageAllowed(policy, currentBefore)) {
    return {
      ok: false,
      code: pageOriginAllowed(policy, currentBefore) ? "DENIED_PATH" : "OUT_OF_SCOPE_ORIGIN",
      detail: "当前页面不在授权范围",
    };
  }
  const before = await hostedPageSensitivity(page, policy).catch(() => null);
  if (!before || !before.allowed || before.uncertain) {
    return { ok: false, code: "PAGE_NOT_ALLOWED", detail: "当前页面不在授权采集范围" };
  }
  if (before.login === true || (before.sensitive && page.url().includes("/login"))) {
    return {
      ok: false,
      code: policy?.login ? "LOGIN_REQUIRED" : "SENSITIVE_PAGE",
      detail: policy?.login ? "页面需要登录接管" : "登录页未配置登录策略",
    };
  }
  if (before.sensitive) {
    return { ok: false, code: "SENSITIVE_PAGE", detail: "疑似登录或敏感页面" };
  }
  if (input.kind === "click") {
    await page.mouse.click(input.x, input.y, { timeout });
  } else if (input.kind === "scroll") {
    await page.mouse.move(input.x, input.y);
    await page.mouse.wheel(0, input.delta_y);
  } else if (input.kind === "key") {
    await page.keyboard.press(input.key, { timeout });
  } else if (input.kind === "text") {
    await page.keyboard.type(input.text, { timeout, delay: 5 });
  } else {
    throw new Error("不支持的输入");
  }
  await page.waitForTimeout(150);
  await page.waitForLoadState("domcontentloaded", { timeout: 1500 }).catch(() => {});
  const violation = takeSessionViolation(session);
  if (violation) {
    return { ok: false, code: violation.code, detail: violation.detail };
  }
  const current = page.url();
  if (!current || current === "about:blank") {
    return { ok: false, code: "SITE_NOT_ALLOWED", detail: "页面尚未打开" };
  }
  if (!pageAllowed(policy, current)) {
    return {
      ok: false,
      code: pageOriginAllowed(policy, current) ? "DENIED_PATH" : "OUT_OF_SCOPE_ORIGIN",
      detail: "人工操作后页面不在授权范围",
    };
  }
  const sensitivity = await hostedPageSensitivity(page, policy).catch(() => null);
  if (!sensitivity) {
    return { ok: false, code: "SENSITIVE_PAGE", detail: "无法确认页面安全状态" };
  }
  if (!sensitivity.allowed || sensitivity.uncertain) {
    return { ok: false, code: "PAGE_NOT_ALLOWED", detail: "当前页面不在授权采集范围" };
  }
  if (sensitivity.login === true) {
    return {
      ok: false,
      code: policy?.login ? "LOGIN_REQUIRED" : "SENSITIVE_PAGE",
      detail: policy?.login ? "进入登录页，转入受保护的登录接管" : "登录页未配置登录策略",
    };
  }
  if (sensitivity.sensitive) {
    return { ok: false, code: "SENSITIVE_PAGE", detail: "疑似登录或敏感页面" };
  }
  return { ok: true, durationMs: performance.now() - started };
}

export async function verifyLoginIdentity(session, policy) {
  const login = policy?.login;
  if (!login) return { ok: false, code: "LOGIN_POLICY_MISSING" };
  const page = session.page;
  const current = page.url();
  if (!current || current === "about:blank" || !pageAllowed(policy, current)) {
    return { ok: false, code: "SITE_NOT_ALLOWED" };
  }
  const violation = takeSessionViolation(session);
  if (violation) return { ok: false, code: violation.code };
  let identity;
  try {
    identity = await page.evaluate((identityPolicy) => {
      const visibleText = (selector) => {
        if (!selector) return null;
        const el = document.querySelector(selector);
        if (!el) return null;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return null;
        const rect = el.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        return (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200);
      };
      return {
        account: visibleText(identityPolicy.account_selector),
        workspace: identityPolicy.workspace_selector
          ? visibleText(identityPolicy.workspace_selector)
          : null,
      };
    }, login.identity);
  } catch {
    return { ok: false, code: "IDENTITY_UNVERIFIABLE" };
  }
  const sensitivity = await hostedPageSensitivity(page, policy).catch(() => null);
  if (sensitivity?.login === true) {
    return { ok: false, code: "LOGIN_INCOMPLETE" };
  }
  if (identity.account !== login.identity.account) {
    return {
      ok: false,
      code: "IDENTITY_MISMATCH",
      missing: !identity.account,
    };
  }
  if (
    login.identity.workspace_selector &&
    identity.workspace !== login.identity.workspace
  ) {
    return {
      ok: false,
      code: "WORKSPACE_MISMATCH",
      missing: !identity.workspace,
    };
  }
  return { ok: true, verified: true };
}

function loginSuccessPathMatches(successPath, pathname) {
  if (!successPath) return true;
  if (successPath.endsWith("/")) return pathname.startsWith(successPath);
  return pathname === successPath || pathname.startsWith(`${successPath}/`);
}

export async function autoLogin(session, policy, credentials) {
  const started = performance.now();
  const login = policy?.login;
  const auto = login?.auto;
  if (!login || !auto) {
    return { ok: false, code: "LOGIN_POLICY_MISSING", detail: "站点未配置自动登录策略" };
  }
  const page = session.page;
  const current = page.url();
  if (!current || current === "about:blank") {
    return { ok: false, code: "SITE_NOT_ALLOWED", detail: "页面尚未打开" };
  }
  if (!pageAllowed(policy, current)) {
    return {
      ok: false,
      code: pageOriginAllowed(policy, current) ? "DENIED_PATH" : "OUT_OF_SCOPE_ORIGIN",
      detail: "当前页面不在授权范围",
    };
  }
  const existingViolation = takeSessionViolation(session);
  if (existingViolation) {
    return { ok: false, code: existingViolation.code, detail: existingViolation.detail };
  }
  const before = await hostedPageSensitivity(page, policy).catch(() => null);
  if (!before || !before.allowed || before.uncertain) {
    return { ok: false, code: "PAGE_NOT_ALLOWED", detail: "当前页面不在授权采集范围" };
  }
  if (before.login !== true) {
    const verified = await verifyLoginIdentity(session, policy);
    if (verified.ok) return { ok: true, verified: true, durationMs: performance.now() - started };
    return {
      ok: false,
      code: verified.code || "LOGIN_NOT_REQUIRED",
      detail: "当前页面不在登录页",
    };
  }
  const username = typeof credentials?.username === "string" ? credentials.username : "";
  const password = typeof credentials?.password === "string" ? credentials.password : "";
  if (!username || !password) {
    return {
      ok: false,
      code: "LOGIN_CREDENTIALS_MISSING",
      detail: "缺少自动登录凭据",
    };
  }
  if (session.networkState) session.networkState.loginActive = true;
  const timeoutMs = Number.isSafeInteger(auto.timeout_ms) ? auto.timeout_ms : 15_000;
  const formTimeout = Math.min(timeoutMs, 8_000);
  try {
    const usernameLocator = page.locator(auto.username_selector).first();
    const passwordLocator = page.locator(auto.password_selector).first();
    const submitLocator = page.locator(auto.submit_selector).first();
    await usernameLocator.waitFor({ state: "visible", timeout: formTimeout });
    await passwordLocator.waitFor({ state: "visible", timeout: formTimeout });
    await usernameLocator.fill(username, { timeout: formTimeout });
    await passwordLocator.fill(password, { timeout: formTimeout });
    await submitLocator.click({ timeout: formTimeout });
  } catch {
    return { ok: false, code: "LOGIN_FORM_FAILED", detail: "自动登录表单操作失败" };
  }
  await page.waitForLoadState("domcontentloaded", { timeout: timeoutMs }).catch(() => {});
  const deadline = Date.now() + timeoutMs;
  let lastCode = "LOGIN_INCOMPLETE";
  while (Date.now() < deadline) {
    const violation = takeSessionViolation(session);
    if (violation) {
      return { ok: false, code: violation.code, detail: violation.detail };
    }
    const url = page.url();
    if (!url || url === "about:blank" || !pageAllowed(policy, url)) {
      return {
        ok: false,
        code: "OUT_OF_SCOPE_ORIGIN",
        detail: "登录后页面不在授权来源内",
      };
    }
    const sensitivity = await hostedPageSensitivity(page, policy).catch(() => null);
    if (!sensitivity || !sensitivity.allowed || sensitivity.uncertain) {
      return { ok: false, code: "PAGE_NOT_ALLOWED", detail: "登录后页面不在授权采集范围" };
    }
    if (sensitivity.login === true) {
      lastCode = "LOGIN_INCOMPLETE";
      await page.waitForTimeout(120);
      continue;
    }
    if (sensitivity.sensitive === true) {
      return { ok: false, code: "SENSITIVE_PAGE", detail: "登录后进入敏感页面" };
    }
    const pathname = new URL(url).pathname || "/";
    if (!loginSuccessPathMatches(auto.success_path, pathname)) {
      lastCode = "LOGIN_INCOMPLETE";
      await page.waitForTimeout(120);
      continue;
    }
    const verified = await verifyLoginIdentity(session, policy);
    if (verified.ok) {
      if (session.networkState) session.networkState.loginActive = false;
      return { ok: true, verified: true, durationMs: performance.now() - started };
    }
    lastCode = verified.code || "IDENTITY_UNVERIFIABLE";
    if (
      (lastCode === "IDENTITY_MISMATCH" || lastCode === "WORKSPACE_MISMATCH") &&
      verified.missing !== true
    ) {
      return { ok: false, code: lastCode, detail: "登录后身份与站点配置不匹配" };
    }
    await page.waitForTimeout(120);
  }
  return {
    ok: false,
    code: lastCode === "IDENTITY_UNVERIFIABLE" ? "IDENTITY_UNVERIFIABLE" : "LOGIN_TIMEOUT",
    detail: "自动登录未在时限内完成身份核验",
  };
}

function hostedSensitivityStop(sensitivity, started) {
  const login = sensitivity?.login === true;
  const code = login
    ? sensitivity.code || "LOGIN_REQUIRED"
    : sensitivity?.sensitive || sensitivity?.uncertain || !sensitivity
      ? "SENSITIVE_PAGE"
      : "PAGE_NOT_ALLOWED";
  const detail = login
    ? sensitivity.reason || "需要手动登录，未采集页面内容"
    : sensitivity?.sensitive
      ? sensitivity.reason || "疑似登录或敏感页面，未采集页面内容"
      : sensitivity?.uncertain || !sensitivity
        ? "无法确认页面安全状态，未采集页面内容"
        : "当前页面不在授权范围";
  const reason = login
    ? "需要手动登录，未保存截图"
    : sensitivity?.sensitive
      ? "疑似登录或敏感页面，未保存截图"
      : "页面不允许读取，未保存截图";
  return {
    ok: false,
    stop_reason: login ? STOP_REASONS.LOGIN_REQUIRED : STOP_REASONS.AUTHORIZATION_DENIED,
    code,
    detail,
    login_required: login,
    durationMs: performance.now() - started,
    screenshot: missingScreenshot(code, reason),
  };
}

async function runHostedTargetAction(
  session,
  policy,
  usage,
  target,
  started,
  verb,
  buildInternalAction,
  { waitForVisible = false } = {},
) {
  let locator;
  try {
    locator = await locateHostedTarget(session.page, target, { waitForVisible });
  } catch (error) {
    const ambiguous = error?.code === "TARGET_AMBIGUOUS";
    const timedOut = error?.code === "WAIT_TIMEOUT";
    if (!ambiguous && !timedOut) {
      const sensitivity = await hostedPageSensitivity(session.page, policy).catch(() => null);
      if (
        sensitivity &&
        (!sensitivity.allowed || sensitivity.uncertain || sensitivity.sensitive)
      ) {
        return { stop: hostedSensitivityStop(sensitivity, started) };
      }
    }
    return {
      stop: {
        ok: false,
        stop_reason: STOP_REASONS.EXECUTION_ERROR,
        code: ambiguous
          ? "TARGET_AMBIGUOUS"
          : timedOut
            ? "WAIT_TIMEOUT"
            : "TARGET_NOT_FOUND",
        detail: ambiguous
          ? `匹配到多个可见控件，定位不唯一，拒绝猜测${verb}`
          : timedOut
            ? "等待目标可见超时"
            : "未找到可见的目标控件",
        durationMs: performance.now() - started,
      },
    };
  }
  let described;
  try {
    described = await describeHostedElement(locator);
  } catch (error) {
    return {
      stop: {
        ok: false,
        stop_reason: STOP_REASONS.EXECUTION_ERROR,
        code: "ACTION_FAILED",
        detail: redactText(error.message || String(error), 300),
        durationMs: performance.now() - started,
      },
    };
  }
  const classification = classifyControl(described);
  const tempId = `hosted-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const selector = `[data-testlens-id="${tempId}"]`;
  try {
    await locator.evaluate((el, id) => el.setAttribute("data-testlens-id", id), tempId);
    const internal = buildInternalAction(selector, described, classification);
    const result = await executeAction(session, policy, usage, internal);
    const outcome = await hostedActionResult(session, policy, result, started);
    return { outcome, classification, described };
  } finally {
    await session.page
      .evaluate((id) => {
        for (const el of document.querySelectorAll("[data-testlens-id]")) {
          if (el.getAttribute("data-testlens-id") === id) {
            el.removeAttribute("data-testlens-id");
          }
        }
      }, tempId)
      .catch(() => {});
  }
}

async function _executeHostedAction(session, policy, usage, action) {
  const pendingViolation = takeSessionViolation(session);
  if (pendingViolation) {
    return { ...pendingViolation, durationMs: 0 };
  }
  const started = performance.now();
  const denied = (code, detail) => ({
    ok: false,
    stop_reason: STOP_REASONS.AUTHORIZATION_DENIED,
    code,
    detail,
    durationMs: performance.now() - started,
    screenshot: missingScreenshot("ACTION_NOT_OK", "动作未成功完成，未保存截图"),
  });
  if (action.type === "open") {
    const href = hostedOpenUrl(policy, action.path);
    if (!href) return denied("DENIED_PATH", "打开路径不在授权站点入口范围内");
    const result = await executeAction(session, policy, usage, { type: "navigate", url: href });
    return hostedActionResult(session, policy, result, started);
  }
  if (action.type === "click") {
    let locator;
    try {
      locator = await locateHostedTarget(session.page, action.target);
    } catch (error) {
      const ambiguous = error?.code === "TARGET_AMBIGUOUS";
      if (!ambiguous) {
        const sensitivity = await hostedPageSensitivity(session.page, policy).catch(() => null);
        if (
          sensitivity &&
          (!sensitivity.allowed || sensitivity.uncertain || sensitivity.sensitive)
        ) {
          return hostedSensitivityStop(sensitivity, started);
        }
      }
      return {
        ok: false,
        stop_reason: STOP_REASONS.EXECUTION_ERROR,
        code: ambiguous ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND",
        detail: ambiguous ? "匹配到多个可见控件，定位不唯一，拒绝猜测点击" : "未找到可见的目标控件",
        durationMs: performance.now() - started,
      };
    }
    let described;
    try {
      described = await describeHostedElement(locator);
    } catch (error) {
      return {
        ok: false,
        stop_reason: STOP_REASONS.EXECUTION_ERROR,
        code: "ACTION_FAILED",
        detail: redactText(error.message || String(error), 300),
        durationMs: performance.now() - started,
      };
    }
    const classification = classifyControl(described);
    const tempId = `hosted-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const selector = `[data-testlens-id="${tempId}"]`;
    try {
      await locator.evaluate((el, id) => el.setAttribute("data-testlens-id", id), tempId);
      const result = await executeAction(session, policy, usage, {
        type: "click",
        selector,
        label: described.label,
        href: described.href,
        viewSafe: classification.viewSafe,
        sensitive: classification.sensitive,
      });
      return await hostedActionResult(session, policy, result, started);
    } finally {
      await session.page
        .evaluate((id) => {
          for (const el of document.querySelectorAll("[data-testlens-id]")) {
            if (el.getAttribute("data-testlens-id") === id) {
              el.removeAttribute("data-testlens-id");
            }
          }
        }, tempId)
        .catch(() => {});
    }
  }
  if (action.type === "fill") {
    let locator;
    try {
      locator = await locateHostedTarget(session.page, action.target);
    } catch (error) {
      const ambiguous = error?.code === "TARGET_AMBIGUOUS";
      if (!ambiguous) {
        const sensitivity = await hostedPageSensitivity(session.page, policy).catch(() => null);
        if (
          sensitivity &&
          (!sensitivity.allowed || sensitivity.uncertain || sensitivity.sensitive)
        ) {
          return hostedSensitivityStop(sensitivity, started);
        }
      }
      return {
        ok: false,
        stop_reason: STOP_REASONS.EXECUTION_ERROR,
        code: ambiguous ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND",
        detail: ambiguous
          ? "匹配到多个可见控件，定位不唯一，拒绝猜测填写"
          : "未找到可见的目标控件",
        durationMs: performance.now() - started,
      };
    }
    let described;
    try {
      described = await describeHostedElement(locator);
    } catch (error) {
      return {
        ok: false,
        stop_reason: STOP_REASONS.EXECUTION_ERROR,
        code: "ACTION_FAILED",
        detail: redactText(error.message || String(error), 300),
        durationMs: performance.now() - started,
      };
    }
    const classification = classifyControl(described);
    const tempId = `hosted-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const selector = `[data-testlens-id="${tempId}"]`;
    let outcome;
    try {
      await locator.evaluate((el, id) => el.setAttribute("data-testlens-id", id), tempId);
      const result = await executeAction(session, policy, usage, {
        type: "fill",
        selector,
        value: action.value,
        label: described.label,
        href: described.href,
        viewSafe: classification.viewSafe,
        sensitive: classification.sensitive,
      });
      outcome = await hostedActionResult(session, policy, result, started);
    } finally {
      await session.page
        .evaluate((id) => {
          for (const el of document.querySelectorAll("[data-testlens-id]")) {
            if (el.getAttribute("data-testlens-id") === id) {
              el.removeAttribute("data-testlens-id");
            }
          }
        }, tempId)
        .catch(() => {});
    }
    return {
      ...outcome,
      sensitive: classification.sensitive,
      ...(outcome.ok
        ? {
            value: classification.sensitive
              ? "[redacted]"
              : redactText(String(action.value ?? ""), 1000),
          }
        : {}),
    };
  }
  if (action.type === "select") {
    const run = await runHostedTargetAction(
      session,
      policy,
      usage,
      action.target,
      started,
      "选择",
      (selector, described, classification) => ({
        type: "select",
        selector,
        value: action.value,
        optionLabel: action.label,
        label: described.label,
        href: described.href,
        viewSafe: classification.viewSafe,
        sensitive: classification.sensitive,
      }),
    );
    if (run.stop) return run.stop;
    const { outcome, classification } = run;
    return {
      ...outcome,
      sensitive: classification.sensitive,
      ...(outcome.ok
        ? action.value !== undefined
          ? {
              value: classification.sensitive
                ? "[redacted]"
                : redactText(String(action.value), 200).slice(0, 200),
            }
          : {
              label: classification.sensitive
                ? "[redacted]"
                : redactText(String(action.label ?? ""), 200).slice(0, 200),
            }
        : {}),
    };
  }
  if (action.type === "check") {
    const run = await runHostedTargetAction(
      session,
      policy,
      usage,
      action.target,
      started,
      "勾选",
      (selector, described, classification) => ({
        type: "check",
        selector,
        checked: action.checked,
        label: described.label,
        href: described.href,
        viewSafe: classification.viewSafe,
        sensitive: classification.sensitive,
      }),
    );
    if (run.stop) return run.stop;
    return run.outcome;
  }
  if (action.type === "hover") {
    const run = await runHostedTargetAction(
      session,
      policy,
      usage,
      action.target,
      started,
      "悬停",
      (selector, described, classification) => ({
        type: "hover",
        selector,
        label: described.label,
        href: described.href,
        viewSafe: classification.viewSafe,
        sensitive: classification.sensitive,
      }),
    );
    if (run.stop) return run.stop;
    return run.outcome;
  }
  if (action.type === "wait") {
    if (typeof action.path === "string") {
      const result = await executeAction(session, policy, usage, {
        type: "wait",
        path: action.path,
      });
      return hostedActionResult(session, policy, {
        ...result,
        ...(result.ok ? { path: action.path } : {}),
      }, started);
    }
    const run = await runHostedTargetAction(
      session,
      policy,
      usage,
      action.target,
      started,
      "等待",
      (selector) => ({ type: "wait", selector }),
      { waitForVisible: true },
    );
    if (run.stop) return run.stop;
    return run.outcome;
  }
  if (action.type === "press") {
    const result = await executeAction(session, policy, usage, {
      type: "press",
      key: action.key,
    });
    return hostedActionResult(session, policy, result, started);
  }
  if (action.type === "read") {
    const current = session.page.url();
    if (!current || current === "about:blank") {
      return denied("NOT_OPENED", "页面尚未打开");
    }
    if (!pageAllowed(policy, current)) {
      return denied(
        pageOriginAllowed(policy, current) ? "DENIED_PATH" : "OUT_OF_SCOPE_ORIGIN",
        `当前页面不在授权范围: ${sanitizeUrlForEvidence(current)}`,
      );
    }
    const beforeSensitivity = await hostedPageSensitivity(session.page, policy).catch(() => null);
    if (
      !beforeSensitivity ||
      !beforeSensitivity.allowed ||
      beforeSensitivity.uncertain ||
      beforeSensitivity.sensitive
    ) {
      return hostedSensitivityStop(beforeSensitivity, started);
    }
    let locator;
    try {
      locator = await locateHostedTarget(session.page, action.target);
    } catch (error) {
      const ambiguous = error?.code === "TARGET_AMBIGUOUS";
      if (!ambiguous) {
        const sensitivity = await hostedPageSensitivity(session.page, policy).catch(() => null);
        if (
          sensitivity &&
          (!sensitivity.allowed || sensitivity.uncertain || sensitivity.sensitive)
        ) {
          return hostedSensitivityStop(sensitivity, started);
        }
      }
      return {
        ok: false,
        stop_reason: STOP_REASONS.EXECUTION_ERROR,
        code: ambiguous ? "TARGET_AMBIGUOUS" : "TARGET_NOT_FOUND",
        detail: ambiguous ? "匹配到多个可见内容，定位不唯一" : "未找到可见的目标内容",
        durationMs: performance.now() - started,
      };
    }
    let text;
    try {
      text = await locator.innerText();
    } catch {
      text = await locator.textContent().catch(() => "");
    }
    const after = takeSessionViolation(session);
    if (after) return { ...after, durationMs: performance.now() - started };
    const afterSensitivity = await hostedPageSensitivity(session.page, policy).catch(() => null);
    if (
      !afterSensitivity ||
      !afterSensitivity.allowed ||
      afterSensitivity.uncertain ||
      afterSensitivity.sensitive
    ) {
      return hostedSensitivityStop(afterSensitivity, started);
    }
    usage.steps = Number(usage.steps || 0) + 1;
    return withHostedScreenshot(session, policy, {
      ok: true,
      durationMs: performance.now() - started,
      url: sanitizeUrlForEvidence(current),
      text: redactText(String(text ?? ""), 4000),
    });
  }
  return {
    ok: false,
    stop_reason: STOP_REASONS.AUTHORIZATION_DENIED,
    code: "INVALID_ACTION",
    detail: `托管模式不接受动作类型: ${action.type}`,
    durationMs: performance.now() - started,
  };
}

function summarizeHostedAction(action, result) {
  const pathTarget =
    action?.type === "open" ||
    (action?.type === "wait" && typeof action?.path === "string");
  const summary = {
    kind: "action",
    action: typeof action?.type === "string" ? action.type : null,
    target: pathTarget ? { path: action.path } : (action?.target ?? null),
    ok: result?.ok === true,
    code: result?.code ?? null,
    stop_reason: result?.stop_reason ?? null,
    url: result?.url ?? null,
    login_required: result?.login_required === true,
    duration_ms:
      typeof result?.durationMs === "number" ? Math.round(result.durationMs) : null,
  };
  if (typeof result?.detail === "string" && result.detail) {
    summary.detail = redactText(result.detail, 300);
  }
  if (action?.type === "read" && typeof result?.text === "string") {
    summary.text = redactText(result.text, 1000);
  }
  if (action?.type === "fill") {
    summary.value =
      result?.ok === true && result?.sensitive !== true
        ? redactText(String(action?.value ?? ""), 1000)
        : "[redacted]";
  }
  if (action?.type === "press") {
    summary.key = typeof action?.key === "string" ? action.key : null;
  }
  if (action?.type === "select") {
    const safe = result?.ok === true && result?.sensitive !== true;
    if (typeof action?.value === "string") {
      summary.value = safe ? redactText(action.value, 200).slice(0, 200) : "[redacted]";
    }
    if (typeof action?.label === "string") {
      summary.label = safe ? redactText(action.label, 200).slice(0, 200) : "[redacted]";
    }
  }
  if (action?.type === "check") {
    summary.checked = action?.checked === true;
  }
  if (action?.type === "wait" && typeof action?.path === "string") {
    summary.path = action.path;
  }
  return summary;
}

export async function executeHostedAction(session, policy, usage, action) {
  const started = Date.now();
  const result = await _executeHostedAction(session, policy, usage, action);
  const entry = summarizeHostedAction(action, result);
  if (entry.duration_ms === null) entry.duration_ms = Date.now() - started;
  recordSessionOperation(session, entry);
  return result;
}

export async function captureScreenshot(page) {
  return page.screenshot({
    type: "png",
    fullPage: false,
    animations: "disabled",
    caret: "hide",
    timeout: 8_000,
  });
}
