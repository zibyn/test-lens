import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { startHostedExecutor } from "../executor/service.js";
import { startTestSite } from "../testsite/site.mjs";

async function startExecutor(t) {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "test-lens-lifecycle-"));
  const service = await startHostedExecutor({
    token: randomBytes(16).toString("hex"),
    bind: "127.0.0.1",
    port: 0,
    tmpRoot,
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
  { taskId, epoch = 1, deadlineMs, leaseUntilMs, policy },
) {
  const body = {
    task_id: taskId,
    epoch,
    policy: policy ?? hostedPolicy(origin),
    deadline_ms: deadlineMs ?? Date.now() + 30_000,
  };
  if (leaseUntilMs !== undefined) body.lease_until_ms = leaseUntilMs;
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

test("stale_epoch_stops_actions", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const lease1 = Date.now() + 10_000;
  const first = await prepare(service, site.origin, {
    taskId: "task-stale",
    epoch: 1,
    leaseUntilMs: lease1,
  });
  assert.equal(first.status, 200, JSON.stringify(first.json));
  assert.equal(first.json.lease_until_ms, lease1, "准备会话应返回租约截止时间");
  const oldSession = first.json;

  let response = await post(service, oldSession, "actions", { action: { type: "open", path: "/" } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.seq, 1);
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));

  response = await post(service, oldSession, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);

  response = await prepare(service, site.origin, {
    taskId: "task-stale",
    epoch: 1,
    leaseUntilMs: Date.now() + 10_000,
  });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "CONFLICTING_EPOCH");

  const lease2 = Date.now() + 10_000;
  response = await prepare(service, site.origin, {
    taskId: "task-stale",
    epoch: 2,
    leaseUntilMs: lease2,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.lease_until_ms, lease2);
  assert.equal(response.json.seq, 0);
  const current = response.json;

  const hitsBefore = site.requests.length;
  const staleBody = {
    task_id: "task-stale",
    epoch: 1,
    action: { type: "open", path: "/stale" },
  };
  response = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${current.session_id}/actions`,
    staleBody,
  );
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "CONFLICTING_EPOCH");
  response = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${current.session_id}/renew`,
    {
      task_id: "task-stale",
      epoch: 1,
      deadline_ms: Date.now() + 20_000,
      lease_until_ms: Date.now() + 10_000,
    },
  );
  assert.equal(response.status, 409, JSON.stringify(response.json));
  response = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${current.session_id}/stop`,
    { task_id: "task-stale", epoch: 1 },
  );
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(site.requests.length, hitsBefore, "旧代次动作不得访问目标");

  response = await post(service, oldSession, "actions", { action: { type: "open", path: "/old" } });
  assert.equal(response.status, 404, JSON.stringify(response.json));
  response = await post(service, oldSession, "stop");
  assert.equal(response.status, 404, JSON.stringify(response.json));
  response = await post(service, oldSession, "renew", {
    deadline_ms: Date.now() + 20_000,
    lease_until_ms: Date.now() + 10_000,
  });
  assert.equal(response.status, 404, JSON.stringify(response.json));
  assert.equal(site.requests.length, hitsBefore, "已结束的旧会话不得访问目标");

  response = await post(service, current, "actions", { action: { type: "open", path: "/" } });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.seq, 1, "旧代次控制不得改写新会话序号");
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  response = await post(service, current, "actions", {
    action: { type: "read", target: { testid: "marker" } },
  });
  assert.equal(response.json.seq, 2);
  assert.match(response.json.result.text, /隔离站点标记/);
  assert.equal(site.requests.length, hitsBefore + 1);

  response = await post(service, current, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
});

test("sensitive_page_selector_blocks_read_and_click", async (t) => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html>
<html lang="zh-CN"><body>
  <div id="billing">
    <p data-testid="billing-secret">账单敏感信息 BILLING-SECRET</p>
    <button type="button" data-testid="billing-action"
      onclick="document.body.dataset.clicked='yes'">操作</button>
  </div>
</body></html>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const service = await startExecutor(t);
  const prepared = await prepare(service, origin, {
    taskId: "task-sensitive-selector",
    policy: hostedPolicy(origin, {
      capture: { region: "#billing", sensitive_page_selectors: ["#billing"] },
    }),
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;

  let response = await post(service, session, "actions", {
    action: { type: "open", path: "/" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));

  response = await post(service, session, "actions", {
    action: { type: "read", target: { testid: "billing-secret" } },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, false, JSON.stringify(response.json.result));
  assert.equal(response.json.result.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(response.json.result.code, "SENSITIVE_PAGE");
  assert.equal("text" in response.json.result, false, "敏感页不得返回页面文字");
  assert.doesNotMatch(JSON.stringify(response.json), /BILLING-SECRET/);

  response = await post(service, session, "actions", {
    action: { type: "click", target: { testid: "billing-action" } },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, false, JSON.stringify(response.json.result));
  assert.equal(response.json.result.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(response.json.result.code, "SENSITIVE_PAGE");

  response = await post(service, session, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
});

test("finished_task_epochs_are_bounded", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);

  let response = await prepare(service, site.origin, { taskId: "task-old", epoch: 1 });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await post(service, response.json, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));

  for (let index = 0; index < 8; index += 1) {
    const prepared = await prepare(service, site.origin, {
      taskId: `task-recent-${index}`,
      epoch: 1,
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    const stopped = await post(service, prepared.json, "stop");
    assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  }

  response = await prepare(service, site.origin, { taskId: "task-recent-7", epoch: 1 });
  assert.equal(response.status, 409, JSON.stringify(response.json));
  assert.equal(response.json.code, "CONFLICTING_EPOCH");

  response = await prepare(service, site.origin, { taskId: "task-old", epoch: 1 });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  response = await post(service, response.json, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
});

test("cancel_releases_slot", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const prepared = await prepare(service, site.origin, {
    taskId: "task-cancel",
    leaseUntilMs: Date.now() + 10_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;

  let response = await post(service, session, "actions", { action: { type: "open", path: "/" } });
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  const hits = site.requests.length;

  response = await post(service, session, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.stopped, true);
  assert.equal(response.json.cleanup.browser_closed, true);
  assert.equal(response.json.cleanup.proxy_closed, true);
  assert.equal(response.json.cleanup.temp_removed, true);
  const ready = await waitForSlot(service);
  assert.equal(ready.json.slot_available, true);
  assert.deepEqual(await readdir(service.tmpRoot), []);

  response = await post(service, session, "actions", { action: { type: "open", path: "/" } });
  assert.equal(response.status, 404, JSON.stringify(response.json));
  response = await post(service, session, "renew", {
    deadline_ms: Date.now() + 20_000,
    lease_until_ms: Date.now() + 10_000,
  });
  assert.equal(response.status, 404, JSON.stringify(response.json));
  response = await post(service, session, "stop");
  assert.equal(response.status, 404, JSON.stringify(response.json));
  assert.equal(site.requests.length, hits, "取消后的会话不得再访问目标");

  const next = await prepare(service, site.origin, { taskId: "task-after-cancel" });
  assert.equal(next.status, 200, JSON.stringify(next.json));
  response = await post(service, next.json, "actions", { action: { type: "open", path: "/" } });
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  response = await post(service, next.json, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
});

test("lease_expiry_stops_session_and_releases_slot", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);

  const renewLease = Date.now() + 400;
  let response = await prepare(service, site.origin, {
    taskId: "task-renew",
    deadlineMs: Date.now() + 30_000,
    leaseUntilMs: renewLease,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.lease_until_ms, renewLease);
  const renewedSession = response.json;
  const extendedLease = Date.now() + 3000;
  response = await post(service, renewedSession, "renew", {
    deadline_ms: response.json.deadline_ms,
    lease_until_ms: extendedLease,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.lease_until_ms, extendedLease);
  await new Promise((resolve) => setTimeout(resolve, 550));
  response = await post(service, renewedSession, "actions", {
    action: { type: "open", path: "/" },
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  response = await post(service, renewedSession, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);

  const hits = site.requests.length;
  response = await prepare(service, site.origin, {
    taskId: "task-lease-expire",
    deadlineMs: Date.now() + 30_000,
    leaseUntilMs: Date.now() + 300,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const expiredSession = response.json;
  await waitForSlot(service);
  assert.deepEqual(await readdir(service.tmpRoot), [], "租约到期后应清理临时目录");
  response = await post(service, expiredSession, "actions", {
    action: { type: "open", path: "/" },
  });
  assert.equal(response.status, 404, JSON.stringify(response.json));
  assert.equal(site.requests.length, hits, "失去租约的执行器不得继续访问目标");

  response = await prepare(service, site.origin, {
    taskId: "task-after-lease",
    leaseUntilMs: Date.now() + 10_000,
  });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const afterSession = response.json;
  response = await post(service, afterSession, "actions", { action: { type: "open", path: "/" } });
  assert.equal(response.json.result.ok, true, JSON.stringify(response.json.result));
  response = await post(service, afterSession, "stop");
  assert.equal(response.status, 200, JSON.stringify(response.json));
  assert.equal(response.json.cleanup.temp_removed, true);
});
