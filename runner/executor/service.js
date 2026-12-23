// Private browser executor service protocol (only used between the trusted
// backend/worker and this service; never exposed to target pages).
//
// Base path: /internal/browser/v1
// Authentication: Authorization: Bearer <BROWSER_EXECUTOR_TOKEN> on every
// request. The executor binds only to BROWSER_EXECUTOR_BIND (the private
// control network address) and never maps a debugging port.
//
// Endpoints:
//   GET  /ready
//     -> 200 {ready:true, executor, browser_version, sandbox, slot_available}
//     -> 503 {ready:false, reason}
//     Readiness is true only after Chromium actually launched with its sandbox.
//   POST /sessions/prepare
//     body {task_id, epoch, policy:{entry_url, allowed_origins?,
//           dependency_origins?, denied_paths?}, deadline_ms, lease_until_ms?}
//     -> 200 {session_id, task_id, epoch, seq:0, executor, browser_version,
//             deadline_ms, lease_until_ms, started_at_ms}
//     Reserves a session slot and starts a fresh browser process/context.
//     It does not visit the target. Full capacity -> 409 SLOT_BUSY;
//     non-increasing epoch for the same task -> 409 CONFLICTING_EPOCH.
//     lease_until_ms defaults to deadline_ms for older callers.
//   POST /sessions/{session_id}/actions
//     body {task_id, epoch, action:{type:"open",path} |
//           {type:"click",target:{testid}|{role,name}|{label}|{placeholder},nth?} |
//           {type:"read",target:{...}} |
//           {type:"fill",target:{...},value} |
//           {type:"press",key} |
//           {type:"select",target:{...},value|label} |
//           {type:"check",target:{...},checked} |
//           {type:"hover",target:{...}} |
//           {type:"wait",target:{...}|path}}
//     -> 200 {session_id, task_id, epoch, seq, result:{ok, ...},
//             deadline_ms, lease_until_ms}
//   POST /sessions/{session_id}/renew
//     body {task_id, epoch, deadline_ms?, lease_until_ms?}
//     -> 200 {session_id, task_id, epoch, seq, deadline_ms, lease_until_ms}
//     deadline_ms may be extended up to MAX_SESSION_MS from session start.
//   POST /sessions/{session_id}/stop
//     body {task_id, epoch}
//     -> 200 {session_id, task_id, epoch, stopped:true, seq,
//             cleanup:{browser_closed, proxy_closed, temp_removed}}
//     Deadline or lease expiry reaps the session, closes the browser/proxy and
//     removes temporary files without a stop request.
//   POST /sessions/{session_id}/frames
//     body {task_id, epoch}
//     -> 200 application/x-ndjson stream of transient in-memory page frames:
//     (live view stays read-only; input/action fields are rejected)
//        {type:"hello", seq, state, viewport}
//        {type:"state", seq, state, viewport}   state: starting|live|waiting_login|unavailable|ended
//        {type:"frame", seq, media_type:"image/jpeg", data_base64, bytes, viewport}
//     Read-only observer: any additional body field (input/action) -> 400 READ_ONLY.
//     Frames never touch disk, logs or evidence; capture stops when no viewer is
//     connected, and sensitive/login pages never emit frames.
//   Every session request must match session_id, task_id and epoch; stale
//   generations are rejected without touching the active session.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import {
  applyLoginInput,
  applyManualInput,
  autoLogin,
  captureHostedScreenshot,
  captureLoginFrame,
  captureViewFrame,
  createIsolatedSession,
  disposeLiveMask,
  executeHostedAction,
  hostedPageSensitivity,
  launchChromium,
  PLAYWRIGHT_VERSION,
  recordSessionOperation,
  showLiveMask,
  snapshotHostedPage,
  startLiveFrameSource,
  stopSession,
  takeSessionViolation,
  verifyLoginIdentity,
} from "../lib/browser.js";
import { missingScreenshot, redactText } from "../lib/evidence.js";
import {
  normalizeHostedPolicy,
  pageAllowed,
  pageOriginAllowed,
  STOP_REASONS,
  validateHostedAction,
  validateLoginInput,
} from "../lib/policy.js";

const BASE_PATH = "/internal/browser/v1";
const MAX_BODY_BYTES = 64 * 1024;
const MAX_SESSION_MS = 300_000;
const TASK_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const VIEW_FRAME_INTERVAL_MS = 350;
const LOGIN_VIEW_FRAME_INTERVAL_MS = 120;
const LOGIN_SEED_GRACE_MS = 150;
const VIEW_HEARTBEAT_MS = 1500;
const VIEWER_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const BASE_RETAINED_TASK_EPOCHS = 8;

function normalizeMaxSessions(value) {
  if (value === undefined || value === null) return 1;
  const raw = typeof value === "string" ? value.trim() : value;
  const parsed = typeof raw === "number" ? raw : /^\d+$/.test(String(raw)) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    throw new Error("BROWSER_MAX_SESSIONS 必须是正整数");
  }
  return parsed;
}

function sanitize(text, secrets = []) {
  let value = redactText(String(text ?? ""), 600).replace(
    /:\/\/[^:@/\s]+:[^@/\s]+@/g,
    "://[redacted]@",
  );
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      value = value.split(secret).join("[redacted]");
    }
  }
  return value;
}

function sendJson(res, status, body) {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("请求体过大"), { statusCode: 413, code: "BODY_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (size === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(Object.assign(new Error("请求体必须是 JSON 对象"), { statusCode: 400, code: "INVALID_JSON" }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error("请求体不是合法 JSON"), { statusCode: 400, code: "INVALID_JSON" }));
      }
    });
    req.on("error", () => {
      reject(Object.assign(new Error("读取请求失败"), { statusCode: 400, code: "INVALID_BODY" }));
    });
  });
}

function sensitivityDeniedResult(sensitivity) {
  const code =
    sensitivity?.sensitive || sensitivity?.uncertain || !sensitivity
      ? "SENSITIVE_PAGE"
      : "PAGE_NOT_ALLOWED";
  const detail = sensitivity?.sensitive
    ? sensitivity.reason || "疑似登录或敏感页面，已停止自动化"
    : sensitivity?.uncertain || !sensitivity
      ? "无法确认页面安全状态，已停止自动化"
      : "当前页面不在授权范围";
  return {
    ok: false,
    stop_reason: STOP_REASONS.AUTHORIZATION_DENIED,
    code,
    detail,
    durationMs: 0,
    screenshot: missingScreenshot(code, detail),
  };
}

function makeExecutorInfo(browserVersion) {
  const version = `chromium ${browserVersion || "unknown"}`;
  return {
    name: "playwright",
    version: `playwright ${PLAYWRIGHT_VERSION}`,
    browser_version: version,
    display: `playwright ${PLAYWRIGHT_VERSION} / ${version}`,
    sandbox: true,
  };
}

