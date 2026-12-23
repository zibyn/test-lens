import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startHostedExecutor } from "../executor/service.js";
import { startTestSite } from "../testsite/site.mjs";

async function startExecutor(t, options = {}) {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "test-lens-concurrency-"));
  const service = await startHostedExecutor({
    token: randomBytes(16).toString("hex"),
    bind: "127.0.0.1",
    port: 0,
    tmpRoot,
    ...options,
  });
  service.tmpRoot = tmpRoot;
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

function hostedPolicy(origin, overrides = {}) {
  return { entry_url: `${origin}/`, allowed_origins: [origin], ...overrides };
}

async function prepare(
  service,
  origin,
  { taskId, epoch = 1, deadlineMs, leaseUntilMs, policy, loginWaitTimeoutMs },
) {
  const body = {
    task_id: taskId,
    epoch,
    policy: policy ?? hostedPolicy(origin),
    deadline_ms: deadlineMs ?? Date.now() + 30_000,
  };
  if (leaseUntilMs !== undefined) body.lease_until_ms = leaseUntilMs;
  if (loginWaitTimeoutMs !== undefined) body.login_wait_timeout_ms = loginWaitTimeoutMs;
  return executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", body);
}

function post(service, session, suffix, body = {}) {
  return executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/${suffix}`,
    { task_id: session.task_id, epoch: session.epoch, ...body },
  );
}

async function waitForSlot(service, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let ready;
  while (Date.now() < deadline) {
    ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
    if (ready.json?.slot_available) return ready;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(ready?.json?.slot_available, true, "等待名额释放超时");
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

test("capacity_limits_concurrent_prepare", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t, { maxSessions: 2 });

  const results = await Promise.all([
    prepare(service, site.origin, { taskId: "task-cap-1" }),
    prepare(service, site.origin, { taskId: "task-cap-2" }),
    prepare(service, site.origin, { taskId: "task-cap-3" }),
  ]);
  const statuses = results.map((item) => item.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 200, 409], JSON.stringify(results.map((item) => item.json)));
  const rejected = results.find((item) => item.status === 409);
  assert.equal(rejected.json.code, "SLOT_BUSY");
  const accepted = results.filter((item) => item.status === 200).map((item) => item.json);

  let ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  assert.equal(ready.json.slot_available, false, "满额时 slot_available 应为 false");

  let response = await post(service, accepted[0], "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
  ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  assert.equal(ready.json.slot_available, true, "停止一个会话后应释放名额");

  response = await post(service, accepted[1], "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
  await waitForSlot(service);
  assert.deepEqual(await readdir(service.tmpRoot), [], "全部会话结束后应清理临时目录");
});

test("sessions_route_actions_and_leases_by_session_id", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t, { maxSessions: 2 });

  const deadlineA = Date.now() + 20_000;
  const leaseA = Date.now() + 12_000;
  const deadlineB = Date.now() + 25_000;
  const leaseB = Date.now() + 15_000;
  const preparedA = await prepare(service, site.origin, {
    taskId: "task-iso-a",
    deadlineMs: deadlineA,
    leaseUntilMs: leaseA,
  });
  assert.equal(preparedA.status, 200, JSON.stringify(preparedA.json));
  const preparedB = await prepare(service, site.origin, {
    taskId: "task-iso-b",
    deadlineMs: deadlineB,
    leaseUntilMs: leaseB,
  });
  assert.equal(preparedB.status, 200, JSON.stringify(preparedB.json));
  const sessionA = preparedA.json;
  const sessionB = preparedB.json;
  assert.notEqual(sessionA.session_id, sessionB.session_id);

  let response = await post(service, sessionA, "actions", {
    action: { type: "open", path: "/?tag=alpha" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.seq, 1);
  assert.equal(response.json.deadline_ms, deadlineA);
  assert.equal(response.json.lease_until_ms, leaseA);

  response = await post(service, sessionB, "actions", {
    action: { type: "open", path: "/?tag=beta" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.seq, 1, "另一会话的动作不得推进本会话序号");
  assert.equal(response.json.deadline_ms, deadlineB);
  assert.equal(response.json.lease_until_ms, leaseB);

  const readTag = (session) =>
    post(service, session, "actions", { action: { type: "read", target: { testid: "page-tag" } } });
  let tagA = await readTag(sessionA);
  let tagB = await readTag(sessionB);
  assert.equal(tagA.json.seq, 2);
  assert.equal(tagB.json.seq, 2);
  assert.equal(tagA.json.result.text, "alpha", "会话 A 页面状态不得串到会话 B");
  assert.equal(tagB.json.result.text, "beta", "会话 B 页面状态不得串到会话 A");

  const renewedDeadline = Date.now() + 28_000;
  const renewedLease = Date.now() + 18_000;
  response = await post(service, sessionA, "renew", {
    deadline_ms: renewedDeadline,
    lease_until_ms: renewedLease,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.deadline_ms, renewedDeadline);
  assert.equal(response.json.lease_until_ms, renewedLease);

  const crossCredential = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${sessionA.session_id}/actions`,
    { task_id: sessionB.task_id, epoch: sessionB.epoch, action: { type: "open", path: "/beta-sneak" } },
  );
  assert.equal(crossCredential.status, 409, JSON.stringify(crossCredential.json));
  assert.equal(crossCredential.json.code, "CONFLICTING_EPOCH");

  const observeA = await post(service, sessionA, "observe");
  assert.equal(observeA.status, 200, JSON.stringify(observeA.json));
  assert.equal(observeA.json.session_id, sessionA.session_id);
  assert.equal(observeA.json.seq, 3, "观察会话不得受另一会话动作影响");
  assert.equal(observeA.json.deadline_ms, renewedDeadline);
  assert.equal(observeA.json.lease_until_ms, renewedLease);
  assert.equal(observeA.json.result.ok, true, JSON.stringify(observeA.json.result));
  assert.match(observeA.json.result.text, /alpha/);
  assert.doesNotMatch(observeA.json.result.text, /beta/);

  const observeB = await post(service, sessionB, "observe");
  assert.equal(observeB.status, 200, JSON.stringify(observeB.json));
  assert.equal(observeB.json.session_id, sessionB.session_id);
  assert.equal(observeB.json.seq, 3, "观察另一会话不得推进本会话序号");
  assert.equal(observeB.json.deadline_ms, deadlineB);
  assert.equal(observeB.json.lease_until_ms, leaseB);
  assert.equal(observeB.json.result.ok, true, JSON.stringify(observeB.json.result));
  assert.match(observeB.json.result.text, /beta/);
  assert.doesNotMatch(observeB.json.result.text, /alpha/);

  tagB = await readTag(sessionB);
  assert.equal(tagB.json.deadline_ms, deadlineB, "续租其他会话不得改动本会话截止时间");
  assert.equal(tagB.json.lease_until_ms, leaseB, "续租其他会话不得改动本会话租约");
  assert.equal(tagB.json.result.text, "beta");

  const unknown = await executorRequest(
    service,
    "POST",
    "/internal/browser/v1/sessions/browser_missing/actions",
    { task_id: sessionA.task_id, epoch: sessionA.epoch, action: { type: "open", path: "/" } },
  );
  assert.equal(unknown.status, 404, JSON.stringify(unknown.json));

  response = await post(service, sessionA, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
  response = await post(service, sessionA, "actions", {
    action: { type: "open", path: "/" },
  });
  assert.equal(response.status, 404, JSON.stringify(response.json));

  let ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  assert.equal(ready.json.slot_available, true, "容量为 2 时停止一个会话后仍有空位");

  tagB = await readTag(sessionB);
  assert.equal(tagB.status, 200, JSON.stringify(tagB.json));
  assert.equal(tagB.json.deadline_ms, deadlineB, "另一个会话的截止时间应保持不变");
  assert.equal(tagB.json.lease_until_ms, leaseB, "另一个会话的租约应保持不变");
  assert.equal(tagB.json.result.text, "beta");
  const seqBeforeStopB = tagB.json.seq;

  const stoppedB = await post(service, sessionB, "stop");
  assert.equal(stoppedB.status, 200, JSON.stringify(stoppedB.json));
  assert.equal(stoppedB.json.seq, seqBeforeStopB);
  assert.equal(stoppedB.json.cleanup.temp_removed, true);
  ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  assert.equal(ready.json.slot_available, true);
  assert.deepEqual(await readdir(service.tmpRoot), []);
});

