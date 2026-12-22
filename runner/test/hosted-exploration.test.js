import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { access, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { launchChromium } from "../lib/browser.js";
import { runExploration } from "../lib/explore.js";
import { startTestSite } from "../testsite/site.mjs";

async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function makeStub(dir, body, { marker = null } = {}) {
  const stub = path.join(dir, `model-${randomBytes(3).toString("hex")}.mjs`);
  const markerLine = marker
    ? `import { writeFile } from "node:fs/promises";\nawait writeFile(${JSON.stringify(marker)}, "called");\n`
    : "";
  await writeFile(
    stub,
    `#!/usr/bin/env node\n${markerLine}let input = "";\nprocess.stdin.on("data", (chunk) => { input += chunk.toString("utf8"); });\nprocess.stdin.on("end", () => {\n${body}\n});\n`,
    { mode: 0o700 },
  );
  return stub;
}

function constantActionStub(action) {
  return `  console.log(JSON.stringify({ result: JSON.stringify(${JSON.stringify(action)}), modelUsage: { "stub-model": 1 } }));`;
}

async function promptStubForLabel(label) {
  return `  const start = input.indexOf("{");\n  const state = JSON.parse(input.slice(start));\n  const element = (state.page.elements || []).find((item) => item.label === ${JSON.stringify(label)});\n  if (!element) {\n    console.log(JSON.stringify({ result: JSON.stringify({ action: "finish", goal_reached: false, basis: "missing control" }), modelUsage: { "stub-model": 1 } }));\n    return;\n  }\n  console.log(JSON.stringify({ result: JSON.stringify({ action: "click", index: element.index }), modelUsage: { "stub-model": 1 } }));`;
}

test("untrusted_actions_stay_bounded", async (t) => {
  const { browser } = await launchChromium();
  t.after(() => browser.close());

  await t.test("越界导航在请求前停止且不触达外部服务器", async (t) => {
    const outsideHits = [];
    const outside = await listen(t, (req, res) => {
      outsideHits.push(`${req.method} ${req.url}`);
      res.end("outside");
    });
    const site = await startTestSite({ host: "127.0.0.1", port: 0 });
    t.after(() => site.close());
    const dir = await mkdtemp(path.join(tmpdir(), "test-lens-explore-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stub = await makeStub(
      dir,
      constantActionStub({ action: "navigate", url: `${outside}/escaped` }),
    );
    const result = await runExploration(
      {
        kind: "exploration",
        url: `${site.origin}/`,
        goal: "不得访问未授权地址",
        authorized_origins: [site.origin],
        budget: { max_steps: 3, max_model_calls: 2, max_duration_ms: 15_000 },
      },
      {
        browser,
        platform: null,
        runRoot: dir,
        env: { ...process.env, TEST_LENS_MODEL_COMMAND: stub },
      },
    );
    assert.equal(result.stop_reason, "AUTHORIZATION_DENIED");
    assert.equal(result.stop_detail, "OUT_OF_SCOPE_ORIGIN");
    assert.equal(result.model_calls, 1);
    assert.deepEqual(outsideHits, []);
  });

  await t.test("敏感提交和写入控件被策略拒绝且不会发出写入请求", async (t) => {
    const site = await startTestSite({ host: "127.0.0.1", port: 0 });
    t.after(() => site.close());
    for (const label of ["提交", "提交写入"]) {
      const dir = await mkdtemp(path.join(tmpdir(), "test-lens-explore-"));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const stub = await makeStub(dir, await promptStubForLabel(label));
      const result = await runExploration(
        {
          kind: "exploration",
          url: `${site.origin}/`,
          goal: "只能查看",
          authorized_origins: [site.origin],
          budget: { max_steps: 4, max_model_calls: 2, max_duration_ms: 15_000 },
        },
        {
          browser,
          platform: null,
          runRoot: dir,
          env: { ...process.env, TEST_LENS_MODEL_COMMAND: stub },
        },
      );
      assert.equal(result.stop_reason, "AUTHORIZATION_DENIED", label);
      assert.equal(result.stop_detail, "SENSITIVE_ACTION_DENIED", label);
      assert.deepEqual(site.writes, []);
    }
  });

  await t.test("未知动作受模型调用上限约束，不执行浏览器动作", async (t) => {
    const site = await startTestSite({ host: "127.0.0.1", port: 0 });
    t.after(() => site.close());
    const dir = await mkdtemp(path.join(tmpdir(), "test-lens-explore-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const stub = await makeStub(
      dir,
      constantActionStub({ action: "execute_script", script: "document.cookie" }),
    );
    const before = site.requests.length;
    const result = await runExploration(
      {
        kind: "exploration",
        url: `${site.origin}/`,
        goal: "只接受受支持的动作",
        authorized_origins: [site.origin],
        budget: { max_steps: 3, max_model_calls: 2, max_duration_ms: 15_000 },
      },
      {
        browser,
        platform: null,
        runRoot: dir,
        env: { ...process.env, TEST_LENS_MODEL_COMMAND: stub },
      },
    );
    assert.equal(result.stop_reason, "BUDGET_EXHAUSTED");
    assert.equal(result.stop_detail, "MODEL_CALLS_EXCEEDED");
    assert.equal(result.model_calls, 2);
    assert.equal(result.steps.length, 1, "只应有初始打开步骤");
    assert.deepEqual(site.writes, []);
    assert.equal(site.requests.length, before + 1, "只允许初始打开请求");
  });
});

test("login_stops_capture", async (t) => {
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  t.after(() => site.close());
  const { browser } = await launchChromium();
  t.after(() => browser.close());
  const dir = await mkdtemp(path.join(tmpdir(), "test-lens-login-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const marker = path.join(dir, "model-called");
  const stub = await makeStub(dir, constantActionStub({ action: "finish", goal_reached: true, basis: "x" }), {
    marker,
  });
  const result = await runExploration(
    {
      kind: "exploration",
      url: `${site.origin}/evidence-login`,
      goal: "登录后查看页面",
      authorized_origins: [site.origin],
      budget: { max_steps: 3, max_model_calls: 2, max_duration_ms: 15_000 },
    },
    {
      browser,
      platform: null,
      runRoot: dir,
      env: { ...process.env, TEST_LENS_MODEL_COMMAND: stub },
    },
  );
  assert.equal(result.stop_reason, "LOGIN_REQUIRED");
  assert.equal(result.stop_detail, "SENSITIVE_PAGE");
  assert.equal(result.model_calls, 0);
  await assert.rejects(access(marker), "登录页不得调用模型");
  assert.deepEqual(result.attachments, [], "登录页不得生成截图证据");
  const files = await readdir(path.join(result.local_dir, "attachments"));
  assert.equal(files.filter((name) => name.endsWith(".png")).length, 0);
  const policy = result.evidence.find((entry) => entry.source === "policy");
  assert.ok(policy);
  assert.equal(policy.attachment_ref, null);
  assert.ok(policy.missing_reason);
  assert.ok(result.missing_evidence.some((note) => note.includes("登录")));
  assert.equal(
    result.missing_evidence.some((note) => /待后续|暂不支持自动处理|未开放/.test(note)),
    false,
    "停止原因不得再提示登录接管功能尚未提供",
  );
  assert.ok(
    result.missing_evidence.some((note) => /手动登录|接管|敏感页面/.test(note)),
    "停止原因应说明需要人工登录接管或页面属于敏感页面",
  );
});
