import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startHostedExecutor } from "../executor/service.js";
import { startTestSite } from "../testsite/site.mjs";

async function startExecutor(t) {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "test-lens-login-"));
  const service = await startHostedExecutor({
    token: randomBytes(16).toString("hex"),
    bind: "127.0.0.1",
    port: 0,
    tmpRoot,
  });
  t.after(async () => {
    await service.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });
  return { service, tmpRoot };
}

function executorRequest(service, method, pathname, body) {
  const headers = { Accept: "application/json", Authorization: `Bearer ${service.token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return fetch(`${service.url}${pathname}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  }).then(async (response) => ({
    status: response.status,
    json: await response.json().catch(() => null),
  }));
}

function loginPolicy(origin) {
  return {
    entry_url: `${origin}/login`,
    allowed_origins: [origin],
    login: {
      page_paths: ["/login"],
      page_selectors: ["[data-testid=login-form]"],
      allowed_origins: [origin],
      allowed_requests: [{ method: "POST", path: "/login" }],
      identity: {
        account_selector: "[data-testid=identity-account]",
        account: "alice",
        workspace_selector: "[data-testid=identity-workspace]",
        workspace: "测试空间",
      },
    },
  };
}

async function openSession(service, origin, loginExtra = {}, policyExtra = {}) {
  const base = loginPolicy(origin);
  const policy = {
    ...base,
    ...policyExtra,
    login: { ...base.login, ...loginExtra },
  };
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: `task-${randomBytes(4).toString("hex")}`,
    epoch: 1,
    policy,
    deadline_ms: Date.now() + 30_000,
    login_wait_timeout_ms: 20_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const call = (endpoint, body = {}) =>
    executorRequest(
      service,
      "POST",
      `/internal/browser/v1/sessions/${session.session_id}/${endpoint}`,
      { task_id: session.task_id, epoch: session.epoch, ...body },
    );
  return {
    session,
    act: (action) => call("actions", { action }),
    observe: (body) => call("observe", body),
    stop: () => call("stop"),
    grant: (body) => call("login/grant", body),
    freeze: (body) => call("login/freeze", body),
    input: (body) => call("login/input", body),
    verify: () => call("login/verify"),
    status: () => call("login/status"),
    loginAuto: (credentials) => call("login/auto", { credentials }),
  };
}

async function waitUntil(check, message, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`${message}${last ? `: ${last.message}` : ""}`);
}


