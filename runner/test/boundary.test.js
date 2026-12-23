import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { before } from "node:test";

import {
  createIsolatedSession,
  executeAction,
  launchChromium,
  snapshotPage,
  stopSession,
} from "../lib/browser.js";
import { defaultPolicy } from "../lib/policy.js";
import { startHostedExecutor } from "../executor/service.js";
import { startTestSite } from "../testsite/site.mjs";

let browser;

before(async (t) => {
  ({ browser } = await launchChromium());
  t.after(() => browser.close());
});

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return server[Symbol.asyncDispose]();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function outsideOrigin(t) {
  const hits = [];
  const origin = await listen(t, (req, res) => {
    hits.push(req.url);
    res.end();
  });
  t.after(() => assert.deepEqual(hits, [], "越界请求到达服务器"));
  return origin;
}

async function probe(t, html, options = {}) {
  const writes = [];
  const origin = await listen(t, (req, res) => {
    if (req.method !== "GET") {
      writes.push(`${req.method} ${req.url}`);
      res.end();
    } else if (typeof html === "function") {
      html(req, res);
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(html);
    }
  });
  const policy = defaultPolicy({ allowedOrigins: [origin], ...options });
  const session = await createIsolatedSession(browser, policy);
  t.after(() => stopSession(session));
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  const act = (action) => executeAction(session, policy, usage, action);
  return { page: session.page, act, open: () => act({ type: "navigate", url: origin }), writes };
}

