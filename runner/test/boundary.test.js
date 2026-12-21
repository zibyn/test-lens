import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { runExploration } from "../lib/explore.js";
import { defaultPolicy } from "../lib/policy.js";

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

test("模型返回前发生越界请求时停止探索并记录证据", async (t) => {
  const outside = await outsideOrigin(t);
  const ready = Promise.withResolvers();
  const done = Promise.withResolvers();
  const origin = await listen(t, async (req, res) => {
    if (req.url === "/wait") {
      await ready.promise;
    } else if (req.url === "/model") {
      ready.resolve();
      await done.promise;
    } else if (req.url === "/done") {
      done.resolve();
    } else {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.write(`<script>fetch('/wait').then(() => fetch('${outside}')).finally(() => fetch('/done'))</script>`);
    }
    res.end();
  });
  const dir = await mkdtemp(path.join(tmpdir(), "test-lens-boundary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const stub = path.join(dir, "model.mjs");
  await writeFile(stub, `#!/usr/bin/env node
await fetch("${origin}/model");
const result = JSON.stringify({ action: "finish", goal_reached: true, basis: "stub" });
console.log(JSON.stringify({ result, modelUsage: { "stub-model": 1 } }));
`, { mode: 0o700 });
  const result = await runExploration({
    kind: "exploration",
    url: origin,
    goal: "延迟越界请求应停止探索",
    authorized_origins: [origin],
    budget: { max_steps: 4, max_model_calls: 2, max_duration_ms: 15000 },
  }, {
    browser,
    platform: null,
    runRoot: dir,
    env: { ...process.env, TEST_LENS_MODEL_COMMAND: stub },
  });
  assert.equal(result.model_version, "stub-model");
  assert.equal(result.status, "stopped");
  assert.equal(result.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(result.stop_detail, "NETWORK_OUT_OF_SCOPE");
  const stop = result.evidence.find((entry) => entry.source === "policy");
  assert.equal(stop.facts.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(stop.facts.code, "NETWORK_OUT_OF_SCOPE");
  assert.ok(result.missing_evidence.length > 0);
});