function frameRequest(service, session, extra = {}, signal) {
  return fetch(`${service.url}/internal/browser/v1/sessions/${session.session_id}/frames`, {
    method: "POST",
    headers: {
      Accept: "application/x-ndjson",
      Authorization: `Bearer ${service.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ task_id: session.task_id, epoch: session.epoch, ...extra }),
    signal,
  });
}

function messageReader(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const queue = [];
  let buffer = "";
  let done = false;
  let pending = null;
  async function fill(timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (queue.length === 0 && !done && Date.now() < deadline) {
      if (!pending) pending = reader.read();
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve("timeout"), Math.max(1, deadline - Date.now()));
      });
      const result = await Promise.race([pending, timeout]);
      clearTimeout(timer);
      if (result === "timeout") return false;
      pending = null;
      if (result.done) {
        done = true;
        return false;
      }
      buffer += decoder.decode(result.value, { stream: true });
      let index = buffer.indexOf("\n");
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) queue.push(JSON.parse(line));
        index = buffer.indexOf("\n");
      }
    }
    return queue.length > 0;
  }
  return {
    async take(predicate, timeoutMs = 5000) {
      const seen = [];
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        while (queue.length > 0) {
          const message = queue.shift();
          seen.push(message);
          if (predicate(message, seen)) return { found: true, messages: seen };
        }
        await fill(Math.max(1, deadline - Date.now()));
      }
      return { found: false, messages: seen };
    },
    async collectFor(ms) {
      const seen = [];
      const deadline = Date.now() + ms;
      while (true) {
        while (queue.length > 0) seen.push(queue.shift());
        const remaining = deadline - Date.now();
        if (remaining <= 0 || done) break;
        await fill(remaining);
      }
      return seen;
    },
    async close() {
      await reader.cancel().catch(() => {});
    },
  };
}

async function loginAs(ctx, { username, password, otp = "" }) {
  const generation = 1;
  const viewerId = `viewer-${randomBytes(4).toString("hex")}`;
  const granted = await ctx.grant({
    viewer_id: viewerId,
    generation,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(granted.status, 200, JSON.stringify(granted.json));
  const inputs = [
    { kind: "click", x: 210, y: 115 },
    { kind: "text", text: username },
    { kind: "click", x: 210, y: 165 },
    { kind: "text", text: password },
  ];
  if (otp) inputs.push({ kind: "click", x: 210, y: 215 }, { kind: "text", text: otp });
  inputs.push({ kind: "click", x: 160, y: 268 });
  let seq = 0;
  const replies = [];
  for (const input of inputs) {
    seq += 1;
    const response = await ctx.input({ generation, seq, input });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    replies.push(response.json);
    await new Promise((resolve) => setTimeout(resolve, 70));
  }
  await waitUntil(async () => {
    const check = await ctx.verify();
    return check.json?.verified === true;
  }, "登录后身份核验未通过");
  const verified = await ctx.verify();
  assert.equal(verified.status, 200, JSON.stringify(verified.json));
  assert.equal(verified.json.verified, true, JSON.stringify(verified.json));
  return { viewerId, replies, verified: verified.json };
}

test("same_tab_after_handoff", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { service } = await startExecutor(t);
  const ctx = await openSession(service, site.origin);
  const tag = `tab-${randomBytes(6).toString("hex")}`;

  let response = await ctx.act({ type: "open", path: `/login?tag=${tag}` });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  assert.equal(response.json.result.login_required, true, "登录页应进入等待登录");
  const status = await ctx.status();
  assert.equal(status.json.login.state, "waiting");

  const viewerId = `viewer-${randomBytes(4).toString("hex")}`;
  const generation = 1;
  response = await ctx.grant({
    viewer_id: viewerId,
    generation,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.login.state, "controlling");

  const click = (x, y) => ({ kind: "click", x, y });
  const inputs = [
    click(210, 115),
    { kind: "text", text: "alice" },
    click(210, 165),
    { kind: "text", text: "alice-password-1" },
    click(210, 215),
    { kind: "text", text: "123456" },
    click(160, 268),
  ];
  let seq = 0;
  for (const input of inputs) {
    seq += 1;
    response = await ctx.input({ generation, seq, input });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  await waitUntil(async () => {
    const check = await ctx.verify();
    return check.json?.verified === true;
  }, "登录后身份核验未通过");

  await ctx.freeze({ generation });
  const verified = await ctx.verify();
  assert.equal(verified.status, 200, JSON.stringify(verified.json));
  assert.equal(verified.json.verified, true, JSON.stringify(verified.json));

  response = await ctx.act({ type: "read", target: { testid: "tab-tag" } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  assert.equal(response.json.result.text, tag, "同标签页随机标记在接管前后应相同");
  response = await ctx.act({ type: "read", target: { testid: "app-marker" } });
  assert.equal(response.json.result.text, "应用标记");
  assert.deepEqual(site.writes, ["POST /login"]);
  assert.equal(await ctx.stop().then((r) => r.json.cleanup.temp_removed), true);
});

test("no_automation_during_login", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { service } = await startExecutor(t);
  const ctx = await openSession(service, site.origin);
  let response = await ctx.act({ type: "open", path: "/login" });
  assert.equal(response.json.result.login_required, true, JSON.stringify(response.json.result));
  const requestsBeforeWaiting = site.requests.length;

  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await frameRequest(service, ctx.session, {}, controller.signal);
  assert.equal(stream.status, 200);
  const reader = messageReader(stream);
  try {
    const waiting = await reader.take(
      (message) => message.type === "state" && message.state === "waiting_login",
      3000,
    );
    assert.equal(waiting.found, true, JSON.stringify(waiting.messages));
    const quiet = await reader.collectFor(800);
    assert.ok(
      [...waiting.messages, ...quiet].every((message) => message.type !== "frame"),
      "等待登录期间普通观看不得收到登录画面帧",
    );
  } finally {
    await reader.close();
  }

  response = await ctx.act({ type: "read", target: { testid: "login-marker" } });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "LOGIN_REQUIRED");
  response = await ctx.observe();
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "LOGIN_REQUIRED");
  assert.equal(site.requests.length, requestsBeforeWaiting, "等待登录期间不得继续自动访问页面");
  assert.deepEqual(site.writes, []);

  const viewerId = `viewer-${randomBytes(4).toString("hex")}`;
  response = await ctx.grant({
    viewer_id: viewerId,
    generation: 1,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const loginStream = await frameRequest(
    service,
    ctx.session,
    { viewer_id: viewerId },
    controller.signal,
  );
  assert.equal(loginStream.status, 200);
  const loginReader = messageReader(loginStream);
  try {
    const frame = await loginReader.take((message) => message.type === "frame", 4000);
    assert.equal(frame.found, true, "控制者应能收到临时登录画面");
    const first = frame.messages.find((message) => message.type === "frame");
    const bytes = Buffer.from(first.data_base64, "base64");
    assert.equal(bytes.subarray(0, 2).toString("hex"), "ffd8");
  } finally {
    await loginReader.close();
  }
  await ctx.input({
    generation: 1,
    seq: 1,
    input: { kind: "click", x: 210, y: 115 },
  });
  for (const [seq, input] of [
    [2, { kind: "text", text: "alice" }],
    [3, { kind: "click", x: 210, y: 165 }],
    [4, { kind: "text", text: "alice-password-1" }],
    [5, { kind: "click", x: 160, y: 268 }],
  ]) {
    const typed = await ctx.input({ generation: 1, seq, input });
    assert.equal(typed.status, 200, JSON.stringify(typed.json));
    await new Promise((resolve) => setTimeout(resolve, 70));
  }
  await ctx.freeze({ generation: 1 });
  response = await ctx.verify();
  assert.equal(response.json.verified, true, JSON.stringify(response.json));
  const requestsBeforeResume = site.requests.length;
  response = await ctx.act({ type: "click", target: { testid: "app-action" } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  await waitUntil(
    () => site.requests.filter((item) => item === "GET /app-action").length >= 1,
    "交还并核验后应恢复自动化访问同一页面",
  );
  assert.ok(site.requests.length > requestsBeforeResume);
  assert.deepEqual(site.writes, ["POST /login"]);
  const stopped = await ctx.stop();
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("login_data_never_recorded", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { service, tmpRoot } = await startExecutor(t);
  const ctx = await openSession(service, site.origin);
  const otp = `OTP-SECRET-${randomBytes(4).toString("hex")}`;
  const tabTag = `TAB-SECRET-${randomBytes(4).toString("hex")}`;
  let response = await ctx.act({ type: "open", path: `/login?tag=${tabTag}` });
  assert.equal(response.status, 200);
  const transcript = [JSON.stringify(response.json)];
  assert.equal(response.json.result.login_required, true);

  const viewerId = `viewer-${randomBytes(4).toString("hex")}`;
  response = await ctx.grant({
    viewer_id: viewerId,
    generation: 1,
    control_expires_ms: Date.now() + 15_000,
  });
  transcript.push(JSON.stringify(response.json));
  const controller = new AbortController();
  t.after(() => controller.abort());
  const loginStream = await frameRequest(
    service,
    ctx.session,
    { viewer_id: viewerId },
    controller.signal,
  );
  const loginReader = messageReader(loginStream);
  let frameMessages = [];
  try {
    const frame = await loginReader.take((message) => message.type === "frame", 4000);
    assert.equal(frame.found, true);
    frameMessages = frame.messages;
  } finally {
    await loginReader.close();
  }
  const inputs = [
    { kind: "click", x: 210, y: 115 },
    { kind: "text", text: "alice" },
    { kind: "click", x: 210, y: 165 },
    { kind: "text", text: "alice-password-1" },
    { kind: "click", x: 210, y: 215 },
    { kind: "text", text: otp },
    { kind: "click", x: 160, y: 268 },
  ];
  let seq = 0;
  for (const input of inputs) {
    seq += 1;
    response = await ctx.input({ generation: 1, seq, input });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    transcript.push(JSON.stringify(response.json));
    await new Promise((resolve) => setTimeout(resolve, 70));
  }
  const status = await ctx.status();
  transcript.push(JSON.stringify(status.json));
  await ctx.freeze({ generation: 1 });
  const verify = await ctx.verify();
  assert.equal(verify.json.verified, true, JSON.stringify(verify.json));
  transcript.push(JSON.stringify(verify.json));
  response = await ctx.act({ type: "read", target: { testid: "app-marker" } });
  assert.equal(response.json.result.text, "应用标记");
  transcript.push(JSON.stringify(response.json));

  const forbidden = ["alice-password-1", otp, "LOGIN-REDIRECT-SECRET", "tl_session", "sid-"];
  const wire = `${transcript.join("\n")}\n${JSON.stringify(frameMessages)}`;
  for (const marker of forbidden) {
    assert.equal(wire.includes(marker), false, `响应不得包含敏感标记: ${marker}`);
  }
  assert.equal(await ctx.stop().then((r) => r.json.cleanup.temp_removed), true);
  assert.deepEqual(await readdir(tmpRoot), [], "会话结束后临时目录应清理，不保留登录态缓存");
});


test("manual_control_enters_protected_login_flow", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { service } = await startExecutor(t);
  const policy = loginPolicy(site.origin);
  policy.entry_url = `${site.origin}/`;
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: `task-${randomBytes(4).toString("hex")}`,
    epoch: 1,
    policy,
    deadline_ms: Date.now() + 30_000,
    login_wait_timeout_ms: 20_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const call = (endpoint, body = {}) =>
    executorRequest(
      service,
      "POST",
      `/internal/browser/v1/sessions/${session.session_id}/${endpoint}`,
      { task_id: session.task_id, epoch: session.epoch, ...body },
    );
  let response = await call("actions", { action: { type: "open", path: "/checkout" } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  const viewerId = `viewer-${randomBytes(4).toString("hex")}`;
  response = await call("manual/grant", {
    viewer_id: viewerId,
    generation: 1,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await call("manual/input", {
    generation: 1,
    seq: 1,
    input: { kind: "key", key: "Tab" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, true, JSON.stringify(response.json));
  response = await call("manual/input", {
    generation: 1,
    seq: 2,
    input: { kind: "key", key: "Tab" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, true, JSON.stringify(response.json));
  response = await call("manual/input", {
    generation: 1,
    seq: 3,
    input: { kind: "key", key: "Enter" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, false, JSON.stringify(response.json));
  assert.equal(response.json.code, "LOGIN_REQUIRED");
  assert.equal(response.json.login.state, "waiting");
  const status = await call("login/status");
  assert.equal(status.json.login.state, "waiting");

  // 进入登录页后人工页面控制已清除，需通过受保护登录流程核验。
  response = await call("manual/input", {
    generation: 1,
    seq: 4,
    input: { kind: "key", key: "Tab" },
  });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "MANUAL_NOT_CONTROLLING");
  response = await call("login/grant", {
    viewer_id: viewerId,
    generation: 2,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await call("login/verify");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.verified, false, JSON.stringify(response.json));
  assert.equal(response.json.code, "LOGIN_INCOMPLETE");
  assert.equal(await call("stop").then((r) => r.json.cleanup.temp_removed), true);
});

test("auto_login_fills_form_verifies_identity_and_hides_credentials", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { service } = await startExecutor(t);
  const ctx = await openSession(service, site.origin, {
    auto: {
      credential_ref: "alice",
      username_selector: "#username",
      password_selector: "#password",
      submit_selector: "#submit",
      success_path: "/app",
      timeout_ms: 5000,
    },
  });
  let response = await ctx.act({ type: "open", path: "/login" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.login_required, true);

  response = await ctx.loginAuto({ username: "alice", password: "alice-password-1" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, true, JSON.stringify(response.json));
  assert.equal(response.json.verified, true, JSON.stringify(response.json));
  assert.equal(response.json.login, null);
  assert.doesNotMatch(JSON.stringify(response.json), /alice-password-1/);
  assert.equal((await ctx.status()).json.login, null);

  response = await ctx.act({ type: "read", target: { testid: "app-marker" } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  assert.equal(response.json.result.text, "应用标记");
  const operations = JSON.stringify(response.json.operations);
  assert.match(operations, /login_auto/);
  assert.doesNotMatch(operations, /alice-password-1/);
  assert.deepEqual(site.writes, ["POST /login"]);
  assert.equal(await ctx.stop().then((r) => r.json.cleanup.temp_removed), true);
});

test("observe_include_screenshot_returns_redacted_landing_capture_after_auto_login", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { service } = await startExecutor(t);
  const ctx = await openSession(
    service,
    site.origin,
    {
      auto: {
        credential_ref: "alice",
        username_selector: "#username",
        password_selector: "#password",
        submit_selector: "#submit",
        success_path: "/app",
        timeout_ms: 5000,
      },
    },
    { capture: { region: "body", mask_selectors: [], sensitive_page_selectors: [] } },
  );
  let response = await ctx.act({ type: "open", path: "/login" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.login_required, true);

  response = await ctx.loginAuto({ username: "alice", password: "alice-password-1" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.verified, true, JSON.stringify(response.json));

  const withoutFlag = await ctx.observe();
  assert.equal(withoutFlag.status, 200, JSON.stringify(withoutFlag.json));
  assert.equal("screenshot" in withoutFlag.json.result, false, "未传参数时响应结构应保持兼容");

  response = await ctx.observe({ include_screenshot: true });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const result = response.json.result;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.path, "/app");
  const shot = result.screenshot;
  assert.ok(shot, "observe 应返回截图");
  assert.equal(shot.status, "AVAILABLE", JSON.stringify(shot));
  assert.equal(shot.media_type, "image/png");
  assert.equal(shot.redacted, true);
  assert.equal(typeof shot.description, "string");
  assert.ok(shot.description.length > 0);
  assert.ok(shot.data_base64, "缺少截图字节");
  assert.equal("local_path" in shot, false);
  assert.doesNotMatch(
    JSON.stringify(shot),
    /alice-password-1|请登录|QR-LOGIN-SECRET-MARKER|LOGIN-REDIRECT-SECRET/,
  );
  assert.equal(await ctx.stop().then((r) => r.json.cleanup.temp_removed), true);
});

test("observe_include_screenshot_skips_login_and_sensitive_pages", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { service } = await startExecutor(t);

  const loginCtx = await openSession(
    service,
    site.origin,
    {},
    { capture: { region: "body", mask_selectors: [], sensitive_page_selectors: [] } },
  );
  let response = await loginCtx.act({ type: "open", path: "/login" });
  assert.equal(response.json.result.login_required, true, JSON.stringify(response.json.result));
  response = await loginCtx.observe({ include_screenshot: true });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "LOGIN_REQUIRED");
  assert.doesNotMatch(JSON.stringify(response.json), /data_base64|QR-LOGIN-SECRET-MARKER/);
  await loginCtx.stop();

  const sensitiveCtx = await openSession(
    service,
    site.origin,
    {},
    {
      entry_url: `${site.origin}/`,
      capture: {
        region: "#allowed",
        mask_selectors: [],
        sensitive_page_selectors: ["#secret"],
      },
    },
  );
  response = await sensitiveCtx.act({ type: "open", path: "/evidence" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await sensitiveCtx.observe({ include_screenshot: true });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const result = response.json.result;
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.sensitive, true, JSON.stringify(result));
  const shot = result.screenshot;
  assert.ok(shot, "敏感页应返回缺失截图说明");
  assert.equal(shot.status, "MISSING", JSON.stringify(shot));
  assert.equal(shot.code, "SENSITIVE_PAGE");
  assert.equal("data_base64" in shot, false);
  assert.equal("sha256" in shot, false);
  assert.doesNotMatch(JSON.stringify(result), /TOP-SECRET-EVIDENCE|INPUT-SECRET-EVIDENCE/);
  assert.equal(await sensitiveCtx.stop().then((r) => r.json.cleanup.temp_removed), true);
});

test("observe_include_screenshot_skips_out_of_scope_page", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const other = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => other.close());
  const { service } = await startExecutor(t);
  const ctx = await openSession(
    service,
    site.origin,
    {},
    {
      entry_url: `${site.origin}/`,
      dependency_origins: [other.origin],
      capture: { region: "body", mask_selectors: [], sensitive_page_selectors: [] },
    },
  );
  let response = await ctx.act({
    type: "open",
    path: `/redirect?to=${encodeURIComponent(`${other.origin}/`)}`,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await ctx.observe({ include_screenshot: true });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const result = response.json.result;
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.code, "OUT_OF_SCOPE_ORIGIN");
  const shot = result.screenshot;
  assert.ok(shot, "越界页应返回缺失截图说明");
  assert.equal(shot.status, "MISSING", JSON.stringify(shot));
  assert.equal(shot.code, "OUT_OF_SCOPE_ORIGIN");
  assert.equal("data_base64" in shot, false);
  assert.doesNotMatch(JSON.stringify(result), /隔离站点标记/);
  assert.equal(await ctx.stop().then((r) => r.json.cleanup.temp_removed), true);
});

test("auto_login_reports_identity_mismatch", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { service } = await startExecutor(t);
  const ctx = await openSession(service, site.origin, {
    auto: {
      credential_ref: "bob",
      username_selector: "#username",
      password_selector: "#password",
      submit_selector: "#submit",
      success_path: "/app",
      timeout_ms: 5000,
    },
  });
  let response = await ctx.act({ type: "open", path: "/login" });
  assert.equal(response.json.result.login_required, true);
  response = await ctx.loginAuto({ username: "bob", password: "bob-password-1" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, false, JSON.stringify(response.json));
  assert.equal(response.json.verified, false);
  assert.equal(response.json.code, "IDENTITY_MISMATCH");
  assert.doesNotMatch(JSON.stringify(response.json), /bob-password-1/);
  assert.equal((await ctx.status()).json.login.state, "waiting");
  assert.equal(await ctx.stop().then((r) => r.json.cleanup.temp_removed), true);
});