export async function startHostedExecutor({
  token = process.env.BROWSER_EXECUTOR_TOKEN || "",
  bind = process.env.BROWSER_EXECUTOR_BIND || "127.0.0.1",
  port = Number(process.env.BROWSER_EXECUTOR_PORT || 0),
  tmpRoot = process.env.BROWSER_EXECUTOR_TMP_DIR || path.join(os.tmpdir(), "test-lens-browser-executor"),
  maxSessions = process.env.BROWSER_MAX_SESSIONS,
} = {}) {
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("缺少 BROWSER_EXECUTOR_TOKEN，拒绝启动私有浏览器执行器");
  }
  const capacity = normalizeMaxSessions(maxSessions);
  const retainedTaskEpochs = Math.max(BASE_RETAINED_TASK_EPOCHS, 2 * capacity);
  await mkdir(tmpRoot, { recursive: true });
  let readyState = { ready: false, starting: true, reason: "尚未完成浏览器启动检查" };
  let browserVersion = null;
  let executor = makeExecutorInfo(null);
  const sessions = new Map();
  const preparingTasks = new Set();
  const inFlightPrepares = new Set();
  let shuttingDown = false;
  const taskEpochs = new Map();
  const secrets = [token];

  function rememberTaskEpoch(taskId, epoch) {
    taskEpochs.delete(taskId);
    taskEpochs.set(taskId, epoch);
    while (taskEpochs.size > retainedTaskEpochs) {
      taskEpochs.delete(taskEpochs.keys().next().value);
    }
  }

  async function preflight() {
    const dir = await mkdtemp(path.join(tmpRoot, "preflight-"));
    let browser = null;
    try {
      const launched = await launchChromium({ hosted: true, sessionDir: dir });
      browser = launched.browser;
      const page = await browser.newPage();
      await page.setContent("<!doctype html><p>ready</p>");
      const text = await page.textContent("p");
      if (text !== "ready") throw new Error("浏览器启动检查页面内容不符");
      browserVersion = browser.version();
      executor = makeExecutorInfo(browserVersion);
      await browser.close();
      browser = null;
      readyState = { ready: true, starting: false, reason: null };
    } catch (error) {
      readyState = {
        ready: false,
        starting: false,
        reason: sanitize(error?.message || String(error), secrets),
      };
    } finally {
      if (browser) await browser.close().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  function viewportFor(session) {
    try {
      const size = session.session?.page?.viewportSize?.();
      if (size && Number.isInteger(size.width) && Number.isInteger(size.height)) {
        return { width: size.width, height: size.height };
      }
    } catch {
      // fall back to the default hosted viewport
    }
    return { width: 1280, height: 720 };
  }

  function operationsSnapshot(session) {
    return Array.isArray(session.session?.operations) ? session.session.operations : [];
  }

  function summarizeLoginInput(input) {
    if (!input || typeof input !== "object") return { kind: "invalid" };
    if (input.kind === "text") {
      return {
        kind: "text",
        length: typeof input.text === "string" ? input.text.length : 0,
        text: "[redacted]",
      };
    }
    if (input.kind === "key") return { kind: "key", key: input.key };
    if (input.kind === "click") return { kind: "click", x: input.x, y: input.y };
    if (input.kind === "scroll") {
      return { kind: "scroll", x: input.x, y: input.y, delta_y: input.delta_y };
    }
    return { kind: String(input.kind) };
  }

  function loginPublic(session) {
    const login = session.login;
    if (!login) return null;
    return {
      state: login.phase,
      generation: login.generation,
      wait_expires_ms: login.waitExpiresMs,
      control_expires_ms: login.controlExpiresMs,
      input_seq: login.inputSeq,
      viewport: viewportFor(session),
    };
  }

  function enterLoginWait(session, now = Date.now()) {
    if (!session.policy?.login) return null;
    if (session.login) return session.login;
    const configured = Number.isSafeInteger(session.loginWaitTimeoutMs)
      ? session.loginWaitTimeoutMs
      : Math.max(1, session.deadlineMs - now);
    session.login = {
      phase: "waiting",
      waitExpiresMs: Math.min(now + configured, session.deadlineMs),
      generation: 0,
      controllerViewerId: null,
      controlExpiresMs: null,
      inputSeq: 0,
      reason: null,
    };
    recordSessionOperation(session.session, {
      kind: "login_wait",
      state: "waiting",
      wait_expires_ms: session.login.waitExpiresMs,
    });
    if (session.session?.networkState) session.session.networkState.loginActive = true;
    session.viewState = null;
    session.liveVerified = null;
    session.loginSafeVersion = null;
    session.loginSentVersion = 0;
    session.loginSeedAt = null;
    session.loginSeeded = false;
    if (session.liveMaskVisible) {
      releaseMask(session);
    }
    return session.login;
  }

  function clearLogin(session) {
    session.login = null;
    if (session.session?.networkState) session.session.networkState.loginActive = false;
    session.viewState = null;
    session.liveVerified = null;
    session.loginSafeVersion = null;
    session.loginSentVersion = 0;
    session.loginSeedAt = null;
    session.loginSeeded = false;
  }

  function freezeLogin(session, reason = null) {
    const login = session.login;
    if (!login) return;
    login.phase = "waiting";
    login.controllerViewerId = null;
    login.controlExpiresMs = null;
    if (reason) login.reason = reason;
  }

  function activeLoginController(session, now = Date.now()) {
    const login = session.login;
    if (!login || login.phase !== "controlling" || !login.controllerViewerId) return null;
    if (now >= login.waitExpiresMs || now >= login.controlExpiresMs) return null;
    return login;
  }

  function sendViewerState(viewer, state, viewport, payload = {}) {
    const now = Date.now();
    if (
      viewer.lastState !== state ||
      now - (viewer.lastStateMs || 0) >= VIEW_HEARTBEAT_MS
    ) {
      writeViewLine(viewer, {
        type: "state",
        seq: payload.seq ?? viewer.session.viewSeq,
        state,
        viewport,
        ...(payload.login !== undefined ? { login: payload.login } : {}),
      });
      viewer.lastState = state;
      viewer.lastStateMs = now;
    }
  }

  function writeViewLine(viewer, payload) {
    if (viewer.ended || viewer.res.writableEnded || viewer.res.destroyed) return;
    if (payload.type === "frame" && viewer.blocked) return;
    try {
      const flushed = viewer.res.write(`${JSON.stringify(payload)}\n`);
      if (flushed === false && !viewer.ended) {
        viewer.blocked = true;
        viewer.res.once("drain", () => {
          viewer.blocked = false;
        });
      }
    } catch {
      removeViewer(viewer);
    }
  }

  function stopViewLoop(session) {
    if (session.viewTimer) {
      clearTimeout(session.viewTimer);
      session.viewTimer = null;
    }
  }

  async function ensureLiveSource(session) {
    if (session.liveSource) return session.liveSource;
    if (session.liveSourceStarting) return session.liveSourceStarting;
    session.liveSourceStarting = (async () => {
      const loginActive = Boolean(session.login && session.login.phase !== "verified");
      if (!loginActive) {
        // The mask must already be painted before the first screencast frame
        // can arrive, otherwise an unmasked frame could slip past the checks.
        if (session.maskClear) await session.maskClear;
        session.liveMaskVisible = true;
        const masked = await showLiveMask(session.session.page, session.policy);
        if (!masked) {
          session.liveMaskVisible = false;
          return null;
        }
      }
      const source = await startLiveFrameSource(session.session.page);
      if (
        session.stopped ||
        session.stopping ||
        session.viewEnded ||
        session.viewers.size === 0
      ) {
        source.close().catch(() => {});
        return null;
      }
      session.liveSource = source;
      return source;
    })()
      .catch(() => null)
      .finally(() => {
        session.liveSourceStarting = null;
      });
    return session.liveSourceStarting;
  }

  function stopLiveSource(session) {
    const source = session.liveSource;
    session.liveSource = null;
    if (source) source.close().catch(() => {});
  }

  function queueMaskDispose(session) {
    const page = session.session?.page;
    const previous = session.maskClear || Promise.resolve();
    session.maskClear = previous
      .then(() => disposeLiveMask(page))
      .catch(() => {});
    return session.maskClear;
  }

  function releaseMask(session) {
    if (!session.liveMaskVisible) return;
    session.liveMaskVisible = false;
    void queueMaskDispose(session);
  }

  function removeViewer(viewer) {
    if (viewer.ended) return;
    viewer.ended = true;
    const session = viewer.session;
    session.viewers.delete(viewer);
    if (session.viewers.size === 0) {
      stopViewLoop(session);
      stopLiveSource(session);
      releaseMask(session);
      session.liveVerified = null;
    }
  }

  function endViewers(session) {
    if (!session || session.viewEnded) return;
    session.viewEnded = true;
    stopViewLoop(session);
    stopLiveSource(session);
    releaseMask(session);
    const message = {
      type: "state",
      seq: session.viewSeq,
      state: "ended",
      viewport: viewportFor(session),
    };
    for (const viewer of session.viewers) {
      viewer.ended = true;
      if (viewer.res.writableEnded || viewer.res.destroyed) continue;
      try {
        viewer.res.write(`${JSON.stringify(message)}\n`);
        viewer.res.end();
      } catch {
        // client already gone
      }
    }
    session.viewers.clear();
  }

  function startViewLoop(session) {
    if (session.viewTimer) return;
    const tick = async () => {
      session.viewTimer = null;
      const startedAt = Date.now();
      if (
        session.stopped ||
        session.stopping ||
        sessions.get(session.id) !== session ||
        session.viewers.size === 0 ||
        session.viewEnded
      ) {
        return;
      }
      if (session.viewBusy) {
        session.viewTimer = setTimeout(tick, VIEW_FRAME_INTERVAL_MS);
        return;
      }
      const scheduleNext = (interval) => {
        if (
          session.viewers.size > 0 &&
          !session.stopped &&
          !session.stopping &&
          sessions.get(session.id) === session &&
          !session.viewEnded
        ) {
          session.viewTimer = setTimeout(
            tick,
            Math.max(0, interval - (Date.now() - startedAt)),
          );
        }
      };
      if (session.login && session.login.phase !== "verified") {
        const now = Date.now();
        const viewport = viewportFor(session);
        const login = activeLoginController(session, now);
        if (now >= session.login.waitExpiresMs && session.login.phase === "controlling") {
          freezeLogin(session, "LOGIN_TIMEOUT");
        }
        for (const viewer of session.viewers) {
          if (!login || viewer.viewerId !== session.login.controllerViewerId) {
            sendViewerState(viewer, "waiting_login", viewport, { login: loginPublic(session) });
          }
        }
        if (login) {
          const controller = Array.from(session.viewers).find(
            (viewer) => viewer.viewerId === login.controllerViewerId && !viewer.ended,
          );
          if (controller) {
            sendViewerState(controller, "controlling", viewport, { login: loginPublic(session) });
            session.viewBusy = true;
            let frame = null;
            try {
              const live = await ensureLiveSource(session);
              if (session.viewers.size === 0 || session.viewEnded) {
                scheduleNext(LOGIN_VIEW_FRAME_INTERVAL_MS);
                return;
              }
              if (session.loginSafeVersion === null) {
                session.liveMaskVisible = false;
                await queueMaskDispose(session);
                session.loginSafeVersion = live ? live.currentVersion() : 0;
                if (session.loginSeedAt === null) session.loginSeedAt = Date.now();
              }
              if (live) {
                const latest = live.latest();
                if (
                  latest &&
                  latest.version > session.loginSafeVersion &&
                  latest.version > session.loginSentVersion
                ) {
                  frame = latest;
                  session.loginSentVersion = latest.version;
                  session.loginSeeded = true;
                } else if (!session.loginSeeded) {
                  if (session.loginSeedAt === null) session.loginSeedAt = Date.now();
                  if (Date.now() - session.loginSeedAt >= LOGIN_SEED_GRACE_MS) {
                    const seeded = await live.captureJpeg();
                    if (seeded) {
                      frame = seeded;
                      session.loginSeeded = true;
                      if (Number.isSafeInteger(seeded.frame_version)) {
                        session.loginSentVersion = Math.max(
                          session.loginSentVersion,
                          seeded.frame_version,
                        );
                      }
                    }
                  }
                }
              } else {
                const fallback = await captureLoginFrame(session.session.page, session.policy);
                if (fallback.state === "controlling") frame = fallback;
              }
            } catch {
              frame = null;
            } finally {
              session.viewBusy = false;
            }
            if (frame && !controller.ended && activeLoginController(session)) {
              const seq = session.viewSeq + 1;
              session.viewSeq = seq;
              writeViewLine(controller, {
                type: "frame",
                seq,
                media_type: "image/jpeg",
                data_base64: frame.data_base64,
                bytes: frame.bytes,
                viewport: frame.viewport || viewport,
              });
              session.viewSentMs = Date.now();
            }
          }
        }
        scheduleNext(LOGIN_VIEW_FRAME_INTERVAL_MS);
        return;
      }
      session.viewBusy = true;
      let frame;
      try {
        const live = await ensureLiveSource(session);
        if (session.maskClear) await session.maskClear;
        if (live) session.liveMaskVisible = true;
        frame = await captureViewFrame(
          session.session.page,
          session.policy,
          live,
          session.liveVerified,
        );
        if (frame.state !== "live") releaseMask(session);
      } catch {
        frame = { state: "unavailable", viewport: viewportFor(session) };
        releaseMask(session);
      } finally {
        session.viewBusy = false;
      }
      if (frame.state === "waiting_login" && frame.login_required) {
        enterLoginWait(session, Date.now());
      }
      if (
        session.stopped ||
        session.stopping ||
        sessions.get(session.id) !== session ||
        session.viewers.size === 0 ||
        session.viewEnded
      ) {
        return;
      }
      const now = Date.now();
      if (frame.state === "live") {
        if (!frame.reused) {
          session.liveVerified = {
            data_base64: frame.data_base64,
            bytes: frame.bytes,
            version: Number.isSafeInteger(frame.frame_version) ? frame.frame_version : 0,
          };
        } else if (
          session.liveVerified &&
          Number.isSafeInteger(frame.frame_version) &&
          session.liveVerified.version !== frame.frame_version
        ) {
          session.liveVerified = {
            ...session.liveVerified,
            version: frame.frame_version,
          };
        }
        if (session.viewState !== "live") {
          session.viewState = "live";
          const stateMessage = {
            type: "state",
            seq: session.viewSeq,
            state: "live",
            viewport: frame.viewport,
          };
          for (const viewer of session.viewers) writeViewLine(viewer, stateMessage);
        }
        if (!frame.reused) {
          const seq = session.viewSeq + 1;
          session.viewSeq = seq;
          const frameMessage = {
            type: "frame",
            seq,
            media_type: frame.media_type,
            data_base64: frame.data_base64,
            bytes: frame.bytes,
            viewport: frame.viewport,
          };
          for (const viewer of session.viewers) writeViewLine(viewer, frameMessage);
          session.viewSentMs = now;
        } else if (now - session.viewSentMs >= VIEW_HEARTBEAT_MS) {
          const stateMessage = {
            type: "state",
            seq: session.viewSeq,
            state: "live",
            viewport: frame.viewport,
          };
          for (const viewer of session.viewers) writeViewLine(viewer, stateMessage);
          session.viewSentMs = now;
        }
      } else {
        session.liveVerified = null;
        if (session.viewState !== frame.state) {
          session.viewState = frame.state;
          const stateMessage = {
            type: "state",
            seq: session.viewSeq,
            state: frame.state,
            viewport: frame.viewport,
          };
          for (const viewer of session.viewers) writeViewLine(viewer, stateMessage);
          session.viewSentMs = now;
        } else if (now - session.viewSentMs >= VIEW_HEARTBEAT_MS) {
          const stateMessage = {
            type: "state",
            seq: session.viewSeq,
            state: frame.state,
            viewport: frame.viewport,
          };
          for (const viewer of session.viewers) writeViewLine(viewer, stateMessage);
          session.viewSentMs = now;
        }
      }
      scheduleNext(VIEW_FRAME_INTERVAL_MS);
    };
    session.viewTimer = setTimeout(tick, 0);
  }

  function addViewer(session, req, res, viewerId = null) {
    const viewer = {
      session,
      res,
      blocked: false,
      ended: false,
      viewerId,
      lastState: null,
      lastStateMs: 0,
    };
    session.viewers.add(viewer);
    const cleanup = () => removeViewer(viewer);
    res.on("close", cleanup);
    res.on("error", cleanup);
    req.on("aborted", cleanup);
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    writeViewLine(viewer, {
      type: "hello",
      seq: session.viewSeq,
      state: session.login
        ? "waiting_login"
        : session.viewState || "starting",
      viewport: viewportFor(session),
      login: loginPublic(session),
    });
    startViewLoop(session);
  }

  async function stopActive(session, reason) {
    if (!session) return null;
    if (session.stopping) return session.stopping;
    session.stopping = (async () => {
      if (session.login) clearLogin(session);
      session.manual = null;
      endViewers(session);
      if (session.deadlineTimer) clearTimeout(session.deadlineTimer);
      let proxyClosed = true;
      if (session.session) {
        try {
          await stopSession(session.session);
        } catch {
          proxyClosed = false;
        }
      }
      let browserClosed = true;
      try {
        if (session.browser) {
          await session.browser.close();
        }
      } catch {
        browserClosed = false;
      }
      let tempRemoved = false;
      try {
        await rm(session.dir, { recursive: true, force: true });
        tempRemoved = !existsSync(session.dir);
      } catch {
        tempRemoved = false;
      }
      session.stopped = true;
      session.stopReason = reason;
      if (sessions.get(session.id) === session) sessions.delete(session.id);
      return {
        browser_closed: browserClosed,
        proxy_closed: proxyClosed,
        temp_removed: tempRemoved,
        reason,
      };
    })();
    return session.stopping;
  }

  function expiryReason(session, now = Date.now()) {
    if (now >= session.deadlineMs) return "deadline";
    if (now >= session.leaseUntilMs) return "lease_expired";
    return null;
  }

  function scheduleDeadline(session) {
    if (session.deadlineTimer) clearTimeout(session.deadlineTimer);
    const nextExpiry = Math.min(session.deadlineMs, session.leaseUntilMs);
    session.deadlineTimer = setTimeout(() => {
      const reason = expiryReason(session);
      if (reason) stopActive(session, reason).catch(() => {});
      else scheduleDeadline(session);
    }, Math.max(0, nextExpiry - Date.now()));
  }

  async function handle(req, res, pathname) {
    const header = req.headers.authorization || "";
    const expected = `Bearer ${token}`;
    const provided = Buffer.from(String(header));
    const required = Buffer.from(expected);
    const authorized =
      provided.length === required.length && timingSafeEqual(provided, required);
    if (!authorized) {
      sendJson(res, 401, { code: "UNAUTHORIZED", message: "未授权的执行器请求" });
      return;
    }
    if (req.method === "GET" && pathname === `${BASE_PATH}/ready`) {
      if (!readyState.ready) {
        sendJson(res, 503, {
          ready: false,
          starting: Boolean(readyState.starting),
          reason: readyState.reason,
        });
        return;
      }
      sendJson(res, 200, {
        ready: true,
        executor,
        browser_version: executor.browser_version,
        sandbox: true,
        slot_available: sessions.size + preparingTasks.size < capacity,
      });
      return;
    }
    if (req.method === "POST" && pathname === `${BASE_PATH}/sessions/prepare`) {
      if (shuttingDown) {
        sendJson(res, 503, { code: "SHUTTING_DOWN", message: "执行器正在关闭" });
        return;
      }
      if (!readyState.ready) {
        sendJson(res, 503, {
          ready: false,
          code: "NOT_READY",
          starting: Boolean(readyState.starting),
          reason: readyState.reason,
        });
        return;
      }
      const body = await readJsonBody(req);
      if (typeof body.task_id !== "string" || !TASK_ID_PATTERN.test(body.task_id)) {
        sendJson(res, 400, { code: "INVALID_TASK_ID", message: "任务编号无效" });
        return;
      }
      if (!Number.isSafeInteger(body.epoch) || body.epoch < 1) {
        sendJson(res, 400, { code: "INVALID_EPOCH", message: "执行代次无效" });
        return;
      }
      let policy;
      try {
        policy = normalizeHostedPolicy(body.policy);
      } catch (error) {
        sendJson(res, 400, {
          code: "INVALID_POLICY",
          message: sanitize(error.message, secrets),
        });
        return;
      }
      const now = Date.now();
      if (
        !Number.isSafeInteger(body.deadline_ms) ||
        body.deadline_ms <= now ||
        body.deadline_ms > now + MAX_SESSION_MS
      ) {
        sendJson(res, 400, { code: "INVALID_DEADLINE", message: "截止时间无效或超出上限" });
        return;
      }
      const leaseUntil =
        body.lease_until_ms === undefined ? body.deadline_ms : body.lease_until_ms;
      if (
        !Number.isSafeInteger(leaseUntil) ||
        leaseUntil <= now ||
        leaseUntil > body.deadline_ms
      ) {
        sendJson(res, 400, { code: "INVALID_LEASE", message: "租约截止时间无效" });
        return;
      }
      if (sessions.size + preparingTasks.size >= capacity) {
        sendJson(res, 409, { code: "SLOT_BUSY", message: "浏览器名额已被占用" });
        return;
      }
      if (
        preparingTasks.has(body.task_id) ||
        Array.from(sessions.values()).some(
          (active) => active.taskId === body.task_id && !active.stopped,
        )
      ) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "任务已有活动会话" });
        return;
      }
      const loginWaitTimeoutMs =
        body.login_wait_timeout_ms === undefined
          ? null
          : body.login_wait_timeout_ms;
      if (
        loginWaitTimeoutMs !== null &&
        (!Number.isSafeInteger(loginWaitTimeoutMs) || loginWaitTimeoutMs <= 0)
      ) {
        sendJson(res, 400, { code: "INVALID_LOGIN_TIMEOUT", message: "登录等待时限无效" });
        return;
      }
      const lastEpoch = taskEpochs.get(body.task_id);
      if (lastEpoch !== undefined && body.epoch <= lastEpoch) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "执行代次冲突" });
        return;
      }
      if (shuttingDown) {
        sendJson(res, 503, { code: "SHUTTING_DOWN", message: "执行器正在关闭" });
        return;
      }
      let releasePrepare;
      const prepareDone = new Promise((resolve) => {
        releasePrepare = resolve;
      });
      inFlightPrepares.add(prepareDone);
      preparingTasks.add(body.task_id);
      let sessionDir = null;
      let browser = null;
      let isolated = null;
      try {
        sessionDir = await mkdtemp(path.join(tmpRoot, "session-"));
        if (shuttingDown) throw new Error("执行器正在关闭");
        const launched = await launchChromium({ hosted: true, sessionDir });
        browser = launched.browser;
        if (shuttingDown) throw new Error("执行器正在关闭");
        if (!browserVersion) browserVersion = browser.version();
        isolated = await createIsolatedSession(browser, policy, { hosted: true });
        if (shuttingDown) throw new Error("执行器正在关闭");
        const sessionId = `browser_${randomBytes(12).toString("hex")}`;
        const session = {
          id: sessionId,
          taskId: body.task_id,
          epoch: body.epoch,
          policy,
          deadlineMs: body.deadline_ms,
          leaseUntilMs: leaseUntil,
          seq: 0,
          browser,
          session: isolated,
          dir: sessionDir,
          usage: { steps: 0, modelCalls: 0, elapsedMs: 0 },
          startedMs: now,
          deadlineTimer: null,
          stopping: null,
          stopped: false,
          viewers: new Set(),
          viewTimer: null,
          viewBusy: false,
          viewSeq: 0,
          viewState: null,
          viewSentMs: 0,
          viewEnded: false,
          liveSource: null,
          liveSourceStarting: null,
          liveMaskVisible: false,
          maskClear: null,
          liveVerified: null,
          login: null,
          loginWaitTimeoutMs: loginWaitTimeoutMs ?? null,
          loginSafeVersion: null,
          loginSentVersion: 0,
          loginSeedAt: null,
          loginSeeded: false,
          manual: null,
        };
        scheduleDeadline(session);
        sessions.set(sessionId, session);
        rememberTaskEpoch(body.task_id, body.epoch);
        sendJson(res, 200, {
          session_id: sessionId,
          task_id: body.task_id,
          epoch: body.epoch,
          seq: 0,
          executor,
          browser_version: executor.browser_version,
          deadline_ms: session.deadlineMs,
          lease_until_ms: session.leaseUntilMs,
          started_at_ms: session.startedMs,
        });
      } catch (error) {
        if (isolated) await stopSession(isolated).catch(() => {});
        if (browser) await browser.close().catch(() => {});
        if (sessionDir) await rm(sessionDir, { recursive: true, force: true }).catch(() => {});
        sendJson(res, 503, {
          code: shuttingDown ? "SHUTTING_DOWN" : "BROWSER_UNAVAILABLE",
          message: sanitize(error?.message || String(error), secrets),
        });
      } finally {
        preparingTasks.delete(body.task_id);
        inFlightPrepares.delete(prepareDone);
        releasePrepare();
      }
      return;
    }
    const actionMatch = pathname.match(/^\/internal\/browser\/v1\/sessions\/([^/]+)\/actions$/);
    if (req.method === "POST" && actionMatch) {
      const body = await readJsonBody(req);
      const session = sessions.get(actionMatch[1]);
      if (!session || session.stopped) {
        sendJson(res, 404, { code: "SESSION_NOT_FOUND", message: "会话不存在或已结束" });
        return;
      }
      if (session.taskId !== body.task_id || session.epoch !== body.epoch) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "任务或代次冲突" });
        return;
      }
      if (session.stopping) {
        sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
        return;
      }
      const now = Date.now();
      if (now >= session.deadlineMs) {
        await stopActive(session, "deadline");
        sendJson(res, 410, { code: "SESSION_EXPIRED", message: "会话已到达截止时间" });
        return;
      }
      if (now >= session.leaseUntilMs) {
        await stopActive(session, "lease_expired");
        sendJson(res, 410, { code: "SESSION_LEASE_LOST", message: "会话租约已失效" });
        return;
      }
      if (session.login && session.login.phase !== "verified") {
        sendJson(res, 409, {
          code: "LOGIN_REQUIRED",
          message: "等待人工登录，自动化已暂停",
          login: loginPublic(session),
        });
        return;
      }
      if (session.login) clearLogin(session);
      if (session.manual) {
        sendJson(res, 409, {
          code: "MANUAL_CONTROL_ACTIVE",
          message: "页面由人工控制，自动操作已暂停",
        });
        return;
      }
      let currentUrl = "";
      try {
        currentUrl = session.session.page.url();
      } catch {
        currentUrl = "";
      }
      if (currentUrl && currentUrl !== "about:blank") {
        const before = await hostedPageSensitivity(session.session.page, session.policy).catch(
          () => null,
        );
        if (
          !before ||
          !before.allowed ||
          before.uncertain ||
          before.sensitive
        ) {
          if (before?.login === true) {
            enterLoginWait(session, Date.now());
            sendJson(res, 409, {
              code: "LOGIN_REQUIRED",
              message: "等待人工登录，自动化已暂停",
              operations: operationsSnapshot(session),
              login: loginPublic(session),
            });
            return;
          }
          // Navigating to an allowed entry path is how automation leaves a
          // blocked or sensitive page; only non-navigation actions are denied.
          if (body.action?.type !== "open") {
            session.seq += 1;
            session.usage.elapsedMs = Date.now() - session.startedMs;
            sendJson(res, 200, {
              session_id: session.id,
              task_id: session.taskId,
              epoch: session.epoch,
              seq: session.seq,
              deadline_ms: session.deadlineMs,
              lease_until_ms: session.leaseUntilMs,
              result: sensitivityDeniedResult(before),
              operations: operationsSnapshot(session),
              login: loginPublic(session),
            });
            return;
          }
        }
      }
      const checked = validateHostedAction(body.action);
      if (!checked.ok) {
        sendJson(res, 400, { code: "INVALID_ACTION", message: checked.detail });
        return;
      }
      session.seq += 1;
      session.usage.elapsedMs = Date.now() - session.startedMs;
      let result;
      try {
        result = await executeHostedAction(session.session, session.policy, session.usage, checked.action);
      } catch (error) {
        result = {
          ok: false,
          stop_reason: "EXECUTION_ERROR",
          code: "ACTION_FAILED",
          detail: sanitize(error?.message || String(error), secrets),
          durationMs: 0,
        };
      }
      if (session.stopping || session.stopped) {
        sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
        return;
      }
      if (result && result.login_required) {
        enterLoginWait(session, Date.now());
      }
      sendJson(res, 200, {
        session_id: session.id,
        task_id: session.taskId,
        epoch: session.epoch,
        seq: session.seq,
        deadline_ms: session.deadlineMs,
        lease_until_ms: session.leaseUntilMs,
        result,
        operations: operationsSnapshot(session),
        login: loginPublic(session),
      });
      return;
    }
    const framesMatch = pathname.match(/^\/internal\/browser\/v1\/sessions\/([^/]+)\/frames$/);
    if (req.method === "POST" && framesMatch) {
      const body = await readJsonBody(req);
      const session = sessions.get(framesMatch[1]);
      if (!session || session.stopped) {
        sendJson(res, 404, { code: "SESSION_NOT_FOUND", message: "会话不存在或已结束" });
        return;
      }
      if (session.taskId !== body.task_id || session.epoch !== body.epoch) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "任务或代次冲突" });
        return;
      }
      if (session.stopping) {
        sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
        return;
      }
      const unexpected = Object.keys(body).filter(
        (key) => key !== "task_id" && key !== "epoch" && key !== "viewer_id",
      );
      if (unexpected.length > 0) {
        sendJson(res, 400, {
          code: "READ_ONLY",
          message: "只读观看不接受输入或动作",
        });
        return;
      }
      const viewerId = body.viewer_id === undefined ? null : body.viewer_id;
      if (viewerId !== null && (typeof viewerId !== "string" || !VIEWER_ID_PATTERN.test(viewerId))) {
        sendJson(res, 400, { code: "INVALID_VIEWER", message: "观看连接标识无效" });
        return;
      }
      const now = Date.now();
      if (now >= session.deadlineMs) {
        await stopActive(session, "deadline");
        sendJson(res, 410, { code: "SESSION_EXPIRED", message: "会话已到达截止时间" });
        return;
      }
      if (now >= session.leaseUntilMs) {
        await stopActive(session, "lease_expired");
        sendJson(res, 410, { code: "SESSION_LEASE_LOST", message: "会话租约已失效" });
        return;
      }
      addViewer(session, req, res, viewerId);
      return;
    }
    const observeMatch = pathname.match(/^\/internal\/browser\/v1\/sessions\/([^/]+)\/observe$/);
    if (req.method === "POST" && observeMatch) {
      const body = await readJsonBody(req);
      const session = sessions.get(observeMatch[1]);
      if (!session || session.stopped) {
        sendJson(res, 404, { code: "SESSION_NOT_FOUND", message: "会话不存在或已结束" });
        return;
      }
      if (session.taskId !== body.task_id || session.epoch !== body.epoch) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "任务或代次冲突" });
        return;
      }
      if (session.stopping) {
        sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
        return;
      }
      const now = Date.now();
      if (now >= session.deadlineMs) {
        await stopActive(session, "deadline");
        sendJson(res, 410, { code: "SESSION_EXPIRED", message: "会话已到达截止时间" });
        return;
      }
      if (now >= session.leaseUntilMs) {
        await stopActive(session, "lease_expired");
        sendJson(res, 410, { code: "SESSION_LEASE_LOST", message: "会话租约已失效" });
        return;
      }
      if (session.login && session.login.phase !== "verified") {
        sendJson(res, 409, {
          code: "LOGIN_REQUIRED",
          message: "等待人工登录，自动化已暂停",
          login: loginPublic(session),
        });
        return;
      }
      if (session.login) clearLogin(session);
      if (session.manual) {
        sendJson(res, 409, {
          code: "MANUAL_CONTROL_ACTIVE",
          message: "页面由人工控制，自动操作已暂停",
        });
        return;
      }
      session.seq += 1;
      session.usage.elapsedMs = Date.now() - session.startedMs;
      let result;
      try {
        result = await snapshotHostedPage(session.session.page, session.policy);
        const violation = takeSessionViolation(session.session);
        if (violation) {
          result = {
            ok: false,
            code: violation.code,
            stop_reason: violation.stop_reason,
            reason: violation.detail,
          };
        }
      } catch (error) {
        result = {
          ok: false,
          code: "SNAPSHOT_FAILED",
          reason: sanitize(error?.message || String(error), secrets),
        };
      }
      if (session.stopping || session.stopped) {
        sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
        return;
      }
      if (body.include_screenshot === true) {
        let screenshot;
        if (result && result.ok === true && result.sensitive !== true) {
          try {
            screenshot = await captureHostedScreenshot(session.session.page, session.policy);
          } catch {
            screenshot = missingScreenshot("CAPTURE_FAILED", "无法完成截图，未保存截图");
          }
        } else if (result && result.sensitive === true) {
          const login = result.login_required === true;
          screenshot = missingScreenshot(
            login ? "LOGIN_REQUIRED" : "SENSITIVE_PAGE",
            login ? "需要手动登录，未保存截图" : "疑似登录或敏感页面，未保存截图",
          );
        } else {
          screenshot = missingScreenshot(
            typeof result?.code === "string" && result.code ? result.code : "PAGE_NOT_ALLOWED",
            "当前页面不在授权采集范围，未保存截图",
          );
        }
        result = { ...(result || {}), screenshot };
      }
      if (result && result.login_required) {
        enterLoginWait(session, Date.now());
      }
      sendJson(res, 200, {
        session_id: session.id,
        task_id: session.taskId,
        epoch: session.epoch,
        seq: session.seq,
        deadline_ms: session.deadlineMs,
        lease_until_ms: session.leaseUntilMs,
        result,
        operations: operationsSnapshot(session),
        login: loginPublic(session),
      });
      return;
    }
    const loginActionMatch = pathname.match(/^\/internal\/browser\/v1\/sessions\/([^/]+)\/login\/(status|grant|freeze|revoke|input|verify|auto)$/);
    if (req.method === "POST" && loginActionMatch) {
      const body = await readJsonBody(req);
      const session = sessions.get(loginActionMatch[1]);
      const loginAction = loginActionMatch[2];
      if (!session || session.stopped) {
        sendJson(res, 404, { code: "SESSION_NOT_FOUND", message: "会话不存在或已结束" });
        return;
      }
      if (session.taskId !== body.task_id || session.epoch !== body.epoch) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "任务或代次冲突" });
        return;
      }
      if (session.stopping) {
        sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
        return;
      }
      const now = Date.now();
      if (now >= session.deadlineMs) {
        await stopActive(session, "deadline");
        sendJson(res, 410, { code: "SESSION_EXPIRED", message: "会话已到达截止时间" });
        return;
      }
      if (now >= session.leaseUntilMs) {
        await stopActive(session, "lease_expired");
        sendJson(res, 410, { code: "SESSION_LEASE_LOST", message: "会话租约已失效" });
        return;
      }
      if (loginAction === "status") {
        sendJson(res, 200, {
          session_id: session.id,
          task_id: session.taskId,
          epoch: session.epoch,
          seq: session.seq,
          deadline_ms: session.deadlineMs,
          lease_until_ms: session.leaseUntilMs,
          login: loginPublic(session),
        });
        return;
      }
      if (loginAction === "auto") {
        const auto = session.policy?.login?.auto;
        if (!auto) {
          sendJson(res, 409, {
            code: "LOGIN_AUTO_NOT_CONFIGURED",
            message: "站点未配置自动登录策略",
          });
          return;
        }
        if (session.manual) {
          sendJson(res, 409, {
            code: "MANUAL_CONTROL_ACTIVE",
            message: "页面由人工控制，自动操作已暂停",
          });
          return;
        }
        const credentials =
          body.credentials && typeof body.credentials === "object" && !Array.isArray(body.credentials)
            ? body.credentials
            : null;
        const username = credentials?.username;
        const password = credentials?.password;
        if (
          typeof username !== "string" ||
          username.trim().length === 0 ||
          username.length > 200 ||
          typeof password !== "string" ||
          password.length === 0 ||
          password.length > 1024
        ) {
          sendJson(res, 400, {
            code: "INVALID_CREDENTIALS",
            message: "自动登录凭据无效",
          });
          return;
        }
        if (!session.login) enterLoginWait(session, now);
        if (session.login) {
          if (session.login.phase === "controlling") {
            sendJson(res, 409, {
              code: "CONTROLLER_BUSY",
              message: "已有连接持有登录控制",
            });
            return;
          }
          session.login.phase = "verifying";
          session.login.controllerViewerId = null;
          session.login.controlExpiresMs = null;
        }
        let outcome;
        try {
          outcome = await autoLogin(session.session, session.policy, {
            username,
            password,
          });
        } catch {
          outcome = { ok: false, code: "LOGIN_FAILED", detail: "自动登录执行失败" };
        }
        if (session.stopping || session.stopped) {
          sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
          return;
        }
        if (outcome.ok === true && outcome.verified === true) {
          clearLogin(session);
          recordSessionOperation(session.session, {
            kind: "login_auto",
            ok: true,
            duration_ms: Math.round(Number(outcome.durationMs) || 0),
          });
          sendJson(res, 200, {
            session_id: session.id,
            task_id: session.taskId,
            epoch: session.epoch,
            seq: session.seq,
            deadline_ms: session.deadlineMs,
            lease_until_ms: session.leaseUntilMs,
            ok: true,
            verified: true,
            operations: operationsSnapshot(session),
            login: null,
          });
          return;
        }
        const code = typeof outcome.code === "string" && outcome.code ? outcome.code : "LOGIN_FAILED";
        if (session.login) {
          session.login.phase = "waiting";
          session.login.reason = code;
        }
        recordSessionOperation(session.session, {
          kind: "login_auto",
          ok: false,
          code,
        });
        sendJson(res, 200, {
          session_id: session.id,
          task_id: session.taskId,
          epoch: session.epoch,
          seq: session.seq,
          deadline_ms: session.deadlineMs,
          lease_until_ms: session.leaseUntilMs,
          ok: false,
          verified: false,
          code,
          detail: typeof outcome.detail === "string" ? outcome.detail : "自动登录失败",
          operations: operationsSnapshot(session),
          login: loginPublic(session),
        });
        return;
      }
      if (loginAction === "grant" || loginAction === "freeze" || loginAction === "revoke" || loginAction === "input" || loginAction === "verify") {
        const login = session.login;
        if (!login) {
          if (loginAction === "verify") {
            const verified = await verifyLoginIdentity(session.session, session.policy);
            if (verified.ok) {
              sendJson(res, 200, {
                session_id: session.id,
                task_id: session.taskId,
                epoch: session.epoch,
                seq: session.seq,
                ok: true,
                verified: true,
                login: null,
              });
              return;
            }
          }
          if (loginAction === "freeze" || loginAction === "revoke") {
            sendJson(res, 200, {
              session_id: session.id,
              task_id: session.taskId,
              epoch: session.epoch,
              seq: session.seq,
              login: null,
            });
            return;
          }
          sendJson(res, 409, { code: "LOGIN_NOT_ACTIVE", message: "当前没有等待人工登录" });
          return;
        }
        if (loginAction === "grant") {
          if (login.phase === "verifying" || login.phase === "verified") {
            sendJson(res, 409, { code: "LOGIN_STATE_CONFLICT", message: "登录状态不允许接管" });
            return;
          }
          if (now >= login.waitExpiresMs) {
            freezeLogin(session, "LOGIN_TIMEOUT");
            sendJson(res, 410, { code: "LOGIN_EXPIRED", message: "登录等待已超时" });
            return;
          }
          const generation = body.generation;
          const viewerId = body.viewer_id;
          const controlExpires = body.control_expires_ms;
          if (!Number.isSafeInteger(generation) || generation <= login.generation) {
            sendJson(res, 409, { code: "CONTROL_GENERATION_CONFLICT", message: "控制代次冲突" });
            return;
          }
          if (typeof viewerId !== "string" || !VIEWER_ID_PATTERN.test(viewerId)) {
            sendJson(res, 400, { code: "INVALID_VIEWER", message: "控制连接标识无效" });
            return;
          }
          if (
            !Number.isSafeInteger(controlExpires) ||
            controlExpires <= now ||
            controlExpires > session.deadlineMs
          ) {
            sendJson(res, 400, { code: "INVALID_CONTROL_EXPIRES", message: "控制有效期无效" });
            return;
          }
          login.waitExpiresMs = Math.max(login.waitExpiresMs, controlExpires);
          login.generation = generation;
          login.phase = "controlling";
          login.controllerViewerId = viewerId;
          login.controlExpiresMs = controlExpires;
          login.inputSeq = 0;
          login.reason = null;
          session.loginSentVersion = 0;
          session.loginSeeded = false;
          session.loginSeedAt = Date.now();
          recordSessionOperation(session.session, {
            kind: "login_control",
            control: "grant",
            generation,
            ok: true,
          });
          sendJson(res, 200, {
            session_id: session.id,
            task_id: session.taskId,
            epoch: session.epoch,
            seq: session.seq,
            login: loginPublic(session),
          });
          return;
        }
        if (loginAction === "freeze" || loginAction === "revoke") {
          if (
            body.generation !== undefined &&
            body.generation !== login.generation
          ) {
            sendJson(res, 409, { code: "CONTROL_GENERATION_CONFLICT", message: "控制代次冲突" });
            return;
          }
          freezeLogin(session, loginAction === "revoke" ? "CONTROL_REVOKED" : "CONTROL_FROZEN");
          recordSessionOperation(session.session, {
            kind: "login_control",
            control: loginAction,
            generation: login.generation,
            ok: true,
            reason: login.reason,
          });
          sendJson(res, 200, {
            session_id: session.id,
            task_id: session.taskId,
            epoch: session.epoch,
            seq: session.seq,
            login: loginPublic(session),
          });
          return;
        }
        if (loginAction === "input") {
          const generation = body.generation;
          const seq = body.seq;
          if (now >= login.waitExpiresMs) {
            freezeLogin(session, "LOGIN_TIMEOUT");
            sendJson(res, 410, { code: "LOGIN_EXPIRED", message: "登录等待已超时" });
            return;
          }
          if (
            login.phase !== "controlling" ||
            !login.controllerViewerId
          ) {
            sendJson(res, 409, { code: "LOGIN_NOT_CONTROLLING", message: "当前连接不持有输入控制" });
            return;
          }
          if (!Number.isSafeInteger(generation) || generation !== login.generation) {
            sendJson(res, 409, { code: "CONTROL_GENERATION_CONFLICT", message: "控制代次冲突" });
            return;
          }
          if (now >= login.controlExpiresMs) {
            freezeLogin(session, "CONTROL_EXPIRED");
            sendJson(res, 410, { code: "CONTROL_EXPIRED", message: "控制有效期已过" });
            return;
          }
          if (!Number.isSafeInteger(seq) || seq !== login.inputSeq + 1) {
            sendJson(res, 409, {
              code: "INPUT_SEQ_MISMATCH",
              message: "输入序号不匹配",
              input_seq: login.inputSeq,
              login: loginPublic(session),
            });
            return;
          }
          const checkedInput = validateLoginInput(body.input, viewportFor(session));
          if (!checkedInput.ok) {
            recordSessionOperation(session.session, {
              kind: "login_input",
              input: summarizeLoginInput(body.input),
              ok: false,
              code: "INVALID_INPUT",
            });
            sendJson(res, 400, {
              code: "INVALID_INPUT",
              message: checkedInput.detail,
              input_seq: login.inputSeq,
              login: loginPublic(session),
            });
            return;
          }
          login.inputSeq = seq;
          if (Number.isSafeInteger(body.control_expires_ms)) {
            login.controlExpiresMs = Math.min(
              Math.max(login.controlExpiresMs || 0, body.control_expires_ms),
              login.waitExpiresMs,
              session.deadlineMs,
            );
          }
          let applied;
          try {
            applied = await applyLoginInput(session.session, session.policy, checkedInput.input);
          } catch {
            applied = { ok: false, code: "INPUT_FAILED", detail: "输入未能执行" };
          }
          if (session.stopping || session.stopped) {
            sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
            return;
          }
          if (!applied.ok) {
            recordSessionOperation(session.session, {
              kind: "login_input",
              input_seq: seq,
              input: summarizeLoginInput(checkedInput.input),
              ok: false,
              code: applied.code || "INPUT_FAILED",
            });
            sendJson(res, 400, {
              code: applied.code || "INPUT_FAILED",
              message: applied.detail || "输入未能执行",
              operations: operationsSnapshot(session),
              login: loginPublic(session),
            });
            return;
          }
          recordSessionOperation(session.session, {
            kind: "login_input",
            input_seq: seq,
            input: summarizeLoginInput(checkedInput.input),
            ok: true,
          });
          sendJson(res, 200, {
            session_id: session.id,
            task_id: session.taskId,
            epoch: session.epoch,
            seq: session.seq,
            ok: true,
            input_seq: seq,
            operations: operationsSnapshot(session),
            login: loginPublic(session),
          });
          return;
        }
        if (loginAction === "verify") {
          login.phase = "verifying";
          login.controllerViewerId = null;
          login.controlExpiresMs = null;
          const result = await verifyLoginIdentity(session.session, session.policy);
          if (session.stopping || session.stopped) {
            sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
            return;
          }
          if (result.ok) {
            clearLogin(session);
            recordSessionOperation(session.session, {
              kind: "login_control",
              control: "verify",
              ok: true,
              verified: true,
            });
            sendJson(res, 200, {
              session_id: session.id,
              task_id: session.taskId,
              epoch: session.epoch,
              seq: session.seq,
              ok: true,
              verified: true,
              operations: operationsSnapshot(session),
              login: null,
            });
            return;
          }
          login.phase = "waiting";
          login.reason = result.code || "IDENTITY_UNVERIFIABLE";
          recordSessionOperation(session.session, {
            kind: "login_control",
            control: "verify",
            ok: false,
            verified: false,
            code: login.reason,
          });
          sendJson(res, 200, {
            session_id: session.id,
            task_id: session.taskId,
            epoch: session.epoch,
            seq: session.seq,
            ok: false,
            verified: false,
            code: login.reason,
            operations: operationsSnapshot(session),
            login: loginPublic(session),
          });
          return;
        }
      }
      sendJson(res, 400, { code: "INVALID_LOGIN_ACTION", message: "未知登录操作" });
      return;
    }
    const manualActionMatch = pathname.match(
      /^\/internal\/browser\/v1\/sessions\/([^/]+)\/manual\/(grant|freeze|revoke|input|verify)$/,
    );
    if (req.method === "POST" && manualActionMatch) {
      const body = await readJsonBody(req);
      const session = sessions.get(manualActionMatch[1]);
      const manualAction = manualActionMatch[2];
      if (!session || session.stopped) {
        sendJson(res, 404, { code: "SESSION_NOT_FOUND", message: "会话不存在或已结束" });
        return;
      }
      if (session.taskId !== body.task_id || session.epoch !== body.epoch) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "任务或代次冲突" });
        return;
      }
      if (session.stopping) {
        sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
        return;
      }
      const now = Date.now();
      if (now >= session.deadlineMs) {
        await stopActive(session, "deadline");
        sendJson(res, 410, { code: "SESSION_EXPIRED", message: "会话已到达截止时间" });
        return;
      }
      if (now >= session.leaseUntilMs) {
        await stopActive(session, "lease_expired");
        sendJson(res, 410, { code: "SESSION_LEASE_LOST", message: "会话租约已失效" });
        return;
      }
      const common = {
        session_id: session.id,
        task_id: session.taskId,
        epoch: session.epoch,
        seq: session.seq,
      };
      if (manualAction === "grant") {
        if (session.login && session.login.phase !== "verified") {
          sendJson(res, 409, {
            code: "LOGIN_STATE_CONFLICT",
            message: "登录接管优先，不能授予页面控制",
          });
          return;
        }
        const generation = body.generation;
        const viewerId = body.viewer_id;
        const controlExpires = body.control_expires_ms;
        const previousGeneration = session.manual?.generation ?? 0;
        if (!Number.isSafeInteger(generation) || generation <= previousGeneration) {
          sendJson(res, 409, { code: "CONTROL_GENERATION_CONFLICT", message: "控制代次冲突" });
          return;
        }
        if (typeof viewerId !== "string" || !VIEWER_ID_PATTERN.test(viewerId)) {
          sendJson(res, 400, { code: "INVALID_VIEWER", message: "控制连接标识无效" });
          return;
        }
        if (
          !Number.isSafeInteger(controlExpires) ||
          controlExpires <= now ||
          controlExpires > session.deadlineMs
        ) {
          sendJson(res, 400, {
            code: "INVALID_CONTROL_EXPIRES",
            message: "控制有效期无效",
          });
          return;
        }
        session.manual = {
          phase: "controlling",
          generation,
          controllerViewerId: viewerId,
          controlExpiresMs: controlExpires,
          inputSeq: 0,
          reason: null,
        };
        recordSessionOperation(session.session, {
          kind: "manual_control",
          control: "grant",
          generation,
          ok: true,
        });
        sendJson(res, 200, { ...common, ok: true });
        return;
      }
      if (manualAction === "freeze" || manualAction === "revoke") {
        const manual = session.manual;
        if (
          manual &&
          body.generation !== undefined &&
          body.generation !== manual.generation
        ) {
          sendJson(res, 409, { code: "CONTROL_GENERATION_CONFLICT", message: "控制代次冲突" });
          return;
        }
        if (manualAction === "revoke") {
          session.manual = null;
        } else if (manual) {
          manual.phase = "waiting";
          manual.controllerViewerId = null;
          manual.controlExpiresMs = null;
          manual.reason = "CONTROL_FROZEN";
        }
        recordSessionOperation(session.session, {
          kind: "manual_control",
          control: manualAction,
          generation: manual?.generation ?? null,
          ok: true,
        });
        sendJson(res, 200, { ...common, ok: true });
        return;
      }
      if (manualAction === "verify") {
        if (session.login && session.login.phase !== "verified") {
          sendJson(res, 200, {
            ...common,
            ok: false,
            code: "LOGIN_REQUIRED",
            login: loginPublic(session),
          });
          return;
        }
        let current = "";
        try {
          current = session.session.page.url();
        } catch {
          current = "";
        }
        if (!current || current === "about:blank") {
          sendJson(res, 200, { ...common, ok: false, code: "SITE_NOT_ALLOWED" });
          return;
        }
        const violation = takeSessionViolation(session.session);
        if (violation) {
          sendJson(res, 200, {
            ...common,
            ok: false,
            code: violation.code || "NETWORK_OUT_OF_SCOPE",
            detail: violation.detail,
          });
          return;
        }
        if (!pageAllowed(session.policy, current)) {
          sendJson(res, 200, {
            ...common,
            ok: false,
            code: pageOriginAllowed(session.policy, current)
              ? "DENIED_PATH"
              : "OUT_OF_SCOPE_ORIGIN",
          });
          return;
        }
        const sensitivity = await hostedPageSensitivity(session.session.page, session.policy).catch(
          () => null,
        );
        if (!sensitivity || !sensitivity.allowed || sensitivity.uncertain) {
          sendJson(res, 200, { ...common, ok: false, code: "PAGE_NOT_ALLOWED" });
          return;
        }
        if (sensitivity.login === true) {
          if (session.policy?.login) {
            enterLoginWait(session, Date.now());
            sendJson(res, 200, {
              ...common,
              ok: false,
              code: "LOGIN_REQUIRED",
              login: loginPublic(session),
            });
          } else {
            sendJson(res, 200, { ...common, ok: false, code: "SENSITIVE_PAGE" });
          }
          return;
        }
        if (sensitivity.sensitive) {
          sendJson(res, 200, { ...common, ok: false, code: "SENSITIVE_PAGE" });
          return;
        }
        if (session.policy?.login) {
          const identity = await verifyLoginIdentity(session.session, session.policy);
          if (!identity.ok) {
            sendJson(res, 200, {
              ...common,
              ok: false,
              code: identity.code || "IDENTITY_UNVERIFIABLE",
            });
            return;
          }
        }
        recordSessionOperation(session.session, {
          kind: "manual_control",
          control: "verify",
          ok: true,
          verified: true,
        });
        sendJson(res, 200, { ...common, ok: true, verified: true });
        return;
      }
      if (manualAction === "input") {
        const manual = session.manual;
        if (
          !manual ||
          manual.phase !== "controlling" ||
          !manual.controllerViewerId
        ) {
          sendJson(res, 409, {
            code: "MANUAL_NOT_CONTROLLING",
            message: "当前连接不持有页面输入控制",
          });
          return;
        }
        const generation = body.generation;
        const seq = body.seq;
        if (!Number.isSafeInteger(generation) || generation !== manual.generation) {
          sendJson(res, 409, { code: "CONTROL_GENERATION_CONFLICT", message: "控制代次冲突" });
          return;
        }
        if (now >= manual.controlExpiresMs) {
          manual.phase = "waiting";
          manual.controllerViewerId = null;
          manual.controlExpiresMs = null;
          manual.reason = "CONTROL_EXPIRED";
          sendJson(res, 410, { code: "CONTROL_EXPIRED", message: "控制有效期已过" });
          return;
        }
        if (!Number.isSafeInteger(seq) || seq !== manual.inputSeq + 1) {
          sendJson(res, 409, {
            code: "INPUT_SEQ_MISMATCH",
            message: "输入序号不匹配",
            input_seq: manual.inputSeq,
          });
          return;
        }
        const checkedInput = validateLoginInput(body.input, viewportFor(session));
        if (!checkedInput.ok) {
          recordSessionOperation(session.session, {
            kind: "manual_input",
            input_seq: seq,
            ok: false,
            code: "INVALID_INPUT",
          });
          sendJson(res, 400, {
            code: "INVALID_INPUT",
            message: checkedInput.detail,
            input_seq: manual.inputSeq,
          });
          return;
        }
        manual.inputSeq = seq;
        if (Number.isSafeInteger(body.control_expires_ms)) {
          manual.controlExpiresMs = Math.min(
            Math.max(manual.controlExpiresMs || 0, body.control_expires_ms),
            session.deadlineMs,
          );
        }
        let applied;
        try {
          applied = await applyManualInput(
            session.session,
            session.policy,
            checkedInput.input,
          );
        } catch {
          applied = { ok: false, code: "INPUT_FAILED", detail: "输入未能执行" };
        }
        if (session.stopping || session.stopped) {
          sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
          return;
        }
        recordSessionOperation(session.session, {
          kind: "manual_input",
          input_seq: seq,
          input_kind: checkedInput.input.kind,
          ok: applied.ok === true,
          code: applied.ok === true ? null : applied.code || "INPUT_FAILED",
        });
        if (!applied.ok) {
          if (applied.code === "LOGIN_REQUIRED" && session.policy?.login) {
            enterLoginWait(session, Date.now());
          }
          session.manual = null;
          sendJson(res, 200, {
            ...common,
            ok: false,
            code: applied.code || "INPUT_FAILED",
            detail: applied.detail || "输入未能执行",
            input_seq: seq,
            operations: operationsSnapshot(session),
            login: loginPublic(session),
          });
          return;
        }
        sendJson(res, 200, {
          ...common,
          ok: true,
          input_seq: seq,
          operations: operationsSnapshot(session),
          login: loginPublic(session),
        });
        return;
      }
      sendJson(res, 400, { code: "INVALID_MANUAL_ACTION", message: "未知页面控制操作" });
      return;
    }
    const renewMatch = pathname.match(/^\/internal\/browser\/v1\/sessions\/([^/]+)\/renew$/);
    if (req.method === "POST" && renewMatch) {
      const body = await readJsonBody(req);
      const session = sessions.get(renewMatch[1]);
      if (!session || session.stopped) {
        sendJson(res, 404, { code: "SESSION_NOT_FOUND", message: "会话不存在或已结束" });
        return;
      }
      if (session.taskId !== body.task_id || session.epoch !== body.epoch) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "任务或代次冲突" });
        return;
      }
      if (session.stopping) {
        sendJson(res, 410, { code: "SESSION_STOPPING", message: "会话正在结束" });
        return;
      }
      const now = Date.now();
      if (now >= session.deadlineMs) {
        await stopActive(session, "deadline");
        sendJson(res, 410, { code: "SESSION_EXPIRED", message: "会话已到达截止时间" });
        return;
      }
      if (now >= session.leaseUntilMs) {
        await stopActive(session, "lease_expired");
        sendJson(res, 410, { code: "SESSION_LEASE_LOST", message: "会话租约已失效" });
        return;
      }
      let newDeadline = session.deadlineMs;
      if (body.deadline_ms !== undefined) {
        if (
          !Number.isSafeInteger(body.deadline_ms) ||
          body.deadline_ms <= now ||
          body.deadline_ms > session.startedMs + MAX_SESSION_MS
        ) {
          sendJson(res, 400, { code: "INVALID_DEADLINE", message: "截止时间无效或超出上限" });
          return;
        }
        newDeadline = body.deadline_ms;
      }
      const newLease =
        body.lease_until_ms === undefined ? newDeadline : body.lease_until_ms;
      if (
        !Number.isSafeInteger(newLease) ||
        newLease <= now ||
        newLease > newDeadline
      ) {
        sendJson(res, 400, { code: "INVALID_LEASE", message: "租约截止时间无效" });
        return;
      }
      session.deadlineMs = newDeadline;
      session.leaseUntilMs = newLease;
      scheduleDeadline(session);
      sendJson(res, 200, {
        session_id: session.id,
        task_id: session.taskId,
        epoch: session.epoch,
        seq: session.seq,
        deadline_ms: session.deadlineMs,
        lease_until_ms: session.leaseUntilMs,
      });
      return;
    }
    const stopMatch = pathname.match(/^\/internal\/browser\/v1\/sessions\/([^/]+)\/stop$/);
    if (req.method === "POST" && stopMatch) {
      const body = await readJsonBody(req);
      const session = sessions.get(stopMatch[1]);
      if (!session || session.stopped) {
        sendJson(res, 404, { code: "SESSION_NOT_FOUND", message: "会话不存在或已结束" });
        return;
      }
      if (session.taskId !== body.task_id || session.epoch !== body.epoch) {
        sendJson(res, 409, { code: "CONFLICTING_EPOCH", message: "任务或代次冲突" });
        return;
      }
      const cleanup = await stopActive(session, "stopped");
      sendJson(res, 200, {
        session_id: session.id,
        task_id: session.taskId,
        epoch: session.epoch,
        stopped: true,
        seq: session.seq,
        cleanup,
      });
      return;
    }
    sendJson(res, 404, { code: "NOT_FOUND", message: "未知的执行器接口" });
  }

  const server = http.createServer((req, res) => {
    let pathname = null;
    try {
      pathname = new URL(req.url || "/", "http://executor.invalid").pathname;
    } catch {
      pathname = null;
    }
    handle(req, res, pathname).catch((error) => {
      const status = Number.isInteger(error?.statusCode) ? error.statusCode : 500;
      const code = typeof error?.code === "string" ? error.code : "EXECUTOR_ERROR";
      sendJson(res, status, {
        code,
        message: sanitize(error?.message || "执行器内部错误", secrets),
      });
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, bind, () => resolve());
  });
  await preflight();
  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;
  const hostForUrl = bind === "0.0.0.0" || bind === "::" ? "127.0.0.1" : bind;
  const reaper = setInterval(() => {
    for (const session of Array.from(sessions.values())) {
      if (session.stopped || session.stopping) continue;
      const reason = expiryReason(session);
      if (reason) stopActive(session, reason).catch(() => {});
    }
  }, 100);
  reaper.unref?.();

  return {
    url: `http://${hostForUrl}:${actualPort}`,
    port: actualPort,
    token,
    readyState: () => readyState,
    async stop() {
      shuttingDown = true;
      clearInterval(reaper);
      await Promise.all(Array.from(inFlightPrepares));
      await Promise.all(
        Array.from(sessions.values()).map((session) =>
          stopActive(session, "shutdown").catch(() => {}),
        ),
      );
      const closed = new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
      await closed;
    },
  };
}
