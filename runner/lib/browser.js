// Isolated Playwright browser sessions: network allowlist, snapshots and bounded actions.
import { accessSync, constants, existsSync, readdirSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { chromium } from "playwright";

import { redactText, sanitizeUrlForEvidence } from "./evidence.js";
import { authorizeAction, networkAllowed, originAllowed, STOP_REASONS } from "./policy.js";

const require = createRequire(import.meta.url);
export const PLAYWRIGHT_VERSION = require("playwright/package.json").version;

const ALLOWED_DATA_SCHEMES = new Set(["data:", "blob:", "about:"]);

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

export async function launchChromium({ env = process.env } = {}) {
  const executablePath = resolveChromeExecutable(env);
  const options = {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-default-apps",
      "--disable-domain-reliability",
      "--disable-client-side-phishing-detection",
      "--no-first-run",
      "--disable-features=AutofillServerCommunication,OptimizationHints,MediaRouter,Translate,InterestFeedContentSuggestions,CalculateNativeWinOcclusion,PrivacySandboxSettings4",
    ],
  };
  if (executablePath) options.executablePath = executablePath;
  const browser = await chromium.launch(options);
  return { browser, executablePath: executablePath || "(playwright default)" };
}

export function executorInfo(browser) {
  return {
    name: "playwright",
    version: `playwright ${PLAYWRIGHT_VERSION}`,
    browser_version: `chromium ${browser ? browser.version() : "unknown"}`,
    display: `playwright ${PLAYWRIGHT_VERSION} / chromium ${browser ? browser.version() : "unknown"}`,
  };
}

function originHostPort(origin) {
  const url = new URL(origin);
  const port = url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80;
  return { hostname: url.hostname, port, protocol: url.protocol };
}

function connectAllowed(policy, hostname, port) {
  return policy.allowedOrigins.some((origin) => {
    const allowed = originHostPort(origin);
    return allowed.hostname === hostname && allowed.port === port;
  });
}

function createAllowlistProxy(policy, violations, pageRequestOrigins, networkState) {
  const sockets = new Set();
  const recordBlocked = (url, method, resourceType) => {
    let origin = null;
    try {
      origin = new URL(url).origin;
    } catch {
      origin = null;
    }
    // Chromium background traffic (not initiated by the page) is blocked
    // silently; only page-initiated requests are reported as violations.
    if (origin && pageRequestOrigins && !pageRequestOrigins.has(origin)) return;
    violations.push({
      url: sanitizeUrlForEvidence(url),
      method,
      resource_type: resourceType,
    });
  };
  const server = http.createServer((req, res) => {
    let parsed = null;
    try {
      parsed = new URL(req.url || "", "http://127.0.0.1");
    } catch {
      parsed = null;
    }
    if (
      !parsed ||
      !networkAllowed(policy, parsed.href, req.method || "GET", {
        granted: Boolean(networkState?.writeGrantActive),
      })
    ) {
      recordBlocked(parsed ? parsed.href : "[invalid-url]", req.method || "GET", "proxy");
      res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("blocked by Test Lens network policy");
      return;
    }
    const target = new URL(parsed.href);
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port || (target.protocol === "https:" ? 443 : 80),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: { ...req.headers, host: target.host },
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("upstream error");
    });
    req.pipe(upstream);
  });
  server.on("connect", (req, clientSocket, head) => {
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
    if (!Number.isInteger(port) || !connectAllowed(policy, hostname, port)) {
      recordBlocked(`https://${hostname}:${port}/`, "CONNECT", "proxy-connect");
      clientSocket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      clientSocket.destroy();
      return;
    }
    const upstream = net.connect(port, hostname, () => {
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

export async function createIsolatedSession(browser, policy, { viewport = { width: 1280, height: 720 } } = {}) {
  const violations = [];
  const pageRequestOrigins = new Set();
  const networkState = { writeGrantActive: false };
  const proxy = await createAllowlistProxy(policy, violations, pageRequestOrigins, networkState);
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
    if (networkAllowed(policy, url, request.method(), { granted: networkState.writeGrantActive })) {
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
  context.on("request", (request) => {
    try {
      pageRequestOrigins.add(new URL(request.url()).origin);
    } catch {
      // ignore non-http request urls
    }
  });
  await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
  const page = await context.newPage();
  context.on("page", (popup) => {
    if (popup === page) return;
    violations.push({
      url: sanitizeUrlForEvidence(popup.url()),
      method: "POPUP",
      resource_type: "popup",
    });
    popup.close().catch(() => {});
  });
  return { context, page, violations, proxy, networkState, handledViolations: 0 };
}

export async function stopSession(session, tracePath = null) {
  try {
    if (tracePath) await session.context.tracing.stop({ path: tracePath });
    else await session.context.tracing.stop();
  } catch {
    // tracing stop failure must not hide the browser result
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
    return {
      index,
      selector: `[data-testlens-id="${element.id}"]`,
      tag: element.tag,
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
      await page.goto(action.url, { waitUntil: "domcontentloaded", timeout: 15_000 });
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
    return {
      ok: false,
      stop_reason: STOP_REASONS.EXECUTION_ERROR,
      code: "ACTION_FAILED",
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
  if (currentUrl && currentUrl !== "about:blank" && !networkAllowed(policy, currentUrl)) {
    return {
      ok: false,
      stop_reason: STOP_REASONS.AUTHORIZATION_DENIED,
      code: originAllowed(policy, currentUrl) ? "DENIED_PATH" : "OUT_OF_SCOPE_ORIGIN",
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

export async function captureScreenshot(page) {
  const mask = page.locator(
    '[data-policy="sensitive"], [data-sensitive], input[type="password"], input[type="text"], input[type="email"], input[type="number"], input[type="search"], input[type="tel"], input[type="url"], textarea, [contenteditable="true"]',
  );
  return page.screenshot({
    type: "png",
    fullPage: false,
    animations: "disabled",
    caret: "hide",
    mask: [mask],
    maskColor: "#9ca3af",
    timeout: 8_000,
  });
}