function denied(outcome, code) {
  assert.equal(outcome.ok, false);
  assert.equal(outcome.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(outcome.code, code);
}

test("授权页面能打开，越界导航在发出请求前停止", async (t) => {
  const outside = await outsideOrigin(t);
  const { open, act } = await probe(t, "<p>授权页面</p>");
  assert.ok((await open()).ok);
  denied(await act({ type: "navigate", url: outside }), "OUT_OF_SCOPE_ORIGIN");
});

test("授权站点重定向到其他来源时拦截网络请求", async (t) => {
  const outside = await outsideOrigin(t);
  const { open } = await probe(t, (req, res) => {
    res.writeHead(302, { Location: outside }).end();
  });
  denied(await open(), "NETWORK_OUT_OF_SCOPE");
});

test("超出步数预算时停止下一次导航", async (t) => {
  const { open } = await probe(t, "<p>授权页面</p>", { budget: { maxSteps: 1 } });
  assert.ok((await open()).ok);
  const second = await open();
  assert.equal(second.ok, false);
  assert.equal(second.stop_reason, "BUDGET_EXHAUSTED");
  assert.equal(second.code, "STEPS_EXCEEDED");
});

const controls = `
  <button type="button" data-testid="more" onclick="document.querySelector('a').hidden=false">更多</button>
  <a href="/systems" hidden>被测系统</a>
  <form action="/submit" method="post">
    <input type="number">
    <button data-testid="submit">提交</button>
    <button type="submit" data-testid="claim" data-policy="view">查看</button>
  </form>
  <button data-testid="email" data-sensitive onclick="fetch('/email',{method:'POST'})">发信</button>
  <span role="button" data-testid="unknown">未知操作</span>
`;

test("快照允许展开菜单，拒绝提交、伪装成查看的提交、发信和未分类控件", async (t) => {
  const { open, act, page, writes } = await probe(t, controls);
  assert.ok((await open()).ok);
  const { elements } = await snapshotPage(page);
  const more = elements.find((item) => item.testid === "more");
  assert.equal(more.viewSafe, true);
  assert.equal(more.sensitive, false);
  assert.equal(await page.locator("a").isVisible(), false);
  assert.ok((await act({ ...more, type: "click" })).ok);
  assert.equal(await page.locator("a").isVisible(), true);
  for (const id of ["submit", "claim", "email"]) {
    const item = elements.find((entry) => entry.testid === id);
    assert.equal(item.sensitive, true, id);
    assert.equal(item.viewSafe, false, id);
    denied(await act({ ...item, type: "click" }), "SENSITIVE_ACTION_DENIED");
  }
  for (const item of [
    elements.find((entry) => entry.input_type === "number"),
    elements.find((entry) => entry.testid === "unknown"),
  ]) {
    assert.equal(item.sensitive, false);
    assert.equal(item.viewSafe, false);
    denied(await act({ ...item, type: "click" }), "UNCLASSIFIED_CONTROL_DENIED");
  }
  assert.deepEqual(writes, []);
});

test("明确授权的脚本可以提交一次表单", async (t) => {
  const { open, act, page, writes } = await probe(t, controls, { authorizedGrants: ["submit"] });
  assert.ok((await open()).ok);
  const { elements } = await snapshotPage(page);
  const submit = elements.find((item) => item.testid === "submit");
  assert.ok((await act({ ...submit, type: "click", grant: "submit", waitForUrl: "/submit" })).ok);
  assert.deepEqual(writes, ["POST /submit"]);
});

test("页面加载时的同源写请求不进入服务器", async (t) => {
  const { open, act, page, writes } = await probe(t, `
    <script>fetch('/write', {method:'POST'}).finally(() => document.title = 'done')</script>
  `);
  let result = await open();
  if (result.ok) {
    await page.waitForFunction(() => document.title === "done", null, { timeout: 3000 });
    result = await act({ type: "finish" });
  }
  denied(result, "NETWORK_OUT_OF_SCOPE");
  assert.deepEqual(writes, []);
});

test("动作之间发生越界请求时禁止完成任务", async (t) => {
  const outside = await outsideOrigin(t);
  const { open, act, page } = await probe(t, "<p>授权页面</p>");
  assert.ok((await open()).ok);
  await page.evaluate((url) => fetch(url).catch(() => null), outside);
  denied(await act({ type: "finish" }), "NETWORK_OUT_OF_SCOPE");
});

function executorRequest(service, method, pathname, body, token = service.token) {
  const headers = { Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;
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

async function startExecutor(t) {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "test-lens-executor-"));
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

function hostedPolicy(origin) {
  return { entry_url: `${origin}/`, allowed_origins: [origin] };
}

test("prepare_does_not_visit", async (t) => {
  const hits = [];
  const origin = await listen(t, (req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<p>隔离测试页</p>");
  });
  const service = await startExecutor(t);
  const ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  assert.equal(ready.status, 200, JSON.stringify(ready.json));
  assert.equal(ready.json.ready, true);
  assert.ok(ready.json.browser_version);
  assert.ok(ready.json.executor?.version);
  const unauthorized = await executorRequest(service, "GET", "/internal/browser/v1/ready", undefined, "wrong");
  assert.equal(unauthorized.status, 401);

  const deadline = Date.now() + 30_000;
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-prepare",
    epoch: 1,
    policy: hostedPolicy(origin),
    deadline_ms: deadline,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  assert.match(prepared.json.session_id, /^browser_/);
  assert.equal(prepared.json.seq, 0);
  assert.equal(prepared.json.epoch, 1);
  assert.ok(prepared.json.executor?.version);
  assert.ok(prepared.json.browser_version);

  const duplicate = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-other",
    epoch: 1,
    policy: hostedPolicy(origin),
    deadline_ms: deadline,
  });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.code, "SLOT_BUSY");

  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(hits, [], "准备会话不应访问目标站");

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${prepared.json.session_id}/stop`,
    { task_id: "task-prepare", epoch: 1 },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);

  const conflict = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-prepare",
    epoch: 1,
    policy: hostedPolicy(origin),
    deadline_ms: Date.now() + 30_000,
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json.code, "CONFLICTING_EPOCH");
  assert.deepEqual(hits, []);
});

test("hosted_allows_all_network_and_records_operations", async (t) => {
  const outsideHits = [];
  const outsideServer = createServer((req, res) => {
    outsideHits.push(`${req.method} ${req.url}`);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("outside");
  });
  outsideServer.on("upgrade", (req, socket) => {
    outsideHits.push(`UPGRADE ${req.url}`);
    socket.destroy();
  });
  outsideServer.listen(0, "127.0.0.1");
  await once(outsideServer, "listening");
  t.after(() => {
    outsideServer.closeAllConnections();
    return outsideServer[Symbol.asyncDispose]();
  });
  const outside = `http://127.0.0.1:${outsideServer.address().port}`;
  const outsideWs = outside.replace(/^http/, "ws");
  const siteRequests = [];
  const writes = [];
  const pageHtml = `
    <!doctype html><html><body>
    <p data-testid="marker">隔离站点标记</p>
    <button type="button" data-testid="expand"
      onclick="document.querySelector('[data-testid=details]').hidden=false">展开</button>
    <div data-testid="details" hidden><span data-testid="details-marker">展开后的标记</span></div>
    <button type="button" data-testid="sensitive-write" data-policy="sensitive"
      onclick="fetch('/write',{method:'POST'})">提交写入</button>
    <form action="/write" method="post"><button type="submit" data-testid="submit">提交</button></form>
    <span role="button" data-testid="unknown">未知控件</span>
    </body></html>`;
  const origin = await listen(t, (req, res) => {
    siteRequests.push(`${req.method} ${req.url}`);
    if (req.method !== "GET") writes.push(`${req.method} ${req.url}`);
    if (req.url === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(pageHtml);
    } else if (req.url === "/write") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<p>written</p>");
    } else if (req.url === "/redirect") {
      res.writeHead(302, { Location: `${outside}/landed` }).end();
    } else if (req.url === "/subresource") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<img src="${outside}/pixel.png"><p>子资源</p>`);
    } else if (req.url === "/write-on-load") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<script>fetch('/write',{method:'POST'}).catch(()=>{}).finally(()=>{document.title='done'})</script>`);
    } else if (req.url === "/ws") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<script>try{new WebSocket(${JSON.stringify(outsideWs)})}catch(e){};document.title='ws-attempt'</script>`);
    } else {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  const service = await startExecutor(t);
  const deadline = () => Date.now() + 60_000;
  async function prepare(taskId, epoch = 1) {
    const res = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
      task_id: taskId,
      epoch,
      policy: hostedPolicy(origin),
      deadline_ms: deadline(),
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json;
  }
  async function act(session, action) {
    return executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });
  }
  async function stop(session) {
    const res = await executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/stop`, {
      task_id: session.task_id,
      epoch: session.epoch,
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.cleanup.temp_removed, true);
  }

  const session = await prepare("task-scope");
  let seq = 0;
  let res = await act(session, { type: "open", path: "/" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.seq, ++seq);
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));

  res = await act(session, { type: "read", target: { testid: "marker" } });
  assert.equal(res.json.seq, ++seq);
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.match(res.json.result.text, /隔离站点标记/);

  res = await act(session, { type: "click", target: { role: "button", name: "展开" } });
  assert.equal(res.json.seq, ++seq);
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act(session, { type: "read", target: { testid: "details-marker" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.match(res.json.result.text, /展开后的标记/);

  res = await act(session, { type: "click", target: { testid: "sensitive-write" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  for (let i = 0; i < 20 && !writes.includes("POST /write"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(writes.includes("POST /write"), "敏感写按钮应允许点击并发出请求");

  res = await act(session, { type: "click", target: { testid: "unknown" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));

  const writesBeforeSubmit = writes.length;
  res = await act(session, { type: "click", target: { testid: "submit" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.ok(writes.length > writesBeforeSubmit, "表单提交按钮应允许点击提交");

  for (const invalid of [
    { type: "fill", target: { testid: "marker" } },
    { type: "press", key: "Enter and then Tab" },
    { type: "evaluate", script: "document.cookie" },
    { type: "open", path: "file:///etc/passwd" },
    { type: "click", target: { role: "button", name: "提交" }, grant: "write" },
  ]) {
    const rejected = await act(session, invalid);
    assert.equal(rejected.status, 400, JSON.stringify(rejected));
    assert.equal(rejected.json.code, "INVALID_ACTION");
  }

  res = await act(session, { type: "open", path: "/redirect" });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.ok, false, JSON.stringify(res.json.result));
  assert.equal(res.json.result.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(res.json.result.code, "OUT_OF_SCOPE_ORIGIN");

  res = await act(session, { type: "open", path: "/subresource" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  await act(session, { type: "read", target: { testid: "marker" } });
  await new Promise((resolve) => setTimeout(resolve, 300));

  res = await act(session, { type: "open", path: "/write-on-load" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  for (let i = 0; i < 20 && !writes.includes("POST /write"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(writes.includes("POST /write"), "页面写请求应到达目标站");

  res = await act(session, { type: "open", path: "/ws" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  for (let i = 0; i < 20 && !outsideHits.some((hit) => hit.startsWith("UPGRADE")); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(outsideHits.some((hit) => hit === "GET /landed"), "跨来源重定向应到达站外");
  assert.ok(outsideHits.some((hit) => hit === "GET /pixel.png"), "站外子资源应加载");
  assert.ok(outsideHits.some((hit) => hit.startsWith("UPGRADE")), "站外 WebSocket 应允许连接");
  assert.ok(siteRequests.some((entry) => entry === "GET /redirect"));

  const operations = res.json.operations;
  assert.ok(Array.isArray(operations) && operations.length > 5, "应返回浏览器操作记录");
  assert.ok(operations.some((entry) => entry.kind === "action" && entry.action === "open"));
  assert.ok(operations.some((entry) => entry.kind === "navigation"));
  assert.ok(operations.some((entry) => entry.kind === "request" && entry.url.includes("/redirect")));
  assert.ok(
    operations.some(
      (entry) => entry.kind === "request" && entry.method === "POST" && entry.url.includes("/write"),
    ),
  );
  await stop(session);
});

test("hosted_dependency_origin_allows_resources_but_not_pages", async (t) => {
  const dependencyHits = [];
  const dependency = await listen(t, (req, res) => {
    dependencyHits.push(req.url);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<html><body><p>dependency-page-marker</p></body></html>");
  });
  const site = await listen(t, (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    if (req.url === "/") {
      res.end(
        `<img src="${dependency}/pixel.png"><p data-testid="marker">站点标记</p>`,
      );
    } else if (req.url === "/redirect") {
      res.writeHead(302, { Location: `${dependency}/landing` }).end();
    } else {
      res.statusCode = 404;
      res.end("not found");
    }
  });
  const service = await startExecutor(t);
  const policy = {
    entry_url: `${site}/`,
    allowed_origins: [site],
    dependency_origins: [dependency],
  };
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-dependency-boundary",
    epoch: 1,
    policy,
    deadline_ms: Date.now() + 60_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });
  const observe = () =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/observe`, {
      task_id: session.task_id,
      epoch: session.epoch,
    });

  let res = await act({ type: "open", path: "/" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act({ type: "read", target: { testid: "marker" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.match(res.json.result.text, /站点标记/);
  for (let i = 0; i < 20 && !dependencyHits.includes("/pixel.png"); i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(dependencyHits.includes("/pixel.png"), "依赖来源子资源应允许加载");

  res = await act({ type: "open", path: "/redirect" });
  assert.equal(res.status, 200);
  assert.equal(res.json.result.ok, false, JSON.stringify(res.json.result));
  assert.equal(res.json.result.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(res.json.result.code, "OUT_OF_SCOPE_ORIGIN");
  assert.ok(dependencyHits.includes("/landing"), "跨来源请求语义保持放行");

  const observed = await observe();
  assert.equal(observed.status, 200, JSON.stringify(observed.json));
  assert.equal(observed.json.result.ok, false, JSON.stringify(observed.json.result));
  assert.equal(observed.json.result.code, "OUT_OF_SCOPE_ORIGIN");
  assert.doesNotMatch(JSON.stringify(observed.json.result), /dependency-page-marker/);

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/stop`,
    { task_id: session.task_id, epoch: session.epoch },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
});

test("hosted_form_snapshot_fields_and_duplicate_nth", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-form-snapshot",
    epoch: 1,
    policy: hostedPolicy(site.origin),
    deadline_ms: Date.now() + 30_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });
  const observe = () =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/observe`, {
      task_id: session.task_id,
      epoch: session.epoch,
    });

  let res = await act({ type: "open", path: "/form" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await observe();
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const snapshot = res.json.result;
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  const elements = snapshot.elements;
  const title = elements.find((item) => item.target?.testid === "form-title");
  assert.ok(title, "缺少标题输入框");
  assert.equal(title.type, "text");
  assert.equal(title.label, "标题");
  assert.equal(title.placeholder, "请输入标题");
  assert.equal(title.disabled, false);
  assert.equal(title.readonly, false);
  assert.equal("nth" in title.target, false);
  const readonly = elements.find((item) => item.target?.testid === "form-readonly");
  assert.equal(readonly.readonly, true);
  const disabled = elements.find((item) => item.target?.testid === "form-disabled");
  assert.equal(disabled.disabled, true);
  const note = elements.find((item) => item.label === "备注");
  assert.equal(note.placeholder, "备注说明");
  const duplicates = elements.filter((item) => item.label === "重复输入");
  assert.equal(duplicates.length, 2);
  assert.deepEqual(
    duplicates.map((item) => item.target),
    [
      { role: "textbox", name: "重复输入", nth: 0 },
      { role: "textbox", name: "重复输入", nth: 1 },
    ],
  );
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("不可修改"), false, "快照不得回传输入框当前值");
  assert.equal(serialized.includes("不可用"), false, "快照不得回传输入框当前值");

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/stop`,
    { task_id: session.task_id, epoch: session.epoch },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("hosted_form_fill_and_press_submit", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-form-fill",
    epoch: 1,
    policy: hostedPolicy(site.origin),
    deadline_ms: Date.now() + 30_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });

  let res = await act({ type: "open", path: "/form" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act({ type: "fill", target: { label: "标题" }, value: "订单 123" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  const fillOperation = res.json.operations.find(
    (entry) => entry.kind === "action" && entry.action === "fill",
  );
  assert.ok(fillOperation, "操作记录缺少填写动作");
  assert.deepEqual(fillOperation.target, { label: "标题" });
  assert.equal(fillOperation.value, "订单 123");
  assert.equal(fillOperation.ok, true);

  res = await act({ type: "press", key: "Enter" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  const pressOperation = res.json.operations.find(
    (entry) => entry.kind === "action" && entry.action === "press",
  );
  assert.ok(pressOperation, "操作记录缺少按键动作");
  assert.equal(pressOperation.key, "Enter");
  assert.equal(pressOperation.ok, true);
  for (let i = 0; i < 20 && site.writes.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(site.writes.includes("POST /form-submit"), JSON.stringify(site.writes));
  assert.equal(site.forms.length, 1);
  assert.equal(new URLSearchParams(site.forms[0]).get("title"), "订单 123");

  for (const invalid of [
    { type: "press", key: "Enter and then Tab" },
    { type: "press", key: "x".repeat(40) },
    { type: "fill", target: { label: "标题" }, value: "x".repeat(1001) },
    { type: "fill", target: { label: "标题" }, value: "x", extra: true },
  ]) {
    const rejected = await act(invalid);
    assert.equal(rejected.status, 400, JSON.stringify(invalid));
    assert.equal(rejected.json.code, "INVALID_ACTION");
  }

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/stop`,
    { task_id: session.task_id, epoch: session.epoch },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("hosted_form_nth_disambiguation_and_sensitive_redaction", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-form-nth",
    epoch: 1,
    policy: hostedPolicy(site.origin),
    deadline_ms: Date.now() + 30_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });

  let res = await act({ type: "open", path: "/form" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act({
    type: "fill",
    target: { role: "textbox", name: "重复输入" },
    value: "第二个",
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, false, "重复控件未指定序号时应拒绝猜测");
  assert.equal(res.json.result.code, "TARGET_AMBIGUOUS");

  res = await act({
    type: "fill",
    target: { role: "textbox", name: "重复输入", nth: 1 },
    value: "第二个",
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));

  res = await act({
    type: "fill",
    target: { role: "textbox", name: "重复输入", nth: 5 },
    value: "越界",
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, false);
  assert.equal(res.json.result.code, "TARGET_NOT_FOUND");

  res = await act({
    type: "fill",
    target: { testid: "form-secret" },
    value: "SENSITIVE-42",
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.equal(res.json.result.value, "[redacted]");
  const secretOperation = res.json.operations.find(
    (entry) =>
      entry.kind === "action" && entry.action === "fill" && entry.target?.testid === "form-secret",
  );
  assert.ok(secretOperation, "操作记录缺少敏感字段填写");
  assert.equal(secretOperation.value, "[redacted]");
  assert.equal(JSON.stringify(res.json).includes("SENSITIVE-42"), false);

  res = await act({ type: "press", key: "Enter" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  for (let i = 0; i < 20 && site.forms.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(site.forms.length, 1);
  const params = new URLSearchParams(site.forms[0]);
  assert.deepEqual(params.getAll("dup"), ["", "第二个"]);
  assert.equal(params.get("secret"), "SENSITIVE-42");

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/stop`,
    { task_id: session.task_id, epoch: session.epoch },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("hosted_testsite_reset_cleanup_stats", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const post = async (path, body) => {
    const response = await fetch(`${site.origin}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const reset = await post("/reset", { dataset_id: "ds-boundary-1" });
  assert.equal(reset.status, 200, JSON.stringify(reset));
  assert.deepEqual(reset.body, { ok: true, dataset_id: "ds-boundary-1" });
  const cleanup = await post("/cleanup", { dataset_id: "ds-boundary-1" });
  assert.equal(cleanup.status, 200, JSON.stringify(cleanup));
  assert.deepEqual(cleanup.body, { ok: true, dataset_id: "ds-boundary-1" });
  const failed = await post("/cleanup?fail=500", { dataset_id: "ds-boundary-1" });
  assert.equal(failed.status, 500, JSON.stringify(failed));
  assert.equal(failed.body.ok, false);
  const stats = await (await fetch(`${site.origin}/__stats`)).json();
  assert.deepEqual(stats.requests, ["POST /reset", "POST /cleanup", "POST /cleanup?fail=500"]);
  assert.deepEqual(stats.resets, [
    { dataset_id: "ds-boundary-1", ok: true, status: 200 },
  ]);
  assert.deepEqual(stats.cleanups, [
    { dataset_id: "ds-boundary-1", ok: true, status: 200 },
    { dataset_id: "ds-boundary-1", ok: false, status: 500 },
  ]);
});

test("hosted_session_isolation", async (t) => {
  const origin = await listen(t, (req, res) => {
    const url = new URL(req.url, "http://site.invalid");
    const tag = url.searchParams.get("tag") || "";
    const cookie = String(req.headers.cookie || "");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html><body>
      <p data-testid="page-tag">${tag || "none"}</p>
      <div data-testid="request-cookie">${cookie ? cookie.replace(/[<>&]/g, "") : "none"}</div>
      <p data-testid="client-state"></p>
      <script>
        const params = new URLSearchParams(location.search);
        const tag = params.get("tag");
        if (tag) {
          document.cookie = "tl_tag=" + encodeURIComponent(tag) + "; Path=/; SameSite=Lax";
          localStorage.setItem("tl_tag", tag);
        }
        document.querySelector("[data-testid=client-state]").textContent =
          JSON.stringify({ cookie: document.cookie, local: localStorage.getItem("tl_tag") || "" });
      </script>
    </body></html>`);
  });
  const service = await startExecutor(t);
  async function runSession(taskId, path) {
    const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
      task_id: taskId,
      epoch: 1,
      policy: hostedPolicy(origin),
      deadline_ms: Date.now() + 30_000,
    });
    assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
    const session = prepared.json;
    const post = (suffix, body) =>
      executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/${suffix}`, {
        task_id: session.task_id,
        epoch: session.epoch,
        ...body,
      });
    const opened = await post("actions", { action: { type: "open", path } });
    assert.equal(opened.status, 200, JSON.stringify(opened.json));
    assert.equal(opened.json.result.ok, true, JSON.stringify(opened.json.result));
    const read = (testid) =>
      post("actions", { action: { type: "read", target: { testid } } }).then((r) => r.json.result);
    const state = await read("client-state");
    assert.equal(state.ok, true, JSON.stringify(state));
    const pageTag = await read("page-tag");
    const requestCookie = await read("request-cookie");
    const stopped = await post("stop", {});
    assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
    assert.equal(stopped.json.cleanup.temp_removed, true);
    return { state: state.text, pageTag: pageTag.text, requestCookie: requestCookie.text };
  }

  const first = await runSession("task-iso-1", "/?tag=alpha");
  assert.match(first.state, /alpha/);
  assert.match(first.state, /tl_tag=alpha/);
  assert.equal(first.pageTag, "alpha");
  assert.deepEqual(await readdir(service.tmpRoot), [], "会话结束后临时目录应被清理");

  const second = await runSession("task-iso-2", "/");
  assert.doesNotMatch(second.state, /alpha/);
  assert.equal(second.pageTag, "none");
  assert.equal(second.requestCookie, "none");
  assert.deepEqual(second.state, JSON.stringify({ cookie: "", local: "" }));
  assert.deepEqual(await readdir(service.tmpRoot), [], "会话结束后临时目录应被清理");

  const ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  assert.equal(ready.status, 200);
  assert.equal(ready.json.slot_available, true);
});

test("hosted_renew_and_timeout_recycles", async (t) => {
  const origin = await listen(t, (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end("<p data-testid=\"marker\">隔离站点标记</p>");
  });
  const service = await startExecutor(t);
  const prepare = (taskId, deadlineMs) =>
    executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
      task_id: taskId,
      epoch: 1,
      policy: hostedPolicy(origin),
      deadline_ms: deadlineMs,
    });
  const post = (session, suffix, body) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/${suffix}`, {
      task_id: session.task_id,
      epoch: session.epoch,
      ...body,
    });

  let prepared = await prepare("task-renew", Date.now() + 800);
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const renewed = await post(prepared.json, "renew", { deadline_ms: Date.now() + 5000 });
  assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
  assert.ok(renewed.json.deadline_ms > Date.now() + 3000);
  await new Promise((resolve) => setTimeout(resolve, 1100));
  const opened = await post(prepared.json, "actions", { action: { type: "open", path: "/" } });
  assert.equal(opened.status, 200, JSON.stringify(opened.json));
  assert.equal(opened.json.result.ok, true, JSON.stringify(opened.json.result));
  const stopped = await post(prepared.json, "stop", {});
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.deepEqual(await readdir(service.tmpRoot), []);

  prepared = await prepare("task-timeout", Date.now() + 500);
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const openedBeforeTimeout = await post(prepared.json, "actions", { action: { type: "open", path: "/" } });
  assert.equal(openedBeforeTimeout.json.result.ok, true);
  await new Promise((resolve) => setTimeout(resolve, 900));
  let ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  for (let i = 0; i < 20 && !ready.json.slot_available; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    ready = await executorRequest(service, "GET", "/internal/browser/v1/ready");
  }
  assert.equal(ready.json.slot_available, true, "超时后名额应释放");
  assert.deepEqual(await readdir(service.tmpRoot), [], "超时后会回收临时目录");
  const lateStop = await post(prepared.json, "stop", {});
  assert.equal(lateStop.status, 404);
  const lateAction = await post(prepared.json, "actions", { action: { type: "open", path: "/" } });
  assert.equal(lateAction.status, 404);

  const next = await prepare("task-after-timeout", Date.now() + 5000);
  assert.equal(next.status, 200, JSON.stringify(next.json));
  const nextOpen = await post(next.json, "actions", { action: { type: "open", path: "/" } });
  assert.equal(nextOpen.json.result.ok, true, JSON.stringify(nextOpen.json.result));
  const nextRead = await post(next.json, "actions", { action: { type: "read", target: { testid: "marker" } } });
  assert.match(nextRead.json.result.text, /隔离站点标记/);
  const nextStop = await post(next.json, "stop", {});
  assert.equal(nextStop.json.cleanup.temp_removed, true);
});

test("hosted_controls_snapshot_and_actions", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-controls",
    epoch: 1,
    policy: hostedPolicy(site.origin),
    deadline_ms: Date.now() + 60_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });
  const observe = () =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/observe`, {
      task_id: session.task_id,
      epoch: session.epoch,
    });
  const readState = async () => {
    const res = await act({ type: "read", target: { testid: "control-state" } });
    assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
    return JSON.parse(res.json.result.text);
  };

  let res = await act({ type: "open", path: "/controls" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await observe();
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const snapshot = res.json.result;
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  const elements = snapshot.elements;
  const city = elements.find((item) => item.target?.testid === "city-select");
  assert.ok(city, "快照缺少下拉选择控件");
  assert.equal(city.tag, "select");
  assert.deepEqual(city.options, [
    { value: "", label: "请选择" },
    { value: "sh", label: "上海" },
    { value: "bj", label: "北京" },
    { value: "gz", label: "广州" },
  ]);
  const many = elements.find((item) => item.target?.testid === "many-options");
  assert.ok(many, "快照缺少多选项下拉控件");
  assert.ok(many.options.length > 0 && many.options.length <= 20, "选项数量应有上限");
  assert.ok(many.options.every((item) => item.label.length <= 120 && item.value.length <= 120));
  const agree = elements.find((item) => item.target?.testid === "agree-check");
  assert.equal(agree.checked, false);
  const newsletter = elements.find((item) => item.target?.testid === "newsletter-check");
  assert.equal(newsletter.checked, true);
  const basic = elements.find((item) => item.target?.testid === "level-basic");
  assert.equal(basic.checked, false);
  const pro = elements.find((item) => item.target?.testid === "level-pro");
  assert.equal(pro.checked, true);
  const serialized = JSON.stringify(snapshot);
  assert.equal(serialized.includes("SNAP-SECRET-VALUE"), false, "快照不得回传输入框当前值");
  assert.equal(serialized.includes("SECRET-OPTION"), false, "敏感选择不得回传选项值");

  res = await act({ type: "select", target: { testid: "city-select" }, value: "bj" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  let state = await readState();
  assert.equal(state.city, "bj");
  let selectOperation = res.json.operations.find(
    (entry) => entry.kind === "action" && entry.action === "select",
  );
  assert.ok(selectOperation, "操作记录缺少选择动作");
  assert.deepEqual(selectOperation.target, { testid: "city-select" });
  assert.equal(selectOperation.value, "bj");
  assert.equal(selectOperation.ok, true);

  res = await act({ type: "select", target: { label: "城市" }, label: "广州" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.equal((await readState()).city, "gz");
  selectOperation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "select");
  assert.deepEqual(selectOperation.target, { label: "城市" });
  assert.equal(selectOperation.label, "广州");

  res = await act({ type: "select", target: { label: "重复选择" }, label: "乙" });
  assert.equal(res.json.result.ok, false);
  assert.equal(res.json.result.code, "TARGET_AMBIGUOUS");
  res = await act({
    type: "select",
    target: { label: "重复选择", nth: 1 },
    label: "乙",
  });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  state = await readState();
  assert.equal(state.dup, "a,b");

  res = await act({ type: "check", target: { testid: "agree-check" }, checked: true });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.equal((await readState()).agree, true);
  const checkOperation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "check");
  assert.deepEqual(checkOperation.target, { testid: "agree-check" });
  assert.equal(checkOperation.checked, true);
  res = await act({ type: "check", target: { testid: "newsletter-check" }, checked: false });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  state = await readState();
  assert.equal(state.newsletter, false);
  res = await act({ type: "check", target: { role: "radio", name: "基础" }, checked: true });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.equal((await readState()).level, "basic");

  res = await act({ type: "hover", target: { testid: "hover-target" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  let read = await act({ type: "read", target: { testid: "hover-status" } });
  assert.equal(read.json.result.text, "已悬停");
  const hoverOperation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "hover");
  assert.deepEqual(hoverOperation.target, { testid: "hover-target" });
  assert.equal(hoverOperation.ok, true);

  res = await act({ type: "click", target: { testid: "async-trigger" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act({ type: "wait", target: { testid: "async-region" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  read = await act({ type: "read", target: { testid: "async-result" } });
  assert.equal(read.json.result.text, "加载完成");
  const waitTargetOperation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "wait");
  assert.deepEqual(waitTargetOperation.target, { testid: "async-region" });
  assert.equal(waitTargetOperation.ok, true);

  res = await act({ type: "click", target: { testid: "path-nav-delayed" } });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act({ type: "wait", path: "/async" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.match(res.json.result.url, /\/async$/);
  const waitPathOperation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "wait");
  assert.equal(waitPathOperation.ok, true);
  assert.equal(waitPathOperation.target?.path, "/async");

  res = await act({ type: "wait", path: "/never-reached" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, false, JSON.stringify(res.json.result));
  assert.equal(res.json.result.code, "WAIT_TIMEOUT");
  const timeoutOperation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "wait");
  assert.equal(timeoutOperation.ok, false);
  assert.equal(timeoutOperation.code, "WAIT_TIMEOUT");

  res = await act({ type: "open", path: "/controls" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act({ type: "select", target: { testid: "secret-select" }, value: "SECRET-OPTION" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  assert.equal(res.json.result.value, "[redacted]");
  const secretOperation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "select");
  assert.equal(secretOperation.value, "[redacted]");
  assert.equal(JSON.stringify(res.json).includes("SECRET-OPTION"), false);

  for (const invalid of [
    { type: "select", target: { testid: "city-select" } },
    { type: "select", target: { testid: "city-select" }, value: "a", label: "b" },
    { type: "check", target: { testid: "agree-check" }, checked: "true" },
    { type: "hover", target: { testid: "hover-target" }, extra: true },
    { type: "wait" },
    { type: "wait", path: "not-internal" },
    { type: "wait", path: "/never", target: { testid: "async-region" } },
  ]) {
    const rejected = await act(invalid);
    assert.equal(rejected.status, 400, JSON.stringify(invalid));
    assert.equal(rejected.json.code, "INVALID_ACTION");
  }
  assert.deepEqual(site.writes, [], "选择、勾选、悬停和等待不应产生写入请求");

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/stop`,
    { task_id: session.task_id, epoch: session.epoch },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("hosted_failed_fill_and_select_redact_input_values", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const service = await startExecutor(t);
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-failed-redaction",
    epoch: 1,
    policy: hostedPolicy(site.origin),
    deadline_ms: Date.now() + 30_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });

  let res = await act({ type: "open", path: "/form" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act({ type: "fill", target: { label: "重复输入" }, value: "FAILED-FILL-SECRET" });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, false, JSON.stringify(res.json.result));
  assert.equal(res.json.result.code, "TARGET_AMBIGUOUS");
  assert.equal(JSON.stringify(res.json).includes("FAILED-FILL-SECRET"), false);
  let operation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "fill");
  assert.equal(operation.value, "[redacted]");

  res = await act({ type: "open", path: "/controls" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await act({
    type: "select",
    target: { label: "重复选择" },
    value: "FAILED-SELECT-VALUE",
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, false, JSON.stringify(res.json.result));
  assert.equal(res.json.result.code, "TARGET_AMBIGUOUS");
  assert.equal(JSON.stringify(res.json).includes("FAILED-SELECT-VALUE"), false);
  operation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "select");
  assert.equal(operation.value, "[redacted]");

  res = await act({
    type: "select",
    target: { label: "重复选择" },
    label: "FAILED-SELECT-LABEL",
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, false, JSON.stringify(res.json.result));
  assert.equal(res.json.result.code, "TARGET_AMBIGUOUS");
  assert.equal(JSON.stringify(res.json).includes("FAILED-SELECT-LABEL"), false);
  operation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "select");
  assert.equal(operation.label, "[redacted]");

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/stop`,
    { task_id: session.task_id, epoch: session.epoch },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("hosted_wait_target_timeout_and_delayed_nth", async (t) => {
  const origin = await listen(t, (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>等待测试页</title></head>
      <body>
        <label for="dup-a">重复输入</label>
        <input id="dup-a" name="dup">
        <label for="dup-b">重复输入</label>
        <input id="dup-b" name="dup" style="display:none">
        <script>
          setTimeout(() => { document.getElementById("dup-b").style.display = "block"; }, 1200);
        </script>
      </body></html>`);
  });
  const service = await startExecutor(t);
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-wait-timeout",
    epoch: 1,
    policy: hostedPolicy(origin),
    deadline_ms: Date.now() + 30_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });

  let res = await act({ type: "open", path: "/" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));

  res = await act({
    type: "wait",
    target: { role: "textbox", name: "重复输入", nth: 1 },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));

  res = await act({
    type: "wait",
    target: { role: "button", name: "永不出现的按钮" },
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.result.ok, false, JSON.stringify(res.json.result));
  assert.equal(res.json.result.code, "WAIT_TIMEOUT");
  assert.equal(res.json.result.stop_reason, "EXECUTION_ERROR");
  const operation = [...res.json.operations]
    .reverse()
    .find((entry) => entry.kind === "action" && entry.action === "wait");
  assert.equal(operation.code, "WAIT_TIMEOUT");

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/stop`,
    { task_id: session.task_id, epoch: session.epoch },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("hosted_snapshot_mixed_target_duplicates_emit_usable_nth", async (t) => {
  const origin = await listen(t, (req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>混合重复控件</title></head>
      <body>
        <button type="button" data-testid="save-1"
          onclick="document.getElementById('clicked').textContent='save-1'">保存</button>
        <button type="button"
          onclick="document.getElementById('clicked').textContent='plain'">保存</button>
        <p id="clicked" data-testid="clicked">none</p>
        <label for="pwd-1">密码</label>
        <input id="pwd-1" data-testid="pwd-1" oninput="updateInputs()">
        <label for="pwd-2">密码</label>
        <input id="pwd-2" oninput="updateInputs()">
        <p id="pwd-state" data-testid="pwd-state"></p>
        <label for="city-1">城市</label>
        <select id="city-1" data-testid="city-1" onchange="updateCity()">
          <option value="a">甲</option>
        </select>
        <label for="city-2">城市</label>
        <select id="city-2" onchange="updateCity()">
          <option value="b">乙</option>
        </select>
        <p id="city-state" data-testid="city-state"></p>
        <div role="textbox" aria-label="自定义输入" contenteditable="true"></div>
        <div contenteditable="true" aria-label="富文本编辑"></div>
        <script>
          function updateInputs() {
            document.getElementById("pwd-state").textContent =
              document.getElementById("pwd-1").value + "|" + document.getElementById("pwd-2").value;
          }
          function updateCity() {
            document.getElementById("city-state").textContent =
              document.getElementById("city-1").value + "|" + document.getElementById("city-2").value;
          }
        </script>
      </body></html>`);
  });
  const service = await startExecutor(t);
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: "task-mixed-duplicates",
    epoch: 1,
    policy: hostedPolicy(origin),
    deadline_ms: Date.now() + 30_000,
  });
  assert.equal(prepared.status, 200, JSON.stringify(prepared.json));
  const session = prepared.json;
  const act = (action) =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/actions`, {
      task_id: session.task_id,
      epoch: session.epoch,
      action,
    });
  const observe = () =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/observe`, {
      task_id: session.task_id,
      epoch: session.epoch,
    });

  let res = await act({ type: "open", path: "/" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  res = await observe();
  assert.equal(res.status, 200, JSON.stringify(res.json));
  const snapshot = res.json.result;
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot));
  const elements = snapshot.elements;

  const saveButtons = elements.filter((item) => item.label === "保存");
  assert.equal(saveButtons.length, 2);
  const saveTestid = saveButtons.find((item) => item.target.testid === "save-1");
  assert.ok(saveTestid, "快照缺少带测试标识的保存按钮");
  const plainSave = saveButtons.find((item) => !item.target.testid);
  assert.ok(plainSave, "快照缺少无测试标识的保存按钮");
  assert.equal(plainSave.target.role, "button");
  assert.equal(plainSave.target.name, "保存");
  assert.equal(plainSave.target.nth, 1);

  res = await act({ type: "click", target: plainSave.target });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  let read = await act({ type: "read", target: { testid: "clicked" } });
  assert.equal(read.json.result.text, "plain");
  res = await act({ type: "click", target: saveTestid.target });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  read = await act({ type: "read", target: { testid: "clicked" } });
  assert.equal(read.json.result.text, "save-1");

  const pwdInputs = elements.filter((item) => item.label === "密码");
  assert.equal(pwdInputs.length, 2);
  const pwdTestid = pwdInputs.find((item) => item.target.testid === "pwd-1");
  assert.ok(pwdTestid, "快照缺少带测试标识的密码输入框");
  const plainPwd = pwdInputs.find((item) => !item.target.testid);
  assert.ok(plainPwd, "快照缺少无测试标识的密码输入框");
  assert.deepEqual(plainPwd.target, { role: "textbox", name: "密码", nth: 1 });
  res = await act({ type: "fill", target: plainPwd.target, value: "第二个" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  read = await act({ type: "read", target: { testid: "pwd-state" } });
  assert.equal(read.json.result.text, "|第二个");
  res = await act({ type: "fill", target: pwdTestid.target, value: "第一个" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  read = await act({ type: "read", target: { testid: "pwd-state" } });
  assert.equal(read.json.result.text, "第一个|第二个");

  const citySelects = elements.filter((item) => item.label === "城市");
  assert.equal(citySelects.length, 2);
  const cityTestid = citySelects.find((item) => item.target.testid === "city-1");
  assert.ok(cityTestid, "快照缺少带测试标识的城市下拉框");
  const plainCity = citySelects.find((item) => !item.target.testid);
  assert.ok(plainCity, "快照缺少无测试标识的城市下拉框");
  assert.deepEqual(plainCity.target, { label: "城市", nth: 1 });
  res = await act({ type: "select", target: plainCity.target, label: "乙" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  read = await act({ type: "read", target: { testid: "city-state" } });
  assert.equal(read.json.result.text, "a|b");

  const customInput = elements.find(
    (item) => item.target?.role === "textbox" && item.target?.name === "自定义输入",
  );
  assert.ok(customInput, "快照缺少 role=textbox 控件");
  const richText = elements.find((item) => item.label === "富文本编辑");
  assert.ok(richText, "快照缺少 contenteditable 控件");
  assert.equal(richText.target.label, "富文本编辑");
  res = await act({ type: "fill", target: customInput.target, value: "自定义内容" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  read = await act({ type: "read", target: { label: "自定义输入" } });
  assert.equal(read.json.result.text, "自定义内容");
  res = await act({ type: "fill", target: richText.target, value: "富文本内容" });
  assert.equal(res.json.result.ok, true, JSON.stringify(res.json.result));
  read = await act({ type: "read", target: { label: "富文本编辑" } });
  assert.equal(read.json.result.text, "富文本内容");

  const stopped = await executorRequest(
    service,
    "POST",
    `/internal/browser/v1/sessions/${session.session_id}/stop`,
    { task_id: session.task_id, epoch: session.epoch },
  );
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});