test("frames_and_login_control_are_isolated_per_session", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t, { maxSessions: 2 });

  const preparedA = await prepare(service, site.origin, {
    taskId: "task-login-a",
    policy: loginPolicy(site.origin),
    loginWaitTimeoutMs: 20_000,
  });
  assert.equal(preparedA.status, 200, JSON.stringify(preparedA.json));
  const preparedB = await prepare(service, site.origin, { taskId: "task-login-b" });
  assert.equal(preparedB.status, 200, JSON.stringify(preparedB.json));
  const sessionA = preparedA.json;
  const sessionB = preparedB.json;

  let response = await post(service, sessionA, "actions", {
    action: { type: "open", path: "/login?tag=A" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.login_required, true);
  response = await post(service, sessionB, "actions", {
    action: { type: "open", path: "/live" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));

  let status = await post(service, sessionA, "login/status");
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.login.state, "waiting");
  status = await post(service, sessionB, "login/status");
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.login, null, "另一会话的登录状态不得串到本会话");

  const observerA = new AbortController();
  t.after(() => observerA.abort());
  const streamA = await frameRequest(service, sessionA, {}, observerA.signal);
  assert.equal(streamA.status, 200);
  const readerA = messageReader(streamA);
  const waiting = await readerA.take(
    (message) => message.type === "state" && message.state === "waiting_login",
    3000,
  );
  assert.equal(waiting.found, true, JSON.stringify(waiting.messages));
  const quietA = await readerA.collectFor(600);
  assert.ok(
    [...waiting.messages, ...quietA].every((message) => message.type !== "frame"),
    "会话 A 等待登录时普通观看不得收到画面帧",
  );

  const observerB = new AbortController();
  t.after(() => observerB.abort());
  const streamB = await frameRequest(service, sessionB, {}, observerB.signal);
  assert.equal(streamB.status, 200);
  const readerB = messageReader(streamB);
  const frameB = await readerB.take((message) => message.type === "frame", 4000);
  assert.equal(frameB.found, true, `会话 B 应收到实时画面: ${JSON.stringify(frameB.messages)}`);

  const viewerId = `viewer-${randomBytes(4).toString("hex")}`;
  response = await post(service, sessionA, "login/grant", {
    viewer_id: viewerId,
    generation: 1,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.login.state, "controlling");

  response = await post(service, sessionB, "login/grant", {
    viewer_id: `viewer-${randomBytes(4).toString("hex")}`,
    generation: 1,
    control_expires_ms: Date.now() + 15_000,
  });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "LOGIN_NOT_ACTIVE", "会话 A 的登录接管不得让会话 B 可接管");

  response = await post(service, sessionB, "login/freeze", {});
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.login, null, "冻结无登录会话不得返回其他会话的登录状态");
  response = await post(service, sessionB, "login/verify", {});
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "LOGIN_NOT_ACTIVE");
  status = await post(service, sessionA, "login/status");
  assert.equal(status.status, 200, JSON.stringify(status.json));
  assert.equal(status.json.login.state, "controlling", "对会话 B 的登录控制不得改动会话 A 的登录状态");

  const controllerA = new AbortController();
  t.after(() => controllerA.abort());
  const loginStreamA = await frameRequest(
    service,
    sessionA,
    { viewer_id: viewerId },
    controllerA.signal,
  );
  assert.equal(loginStreamA.status, 200);
  const loginReaderA = messageReader(loginStreamA);
  const loginFrame = await loginReaderA.take((message) => message.type === "frame", 4000);
  assert.equal(loginFrame.found, true, "会话 A 的控制者应收到登录画面");

  const moreB = await readerB.take((message) => message.type === "frame", 4000);
  assert.equal(moreB.found, true, "会话 A 接管登录时会话 B 的实时画面应继续");

  response = await post(service, sessionA, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
  const endedA = await readerA.take(
    (message) => message.type === "state" && message.state === "ended",
    2000,
  );
  assert.equal(endedA.found, true, "停止会话 A 后其画面流应结束");
  const remainingDirs = await readdir(service.tmpRoot);
  assert.equal(remainingDirs.length, 1, "只应清理被停止会话的临时目录");

  const readB = await post(service, sessionB, "actions", {
    action: { type: "read", target: { testid: "live-marker" } },
  });
  assert.equal(readB.status, 200, JSON.stringify(readB.json));
  assert.equal(readB.json.result.ok, true, JSON.stringify(readB.json.result));
  await readerB.close();
  await readerA.close();
  await loginReaderA.close();

  const stoppedB = await post(service, sessionB, "stop");
  assert.equal(stoppedB.status, 200, JSON.stringify(stoppedB.json));
  assert.equal(stoppedB.json.cleanup.temp_removed, true);
  assert.deepEqual(await readdir(service.tmpRoot), [], "全部会话结束后应清理临时目录");
});

