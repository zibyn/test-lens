import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startHostedExecutor } from "../executor/service.js";
import { startTestSite } from "../testsite/site.mjs";

async function startExecutor(t) {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "test-lens-view-"));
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
  return service;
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

async function openSession(service, origin) {
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: `task-${randomBytes(4).toString("hex")}`,
    epoch: 1,
    policy: { entry_url: `${origin}/`, allowed_origins: [origin] },
    deadline_ms: Date.now() + 30_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(
      service,
      "POST",
      `/internal/browser/v1/sessions/${session.session_id}/actions`,
      { task_id: session.task_id, epoch: session.epoch, action },
    );
  const stop = () =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/stop`, {
      task_id: session.task_id,
      epoch: session.epoch,
    });
  return { session, act, stop };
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

async function readMessages(response, predicate, timeoutMs = 5000) {
  const reader = messageReader(response);
  try {
    const result = await reader.take(predicate, timeoutMs);
    assert.ok(result.found, `等待画面消息超时: ${JSON.stringify(result.messages)}`);
    return result.messages;
  } finally {
    await reader.close();
  }
}

test("observer_cannot_write", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const { session, act, stop } = await openSession(service, site.origin);
  let response = await act({ type: "open", path: "/live" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));

  // 只读观察连接拒绝任何输入/动作字段，不产生目标输入或写入。
  response = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/frames`,
    {
      task_id: session.task_id,
      epoch: session.epoch,
      input: { type: "click", x: 20, y: 20 },
    },
  );
  assert.equal(response.status, 400, JSON.stringify(response.json));
  assert.equal(response.json.code, "READ_ONLY");
  assert.deepEqual(site.inputs, []);
  assert.deepEqual(site.writes, []);

  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await frameRequest(service, session, {}, controller.signal);
  assert.equal(stream.status, 200, stream.statusText);
  const messages = await readMessages(
    stream,
    (message, all) => all.filter((item) => item.type === "frame").length >= 2,
  );
  const frames = messages.filter((item) => item.type === "frame");
  assert.ok(frames.length >= 2, "应持续收到内存画面帧");
  assert.ok(frames[1].seq > frames[0].seq, "帧序号应递增");
  assert.equal(frames[0].media_type, "image/jpeg");
  assert.equal(frames[0].viewport.width, 1280);
  assert.equal(frames[0].viewport.height, 720);
  for (const frame of frames) {
    const bytes = Buffer.from(frame.data_base64, "base64");
    assert.equal(bytes.length, frame.bytes);
    assert.equal(bytes.subarray(0, 2).toString("hex"), "ffd8", "帧应为 JPEG 图像");
  }
  assert.deepEqual(site.inputs, [], "只读观察不得在页面产生输入");
  assert.deepEqual(site.writes, [], "只读观察不得产生写入");
  controller.abort();

  // 关闭观看连接不影响会话继续执行。
  response = await act({ type: "read", target: { testid: "live-marker" } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  assert.match(response.json.result.text, /标记/);
  const stopped = await stop();
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("static_page_frames_follow_paint_instead_of_polling", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const { session, act, stop } = await openSession(service, site.origin);
  let response = await act({ type: "open", path: "/" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));

  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await frameRequest(service, session, {}, controller.signal);
  assert.equal(stream.status, 200, stream.statusText);
  const reader = messageReader(stream);
  try {
    const first = await reader.take((message) => message.type === "frame", 4000);
    assert.equal(first.found, true, JSON.stringify(first.messages));
    await reader.collectFor(500);
    const quiet = await reader.collectFor(1200);
    assert.ok(
      quiet.every((message) => message.type !== "frame"),
      `静态页面没有绘制变化时不应按轮询间隔重复发送画面帧: ${JSON.stringify(
        quiet.map((message) => ({ type: message.type, seq: message.seq, state: message.state })),
      )}`,
    );

    response = await act({ type: "click", target: { role: "button", name: "展开" } });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
    const changed = await reader.take((message) => message.type === "frame", 4000);
    assert.equal(changed.found, true, `页面变化后应收到新帧: ${JSON.stringify(changed.messages)}`);
    const changedFrame = changed.messages.find((message) => message.type === "frame");
    const bytes = Buffer.from(changedFrame.data_base64, "base64");
    assert.equal(bytes.subarray(0, 2).toString("hex"), "ffd8");
  } finally {
    await reader.close();
  }
  const stopped = await stop();
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("no_login_frames_for_observer", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const { session, act, stop } = await openSession(service, site.origin);
  let response = await act({ type: "open", path: "/evidence-login" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));

  const controller = new AbortController();
  t.after(() => controller.abort());
  const stream = await frameRequest(service, session, {}, controller.signal);
  assert.equal(stream.status, 200, stream.statusText);
  const reader = messageReader(stream);
  try {
    const paused = await reader.take(
      (message) => message.type === "state" && message.state === "waiting_login",
      3000,
    );
    assert.equal(paused.found, true, JSON.stringify(paused.messages));
    assert.ok(
      paused.messages.every((message) => message.type !== "frame"),
      "登录页首帧必须是等待登录状态而非画面",
    );
    const quiet = await reader.collectFor(900);
    assert.ok(
      quiet.every((message) => message.type !== "frame"),
      "等待登录期间不得发送任何画面帧",
    );
    assert.ok(
      !JSON.stringify([...paused.messages, ...quiet]).includes("data_base64"),
      "登录页不得包含画面数据",
    );

    response = await act({ type: "open", path: "/live" });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
    const live = await reader.take((message) => message.type === "frame", 4000);
    assert.equal(live.found, true, `离开登录页后应恢复实时画面: ${JSON.stringify(live.messages)}`);
    const liveFrame = live.messages.find((message) => message.type === "frame");
    const bytes = Buffer.from(liveFrame.data_base64, "base64");
    assert.equal(bytes.subarray(0, 2).toString("hex"), "ffd8");

    response = await act({ type: "open", path: "/evidence-login" });
    assert.equal(response.status, 200, JSON.stringify(response.json));
    assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
    const back = await reader.take(
      (message) => message.type === "state" && message.state === "waiting_login",
      4000,
    );
    assert.equal(back.found, true, JSON.stringify(back.messages));
    const afterLogin = await reader.collectFor(900);
    assert.ok(
      afterLogin.every((message) => message.type !== "frame"),
      "切换到登录页后不得再发送画面帧",
    );
  } finally {
    await reader.close();
  }
  assert.deepEqual(site.inputs, []);
  assert.deepEqual(site.writes, []);
  const stopped = await stop();
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});


test("manual_control_uses_single_controller_and_revokes_before_auto", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const { session, act, stop } = await openSession(service, site.origin);
  const call = (endpoint, body = {}) =>
    executorRequest(
      service,
      "POST",
      `/internal/browser/v1/sessions/${session.session_id}/manual/${endpoint}`,
      { task_id: session.task_id, epoch: session.epoch, ...body },
    );
  let response = await act({ type: "open", path: "/" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  const viewerId = `viewer-${randomBytes(4).toString("hex")}`;
  response = await call("grant", {
    viewer_id: viewerId,
    generation: 1,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await call("input", {
    generation: 1,
    seq: 1,
    input: { kind: "key", key: "Tab" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, true, JSON.stringify(response.json));
  response = await call("input", {
    generation: 1,
    seq: 3,
    input: { kind: "key", key: "Enter" },
  });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "INPUT_SEQ_MISMATCH");
  response = await call("input", {
    generation: 2,
    seq: 2,
    input: { kind: "key", key: "Enter" },
  });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "CONTROL_GENERATION_CONFLICT");
  response = await call("input", {
    generation: 1,
    seq: 2,
    input: { kind: "key", key: "Enter" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, true, JSON.stringify(response.json));

  // 人工控制期间自动动作被拒绝。
  response = await act({ type: "read", target: { testid: "marker" } });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "MANUAL_CONTROL_ACTIVE");

  // 交还前先收回输入，再复核站点、页面与必要身份。
  response = await call("revoke", { generation: 1 });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await call("verify");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, true, JSON.stringify(response.json));
  assert.equal(response.json.verified, true, JSON.stringify(response.json));
  response = await act({ type: "read", target: { testid: "expanded-marker" } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  assert.match(response.json.result.text, /展开/);

  // 未配置登录策略的敏感页在人工输入时安全停止并清除控制。
  response = await act({ type: "open", path: "/evidence-login" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await call("grant", {
    viewer_id: viewerId,
    generation: 1,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await call("input", {
    generation: 1,
    seq: 1,
    input: { kind: "key", key: "Tab" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.ok, false, JSON.stringify(response.json));
  assert.equal(response.json.code, "SENSITIVE_PAGE");
  response = await call("input", {
    generation: 1,
    seq: 2,
    input: { kind: "key", key: "Tab" },
  });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "MANUAL_NOT_CONTROLLING");
  const stopped = await stop();
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
});