test("single_session_expiry_releases_only_its_slot_and_temp_dir", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t, { maxSessions: 2 });

  const preparedA = await prepare(service, site.origin, {
    taskId: "task-expire-lease",
    deadlineMs: Date.now() + 30_000,
    leaseUntilMs: Date.now() + 5_000,
  });
  assert.equal(preparedA.status, 200, JSON.stringify(preparedA.json));
  const preparedB = await prepare(service, site.origin, {
    taskId: "task-expire-keep",
  });
  assert.equal(preparedB.status, 200, JSON.stringify(preparedB.json));
  const sessionA = preparedA.json;
  const sessionB = preparedB.json;

  let response = await post(service, sessionA, "actions", {
    action: { type: "open", path: "/?tag=lease" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await post(service, sessionB, "actions", {
    action: { type: "open", path: "/?tag=keep" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));

  response = await post(service, sessionA, "renew", {
    deadline_ms: preparedA.json.deadline_ms,
    lease_until_ms: Date.now() + 400,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));

  await waitForSlot(service);
  response = await post(service, sessionA, "actions", {
    action: { type: "open", path: "/" },
  });
  assert.equal(response.status, 404, JSON.stringify(response.json));
  const remainingAfterLease = await readdir(service.tmpRoot);
  assert.equal(remainingAfterLease.length, 1, "租约到期只应清理到期会话的临时目录");

  response = await post(service, sessionB, "actions", {
    action: { type: "read", target: { testid: "page-tag" } },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.text, "keep", "其他会话应在租约到期后继续运行");

  const preparedC = await prepare(service, site.origin, {
    taskId: "task-expire-deadline",
    deadlineMs: Date.now() + 700,
  });
  assert.equal(preparedC.status, 200, JSON.stringify(preparedC.json));
  const sessionC = preparedC.json;
  response = await post(service, sessionC, "actions", { action: { type: "open", path: "/" } });
  if (response.status === 200) {
    assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  }
  let ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  for (let i = 0; i < 40 && !ready.json.slot_available; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  }
  assert.equal(ready.json.slot_available, true, "截止时间到期后名额应释放");
  response = await post(service, sessionC, "actions", { action: { type: "open", path: "/" } });
  assert.equal(response.status, 404, JSON.stringify(response.json));
  const remainingAfterDeadline = await readdir(service.tmpRoot);
  assert.equal(remainingAfterDeadline.length, 1, "截止时间到期只应清理到期会话的临时目录");

  response = await post(service, sessionB, "actions", {
    action: { type: "read", target: { testid: "page-tag" } },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.text, "keep", "其他会话应在截止时间到期后继续运行");

  response = await post(service, sessionB, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
  assert.deepEqual(await readdir(service.tmpRoot), []);
});

test("shutdown_stops_all_sessions_and_cleans_temp_dirs", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t, { maxSessions: 2 });

  const results = await Promise.all([
    prepare(service, site.origin, { taskId: "task-shutdown-1" }),
    prepare(service, site.origin, { taskId: "task-shutdown-2" }),
  ]);
  assert.deepEqual(results.map((item) => item.status), [200, 200]);
  for (const item of results) {
    const response = await post(service, item.json, "actions", {
      action: { type: "open", path: "/" },
    });
    assert.equal(response.status, 200, JSON.stringify(response.json));
  }
  assert.equal((await readdir(service.tmpRoot)).length, 2, "两个活动会话应有独立临时目录");

  await service.stop();
  assert.deepEqual(await readdir(service.tmpRoot), [], "关闭执行器应清理全部会话临时目录");
  await assert.rejects(fetch(`${service.url}/internal/browser/v1/ready`));
});

test("shutdown_during_inflight_prepare_cleans_up_without_registering_session", async (t) => {
  const service = await startExecutor(t, { maxSessions: 2 });
  const origin = "http://127.0.0.1:9";
  const pending = prepare(service, origin, { taskId: "task-shutdown-prepare" });
  let dirs = [];
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    dirs = await readdir(service.tmpRoot);
    if (dirs.some((name) => name.startsWith("session-"))) break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(
    dirs.some((name) => name.startsWith("session-")),
    "应能观察到准备中的会话临时目录",
  );
  await service.stop();
  const result = await pending;
  assert.equal(result.status, 503, JSON.stringify(result.json));
  assert.equal(result.json.code, "SHUTTING_DOWN");
  assert.deepEqual(await readdir(service.tmpRoot), [], "关闭时应清理准备中会话的临时目录");
  await assert.rejects(fetch(`${service.url}/internal/browser/v1/ready`));
});

test("max_sessions_configuration_reads_env_and_rejects_invalid", async (t) => {
  const previous = process.env.BROWSER_MAX_SESSIONS;
  t.after(() => {
    if (previous === undefined) delete process.env.BROWSER_MAX_SESSIONS;
    else process.env.BROWSER_MAX_SESSIONS = previous;
  });

  for (const invalid of [0, -1, 1.5, "0", "-2", "not-a-number", "2.5", ""]) {
    await assert.rejects(
      startHostedExecutor({ token: "test-token", maxSessions: invalid }),
      /BROWSER_MAX_SESSIONS/,
      `容量 ${JSON.stringify(invalid)} 应被拒绝`,
    );
  }
  process.env.BROWSER_MAX_SESSIONS = "0";
  await assert.rejects(
    startHostedExecutor({ token: "test-token" }),
    /BROWSER_MAX_SESSIONS/,
    "环境变量非正整数应被视为启动配置错误",
  );

  delete process.env.BROWSER_MAX_SESSIONS;
  const defaultService = await startExecutor(t);
  const defaultResults = await Promise.all([
    prepare(defaultService, "http://127.0.0.1:9", { taskId: "task-default-1" }),
    prepare(defaultService, "http://127.0.0.1:9", { taskId: "task-default-2" }),
  ]);
  assert.deepEqual(
    defaultResults.map((item) => item.status).sort((a, b) => a - b),
    [200, 409],
    "未配置环境变量时容量默认为 1",
  );
  const acceptedDefault = defaultResults.find((item) => item.status === 200);
  await post(defaultService, acceptedDefault.json, "stop");

  process.env.BROWSER_MAX_SESSIONS = "2";
  const envService = await startExecutor(t);
  const envResults = await Promise.all([
    prepare(envService, "http://127.0.0.1:9", { taskId: "task-env-1" }),
    prepare(envService, "http://127.0.0.1:9", { taskId: "task-env-2" }),
  ]);
  assert.deepEqual(
    envResults.map((item) => item.status),
    [200, 200],
    "环境变量应为执行器配置容量",
  );
  for (const item of envResults) {
    await post(envService, item.json, "stop");
  }
});

test("retained_task_epochs_scale_with_capacity", async (t) => {
  const service = await startExecutor(t, { maxSessions: 5 });
  const origin = "https://example.test";
  const cycle = async (taskId) => {
    const prepared = await prepare(service, origin, { taskId });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    const stopped = await post(service, prepared.json, "stop");
    assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  };

  await cycle("task-retain-old");
  for (let index = 0; index < 8; index += 1) await cycle(`task-retain-${index}`);
  let response = await prepare(service, origin, { taskId: "task-retain-old", epoch: 1 });
  assert.equal(response.status, 409, "容量为 5 时至少应保留 10 个任务的代次");
  assert.equal(response.json.code, "CONFLICTING_EPOCH");
  for (let index = 8; index < 10; index += 1) await cycle(`task-retain-${index}`);
  response = await prepare(service, origin, { taskId: "task-retain-old", epoch: 1 });
  assert.equal(response.status, 200, "超过保留上限后最旧任务代次应被淘汰");
  await post(service, response.json, "stop");
});

test("same_task_cannot_run_two_sessions_concurrently", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t, { maxSessions: 2 });

  const first = await prepare(service, site.origin, { taskId: "task-shared", epoch: 1 });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  const conflict = await prepare(service, site.origin, { taskId: "task-shared", epoch: 2 });
  assert.equal(conflict.status, 409, JSON.stringify(conflict.json));
  assert.equal(conflict.json.code, "CONFLICTING_EPOCH");

  const other = await prepare(service, site.origin, { taskId: "task-other", epoch: 1 });
  assert.equal(other.status, 200, JSON.stringify(other.json));

  let response = await post(service, first.json, "actions", {
    action: { type: "open", path: "/" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));

  response = await post(service, first.json, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const next = await prepare(service, site.origin, { taskId: "task-shared", epoch: 2 });
  assert.equal(next.status, 200, JSON.stringify(next.json));
  assert.equal(next.json.epoch, 2);
  await post(service, next.json, "stop");
  await post(service, other.json, "stop");
});

test("concurrent_prepare_same_task_is_rejected_once", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t, { maxSessions: 2 });

  const results = await Promise.all([
    prepare(service, site.origin, { taskId: "task-race", epoch: 1 }),
    prepare(service, site.origin, { taskId: "task-race", epoch: 2 }),
  ]);
  const statuses = results.map((item) => item.status).sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409], JSON.stringify(results.map((item) => item.json)));
  const conflict = results.find((item) => item.status === 409);
  assert.equal(conflict.json.code, "CONFLICTING_EPOCH");
  for (const item of results.filter((entry) => entry.status === 200)) {
    await post(service, item.json, "stop");
  }
});
