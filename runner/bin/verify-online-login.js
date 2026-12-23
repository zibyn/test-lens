#!/usr/bin/env node
// Isolated end-to-end verification for same-tab manual login handoff through
// the same web UI users open. Proves single controller, reconnect generation,
// wrong identity stays paused, cancel and timeout reclaim the browser slot.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";

import { serveFrontend } from "../../frontend/tests/serve.mjs";
import { launchChromium } from "../lib/browser.js";
import { redactSecrets } from "../lib/evidence.js";
import { startIsolatedPlatform } from "../lib/isolated-platform.js";
import { PlatformClient } from "../lib/platform.js";
import { startTestSite } from "../testsite/site.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, "../..");
const RUNNER_DIR = path.join(ROOT, "runner");
const BACKEND_DIR = path.join(ROOT, "backend");
const PYTHON = path.join(BACKEND_DIR, ".venv", "bin", "python");
const EXECUTOR_IMAGE = "test-lens-browser-executor:verify-online-login";
const SYSTEM_ID = "test-lens";
const BUILD_ID = "bld_login_v1";
const SUITE_ID = "login-check";
const USER_ID = "usr_verify";
const USERNAME = "verify";
const PASSWORD = "verify-password-1";
const OTHER_USERNAME = "other";
const OTHER_PASSWORD = "other-password-1";
const token = randomBytes(24).toString("hex");

function sanitize(value) {
  return redactSecrets(String(value ?? ""), [token], 4000);
}

function shortId(value) {
  return typeof value === "string" && value.length > 9 ? `${value.slice(0, 9)}…` : String(value);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = address && typeof address === "object" ? address.port : null;
      server.close(() => (port ? resolve(port) : reject(new Error("无法分配端口"))));
    });
  });
}

async function waitUntil(check, message, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`${message}${lastError ? `: ${sanitize(lastError.message)}` : ""}`);
}

async function runPython(script, env, timeoutMs = 30_000) {
  const result = await execFileAsync(PYTHON, ["-c", script], {
    cwd: BACKEND_DIR,
    env,
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
  });
  return result.stdout;
}

async function startExecutor() {
  await execFileAsync(
    "docker",
    [
      "build", "-q", "-f", path.join(RUNNER_DIR, "executor", "Dockerfile"),
      "--target", "executor", "-t", EXECUTOR_IMAGE, RUNNER_DIR,
    ],
    { cwd: ROOT, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const port = await freePort();
  const name = `tl-login-exec-${process.pid}-${randomBytes(3).toString("hex")}`;
  const url = `http://127.0.0.1:${port}`;
  await execFileAsync(
    "docker",
    [
      "run", "-d", "--rm", "--name", name, "--network", "host",
      "--user", "10001:10001", "--read-only",
      "--tmpfs", "/tmp:size=128m,mode=1777,nosuid,nodev",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
      "--security-opt", "seccomp=unconfined", "--pids-limit", "256",
      "--memory", "1g", "--cpus", "1", "--init",
      "-e", `BROWSER_EXECUTOR_TOKEN=${token}`,
      "-e", "BROWSER_EXECUTOR_BIND=127.0.0.1",
      "-e", `BROWSER_EXECUTOR_PORT=${port}`,
      EXECUTOR_IMAGE,
    ],
    { cwd: ROOT, timeout: 60_000 },
  );
  try {
    await waitUntil(async () => {
      const response = await fetch(`${url}/internal/browser/v1/ready`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (response.status === 200) {
        const body = await response.json();
        if (body.ready) return body;
      }
      if (response.status === 503) {
        const body = await response.json().catch(() => ({}));
        if (body.starting === false) {
          throw new Error(`浏览器执行器未就绪: ${body.reason || "未知原因"}`);
        }
      }
      return null;
    }, "等待隔离浏览器执行器就绪超时", 30_000);
  } catch (error) {
    const logs = await execFileAsync("docker", ["logs", name], {
      cwd: ROOT,
      timeout: 10_000,
    }).catch(() => ({ stdout: "", stderr: "" }));
    await execFileAsync("docker", ["rm", "-f", name], { cwd: ROOT }).catch(() => {});
    throw new Error(`${error.message}\n${sanitize(logs.stdout + logs.stderr).slice(-1000)}`);
  }
  return {
    url,
    async stop() {
      await execFileAsync("docker", ["rm", "-f", name], { cwd: ROOT, timeout: 30_000 }).catch(
        () => {},
      );
    },
  };
}

const SEED_SCRIPT = `import asyncio
from test_lens.catalog.models import BuildModel, EnvironmentModel, SystemModel
from test_lens.identity.service import create_user
from test_lens.shared.db import async_session_factory, engine

async def main():
    await create_user("verify", "verify-password-1", "usr_verify")
    await create_user("other", "other-password-1", "usr_other")
    async with async_session_factory() as session:
        async with session.begin():
            session.add(SystemModel(id="test-lens", name="见微测试部署", description="", created_ms=1))
            await session.flush()
            session.add(BuildModel(id="bld_login_v1", system_id="test-lens", build="login-v1", commit=None, created_ms=2))
            session.add(EnvironmentModel(
                id="browser-login",
                name="服务器浏览器（登录接管）",
                adapter="browser",
                config={"target_id": "login-site"},
                created_ms=10,
            ))
    await engine.dispose()

asyncio.run(main())
`;

function loginSuite(tag) {
  return {
    name: "登录后核对标记",
    goal: "同页登录后核对同一标签页标记与应用标记。",
    execution_binding: "steps",
    cases: [
      {
        id: "login",
        name: "登录流程",
        rows: [
          {
            id: "flow",
            values: { path: `/login?tag=${tag}`, tag, expected: "应用标记" },
          },
        ],
        steps: [
          {
            id: "open",
            uses: "browser.open@1",
            role: "reader",
            args: { path: { $: "row.path" } },
            timeout_ms: 30000,
          },
          {
            id: "tag",
            uses: "browser.read@1",
            role: "reader",
            args: { testid: "tab-tag" },
            timeout_ms: 15000,
          },
          {
            id: "marker",
            uses: "browser.read@1",
            role: "reader",
            args: { testid: "app-marker" },
            timeout_ms: 15000,
          },
        ],
        checks: [
          {
            id: "tag_text",
            actual: "facts.tag.text",
            op: "eq",
            expected: { $: "row.tag" },
            block: true,
          },
          {
            id: "marker_text",
            actual: "facts.marker.text",
            op: "eq",
            expected: { $: "row.expected" },
            block: true,
          },
        ],
      },
    ],
  };
}

async function startModelServer() {
  const manualCounts = new Map();
  const seenStates = [];
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/__stats") {
      const payload = JSON.stringify({ manualCounts: Object.fromEntries(manualCounts), seenStates });
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Content-Length": Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }
    let raw = "";
    req.on("data", (chunk) => {
      if (raw.length < 256 * 1024) raw += chunk.toString("utf8");
    });
    req.on("end", () => {
      let state = null;
      try {
        const body = raw ? JSON.parse(raw) : {};
        const messages = Array.isArray(body.messages) ? body.messages : [];
        const prompt = messages.length ? String(messages[messages.length - 1].content || "") : "";
        const start = prompt.indexOf("{");
        if (start >= 0) state = JSON.parse(prompt.slice(start));
      } catch {
        state = null;
      }
      if (state) seenStates.push(state);
      const goal = typeof state?.goal === "string" ? state.goal : "";
      const manual = goal.includes("人工接管普通页面");
      let delay = 0;
      if (manual) {
        const count = (manualCounts.get(goal) || 0) + 1;
        manualCounts.set(goal, count);
        if (count === 1) delay = 10_000;
      }
      const respond = () => {
        try {
          const content = JSON.stringify({
            action: "finish",
            goal_reached: true,
            basis: manual ? "人工交还在展开的新页面继续" : "登录后继续探索并核对完成",
          });
          const payload = JSON.stringify({
            model: "verify-login-model",
            choices: [{ message: { role: "assistant", content } }],
          });
          if (res.writableEnded || res.destroyed) return;
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(payload),
          });
          res.end(payload);
        } catch {
          // paused clients may close the delayed response before it is written
        }
      };
      if (delay > 0) setTimeout(respond, delay);
      else respond();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : null;
  if (!port) throw new Error("无法启动可控模型协议服务");
  return {
    url: `http://127.0.0.1:${port}/v1`,
    statsUrl: `http://127.0.0.1:${port}/__stats`,
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function waitExplorationRequest(api, requestId, predicate, message, timeoutMs = 30_000) {
  return waitUntil(async () => {
    const detail = await api
      .request("GET", `/api/v1/exploration-requests/${requestId}`)
      .then((res) => res.data);
    return predicate(detail) ? detail : null;
  }, message, timeoutMs);
}

async function startRun(api, key) {
  const created = await api.request("POST", "/api/v1/runs", {
    body: {
      system_id: SYSTEM_ID,
      build_id: BUILD_ID,
      environment_id: "browser-login",
      suite: { id: SUITE_ID, version: 1 },
      repeats: 1,
      selection: { kind: "selected", pairs: [{ case_id: "login", row_id: "flow" }] },
    },
    headers: { "Idempotency-Key": key },
    expect: [202],
  });
  return created.data.id;
}

async function activeSession(api, runId, expectLoginState) {
  const res = await api.request("GET", `/api/v1/runs/${runId}/browser-session`, {
    expect: [200, 404],
  });
  if (res.status !== 200) return null;
  const login = res.data.login;
  if (expectLoginState && login?.state !== expectLoginState) return null;
  return res.data;
}

async function waitLoginState(api, runId, state, timeoutMs = 20_000) {
  return waitUntil(
    () => activeSession(api, runId, state),
    `等待登录状态 ${state} 超时`,
    timeoutMs,
  );
}

async function waitRunTerminal(api, runId, timeoutMs = 40_000) {
  return waitUntil(async () => {
    const run = await api.getRun(runId);
    return run.state === "FINISHED" || run.state === "CANCELLED" ? run : null;
  }, "等待运行终态超时", timeoutMs);
}

async function waitSlotAvailable(executor, timeoutMs = 20_000) {
  return waitUntil(async () => {
    const response = await fetch(`${executor.url}/internal/browser/v1/ready`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(3000),
    });
    if (response.status !== 200) return null;
    const body = await response.json();
    return body.slot_available === true ? body : null;
  }, "等待浏览器名额释放超时", timeoutMs);
}

async function signInPage(page, root, username, password) {
  await page.goto(root, { waitUntil: "domcontentloaded" });
  await page.getByLabel("用户名").fill(username);
  await page.getByLabel("密码").fill(password);
  await page.getByRole("button", { name: "登录", exact: true }).click();
  await page.waitForURL((url) => url.pathname === "/");
}

async function waitControlSurface(page) {
  await page.getByText("正在控制登录", { exact: true }).first().waitFor({ timeout: 10_000 });
  const surface = page.getByRole("application", { name: "登录控制画面" });
  await surface.waitFor({ timeout: 10_000 });
  const image = surface.locator("img");
  await waitUntil(
    () => image.evaluate((element) => element.complete && element.naturalWidth > 0),
    "登录控制画面未加载",
    10_000,
  );
  return surface;
}

async function clickViewport(page, x, y) {
  const surface = await waitControlSurface(page);
  await surface.scrollIntoViewIfNeeded();
  const box = await surface.boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0, "登录画面尺寸无效");
  await page.mouse.click(
    box.x + (x / 1280) * box.width,
    box.y + (y / 720) * box.height,
  );
  await new Promise((resolve) => setTimeout(resolve, 140));
}

async function typeAt(page, x, y, text) {
  await clickViewport(page, x, y);
  await page.keyboard.type(text, { delay: 45 });
  await new Promise((resolve) => setTimeout(resolve, 160));
}

async function loginThroughUi(page, username, password) {
  await typeAt(page, 210, 115, username);
  await typeAt(page, 210, 165, password);
  await clickViewport(page, 160, 268);
  await new Promise((resolve) => setTimeout(resolve, 500));
}

async function main() {
  let executor = null;
  let platform = null;
  let frontend = null;
  let browser = null;
  let modelServer = null;
  const site = await startTestSite({ host: "127.0.0.1", port: 0 });
  try {
    modelServer = await startModelServer();
    executor = await startExecutor();
    const frontendPort = await freePort();
    const frontendUrl = `http://127.0.0.1:${frontendPort}`;
    const targets = [
      {
        id: "login-site",
        name: "隔离登录站",
        entry_url: `${site.origin}/login`,
        allowed_origins: [site.origin],
        dependency_origins: [],
        login_mode: "manual",
        system_id: SYSTEM_ID,
        build_id: BUILD_ID,
        login: {
          page_paths: ["/login"],
          page_selectors: ["[data-testid=login-form]"],
          allowed_origins: [site.origin],
          allowed_requests: [{ method: "POST", path: "/login" }],
          identity: {
            account_selector: "[data-testid=identity-account]",
            account: "alice",
            workspace_selector: "[data-testid=identity-workspace]",
            workspace: "测试空间",
          },
        },
      },
      {
        id: "open-site",
        name: "普通页面站",
        entry_url: `${site.origin}/`,
        allowed_origins: [site.origin],
        dependency_origins: [],
        login_mode: "none",
      },
    ];
    platform = await startIsolatedPlatform({
      label: "verify_online_login",
      worker: true,
      isolatedTestMode: false,
      env: {
        ...process.env,
        TEST_LENS_ISOLATED_REDIS_URL: "redis://localhost:6379/14",
        BROWSER_EXECUTOR_URL: executor.url,
        BROWSER_EXECUTOR_TOKEN: token,
        BROWSER_TARGETS: JSON.stringify(targets),
        HOSTED_BROWSER_ENABLED: "true",
        EXPLORATION_MODEL_BASE_URL: modelServer.url,
        EXPLORATION_MODEL_NAME: "verify-login-model",
        EXPLORATION_MODEL_API_KEY: "verify-login-model-key",
        TEST_LENS_WORKER_LOOP: "",
        SESSION_COOKIE_SECURE: "false",
        CORS_ORIGINS: frontendUrl,
        TEST_LENS_MODEL_COMMAND: "",
        LEASE_MS: "3000",
        HEARTBEAT_MS: "1000",
        BROWSER_LOGIN_WAIT_TIMEOUT_MS: "18000",
        BROWSER_LOGIN_CONTROL_TIMEOUT_MS: "15000",
        BROWSER_LOGIN_RECONNECT_GRACE_MS: "12000",
      },
      prepare: async ({ databaseUrl, redisUrl }) => {
        await runPython(
          SEED_SCRIPT,
          { ...process.env, DATABASE_URL: databaseUrl, REDIS_URL: redisUrl },
          60_000,
        );
      },
    });
    frontend = await serveFrontend(platform.baseUrl, { port: frontendPort });
    const root = `${frontendUrl}/`;
    const api = new PlatformClient(platform.baseUrl);
    await api.signIn({ username: USERNAME, password: PASSWORD });
    const otherApi = new PlatformClient(platform.baseUrl);
    await otherApi.signIn({ username: OTHER_USERNAME, password: OTHER_PASSWORD });
    const tag = `tab-${randomBytes(4).toString("hex")}`;
    const suite = await api.request("POST", `/api/v1/suites/${SUITE_ID}/versions`, {
      body: { expected_version: 0, spec: loginSuite(tag) },
      expect: [201],
    });
    assert.equal(suite.data.version, 1);

    const { browser: launched } = await launchChromium();
    browser = launched;
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    let page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(20_000);
    await signInPage(page, root, USERNAME, PASSWORD);

    // 1) 正确身份：等待登录 → 接管 → 断线重连换代 → 交还核验 → 同一页面继续。
    const primaryRun = await startRun(api, "verify-online-login-main");
    await page.goto(`${root}runs/${primaryRun}`, { waitUntil: "domcontentloaded" });
    const takeover = page.getByRole("button", { name: "接管登录", exact: true });
    await takeover.waitFor({ timeout: 25_000 });
    const refWaiting = await waitLoginState(api, primaryRun, "waiting");
    const sessionId = refWaiting.session_id;
    await takeover.click();
    await waitControlSurface(page);
    const controlling = await waitLoginState(api, primaryRun, "controlling");
    assert.equal(controlling.login.generation, 1);

    // 第二连接（同一发起人的另一条连接）不能同时获取输入控制。
    const secondConnection = await page.evaluate((sid) => {
      return new Promise((resolve) => {
        const socket = new WebSocket(
          `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/browser-sessions/${encodeURIComponent(sid)}/stream`,
        );
        const timer = setTimeout(() => {
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve({ code: "TIMEOUT" });
        }, 5000);
        socket.onopen = () => socket.send(JSON.stringify({ type: "control_request" }));
        socket.onmessage = (event) => {
          let message = null;
          try {
            message = JSON.parse(event.data);
          } catch {
            return;
          }
          if (message?.type === "error") {
            clearTimeout(timer);
            resolve({ code: message.code });
            socket.close();
          } else if (message?.type === "control_granted") {
            clearTimeout(timer);
            resolve({ code: "GRANTED" });
            socket.close();
          }
        };
        socket.onerror = () => {
          clearTimeout(timer);
          resolve({ code: "ERROR" });
        };
      });
    }, sessionId);
    assert.equal(secondConnection.code, "CONTROLLER_BUSY", JSON.stringify(secondConnection));

    // 重载控制页面模拟断线：输入冻结，本人限时重连并换代。
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitLoginState(api, primaryRun, "frozen", 10_000);
    const reconnect = page.getByRole("button", { name: "重连登录", exact: true });
    await reconnect.waitFor({ timeout: 15_000 });
    await reconnect.click();
    await waitControlSurface(page);
    const reconnected = await waitLoginState(api, primaryRun, "controlling");
    assert.equal(reconnected.login.generation, 2);

    await loginThroughUi(page, "alice", "alice-password-1");
    await page.getByRole("button", { name: "交还并继续", exact: true }).click();
    const primaryFinished = await waitRunTerminal(api, primaryRun, 40_000);
    assert.equal(primaryFinished.state, "FINISHED", `运行未封存: ${primaryFinished.state}`);
    const primaryTrials = await api.listTrials(primaryRun);
    assert.equal(primaryTrials.items[0].verdict, "PASS", JSON.stringify(primaryTrials.items));
    const primaryDetail = await api.getTrial(primaryTrials.items[0].id);
    assert.ok(primaryDetail.result.checks.every((check) => check.status === "PASS"));
    assert.ok(
      primaryDetail.evidence.some((entry) => entry.object === "open" && entry.attachment_ref === null),
      "登录页步骤不应保存截图证据",
    );
    assert.deepEqual(site.writes, ["POST /login"]);
    console.log(
      `[通过] 隔离登录站完成同页登录与交还恢复，同一标签页标记一致（运行 ${shortId(primaryRun)}）`,
    );

    // 2) 错误身份：交还核验不通过仍保持暂停，其他用户无法访问；随后取消回收名额。
    const wrongRun = await startRun(api, "verify-online-login-wrong");
    await page.goto(`${root}runs/${wrongRun}`, { waitUntil: "domcontentloaded" });
    const wrongTakeover = page.getByRole("button", { name: "接管登录", exact: true });
    await wrongTakeover.waitFor({ timeout: 25_000 });
    await wrongTakeover.click();
    await waitControlSurface(page);
    await loginThroughUi(page, "bob", "bob-password-1");
    await page.getByRole("button", { name: "交还并继续", exact: true }).click();
    await page.getByText(/身份核验未通过|保持暂停/).first().waitFor({ timeout: 10_000 });
    const wrongRef = await waitLoginState(api, wrongRun, "waiting", 10_000);
    assert.ok(
      ["IDENTITY_MISMATCH", "WORKSPACE_MISMATCH"].includes(wrongRef.login.reason),
      JSON.stringify(wrongRef.login),
    );
    const stillRunning = await api.getRun(wrongRun);
    assert.equal(stillRunning.state, "RUNNING", "错误身份不得恢复运行");
    const sharedSession = await otherApi.request(
      "GET",
      `/api/v1/runs/${wrongRun}/browser-session`,
      { expect: [200] },
    );
    assert.equal(sharedSession.data.session_id, wrongRef.session_id);
    const sharedRun = await otherApi.request("GET", `/api/v1/runs/${wrongRun}`, {
      expect: [200],
    });
    assert.equal(sharedRun.data.state, "RUNNING", "其他登录账号可共享查看运行");
    await otherApi.request("DELETE", "/api/v1/session", { expect: [204] });
    const revoked = await otherApi.request("GET", `/api/v1/runs/${wrongRun}`, {
      expect: [401],
    });
    assert.equal(revoked.status, 401, "退出登录后的会话应失效");
    const cancelled = await api.request("POST", `/api/v1/runs/${wrongRun}/cancel`, {
      expect: [200],
    });
    assert.equal(cancelled.status, 200);
    const cancelledRun = await waitRunTerminal(api, wrongRun, 20_000);
    assert.equal(cancelledRun.state, "CANCELLED");
    await waitSlotAvailable(executor, 15_000);
    console.log(
      `[通过] 错误身份保持暂停，共享账号可读且退出后会话失效，取消后回收会话与浏览器名额（运行 ${shortId(wrongRun)}）`,
    );

    // 3) 等待登录超时：回收会话与名额，未核验业务为未知。
    const timeoutRun = await startRun(api, "verify-online-login-timeout");
    await page.goto(`${root}runs/${timeoutRun}`, { waitUntil: "domcontentloaded" });
    await page.getByRole("button", { name: "接管登录", exact: true }).waitFor({ timeout: 25_000 });
    const timeoutFinished = await waitRunTerminal(api, timeoutRun, 30_000);
    assert.equal(timeoutFinished.state, "FINISHED");
    const timeoutTrials = await api.listTrials(timeoutRun);
    assert.equal(timeoutTrials.items[0].verdict, "UNKNOWN", JSON.stringify(timeoutTrials.items));
    const timeoutDetail = await api.getTrial(timeoutTrials.items[0].id);
    assert.ok(
      timeoutDetail.result.checks.some((check) => check.reason === "LOGIN_TIMEOUT"),
      JSON.stringify(timeoutDetail.result.checks),
    );
    await waitSlotAvailable(executor, 15_000);
    console.log(
      `[通过] 登录等待超时回收会话与名额，业务结果未知（运行 ${shortId(timeoutRun)}）`,
    );

    // 4) 探索工作台：首页/列表显示等待登录与接管入口，刷新后仍可接管并继续同一任务。
    const exploreTag = `tab-${randomBytes(4).toString("hex")}`;
    const exploreGoal = `探索登录后继续 ${exploreTag}`;
    const exploreSaved = await api.request("POST", "/api/v1/exploration-requests", {
      body: {
        url: `${site.origin}/login?tag=${exploreTag}`,
        goal: exploreGoal,
        authorized_origins: [site.origin],
        target_id: "login-site",
        budget: {
          max_steps: 5,
          max_model_calls: 4,
          max_duration_ms: 40_000,
          max_auto_duration_ms: 20_000,
        },
      },
      headers: { "Idempotency-Key": "verify-online-login-explore-main" },
      expect: [201],
    });
    const exploreId = exploreSaved.data.id;
    await api.request("POST", `/api/v1/exploration-requests/${exploreId}/start`, {
      expect: [202],
    });
    await page.goto(root, { waitUntil: "domcontentloaded" });
    const homeExploreRow = page.getByRole("row").filter({ hasText: exploreGoal }).first();
    await homeExploreRow.getByText("等待登录", { exact: true }).waitFor({ timeout: 25_000 });
    await homeExploreRow.getByText(/等待剩余 \d+ 秒/).waitFor({ timeout: 10_000 });
    await homeExploreRow
      .getByRole("link", { name: "接管登录", exact: true })
      .waitFor({ timeout: 10_000 });
    await page.goto(`${root}explorations`, { waitUntil: "domcontentloaded" });
    const listExploreRow = page.getByRole("row").filter({ hasText: exploreGoal }).first();
    await listExploreRow.getByText("等待登录", { exact: true }).waitFor({ timeout: 15_000 });
    await listExploreRow.getByRole("link", { name: "接管登录", exact: true }).click();
    await page.waitForURL((url) => url.pathname === `/explorations/tasks/${exploreId}`);
    await page.getByText("等待登录", { exact: true }).first().waitFor({ timeout: 15_000 });
    await page.getByRole("button", { name: "接管登录", exact: true }).waitFor({ timeout: 15_000 });

    // 刷新工作台后仍从同一标签页接管登录。
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByText("等待登录", { exact: true }).first().waitFor({ timeout: 15_000 });
    const exploreTakeover = page.getByRole("button", { name: "接管登录", exact: true });
    await exploreTakeover.waitFor({ timeout: 15_000 });
    await exploreTakeover.click();
    await waitControlSurface(page);
    // 控制连接刷新后断线，本人限时重连并换代后继续接管同一探索。
    await page.reload({ waitUntil: "domcontentloaded" });
    const exploreReconnect = page.getByRole("button", { name: "重连登录", exact: true });
    await exploreReconnect.waitFor({ timeout: 15_000 });
    await exploreReconnect.click();
    await waitControlSurface(page);
    await loginThroughUi(page, "alice", "alice-password-1");
    await page.getByRole("button", { name: "交还并继续", exact: true }).click();
    const exploreFinished = await waitExplorationRequest(
      api,
      exploreId,
      (detail) => detail.status === "RESULT",
      "等待探索在登录交还后完成超时",
      40_000,
    );
    assert.equal(
      exploreFinished.execution.stop_reason,
      "GOAL_REACHED",
      JSON.stringify(exploreFinished.execution),
    );
    assert.equal(exploreFinished.stage, "FINISHED");
    assert.equal(exploreFinished.attention ?? null, null);
    const exploreRecord = await api
      .request("GET", `/api/v1/explorations/${exploreFinished.result.id}`, { expect: [200] })
      .then((res) => res.data);
    const explorePayload = JSON.stringify(exploreRecord);
    for (const marker of ["alice-password-1", "LOGIN-REDIRECT-SECRET", "sid-"]) {
      assert.equal(explorePayload.includes(marker), false, `登录数据不得进入探索证据: ${marker}`);
    }
    console.log(
      `[通过] 探索工作台从首页/列表显示等待登录，刷新后可接管并继续同一任务（请求 ${shortId(exploreId)}）`,
    );

    // 5) 探索工作台等待登录超时：刷新后仍可见等待状态，到期回收名额并提示重做。
    const timeoutGoal = `探索登录超时 ${exploreTag}`;
    const timeoutSaved = await api.request("POST", "/api/v1/exploration-requests", {
      body: {
        url: `${site.origin}/login?tag=${exploreTag}`,
        goal: timeoutGoal,
        authorized_origins: [site.origin],
        target_id: "login-site",
        budget: {
          max_steps: 5,
          max_model_calls: 4,
          max_duration_ms: 20_000,
          max_auto_duration_ms: 15_000,
        },
      },
      headers: { "Idempotency-Key": "verify-online-login-explore-timeout" },
      expect: [201],
    });
    const timeoutExploreId = timeoutSaved.data.id;
    await api.request("POST", `/api/v1/exploration-requests/${timeoutExploreId}/start`, {
      expect: [202],
    });
    await page.goto(`${root}explorations/tasks/${timeoutExploreId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByText("等待登录", { exact: true }).first().waitFor({ timeout: 25_000 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByText("等待登录", { exact: true }).first().waitFor({ timeout: 15_000 });
    const exploreTimeout = await waitExplorationRequest(
      api,
      timeoutExploreId,
      (detail) => detail.status === "RESULT",
      "等待探索登录超时结果超时",
      25_000,
    );
    assert.equal(exploreTimeout.execution.stop_reason, "LOGIN_REQUIRED");
    assert.equal(exploreTimeout.execution.stop_detail, "LOGIN_TIMEOUT");
    assert.equal(exploreTimeout.attention ?? null, null);
    await page.getByText(/登录等待超时/).first().waitFor({ timeout: 10_000 });
    await page.getByRole("link", { name: "重做", exact: true }).waitFor({ timeout: 5_000 });
    await waitSlotAvailable(executor, 15_000);
    console.log(
      `[通过] 探索工作台登录等待超时回收名额、清除等待摘要并提示重做（请求 ${shortId(timeoutExploreId)}）`,
    );

    // 6) 探索工作台主动暂停与普通页面接管：两个连接只有一个可输入，期间自动写入为零，交还后从新页面继续。
    const manualGoal = `人工接管普通页面 ${exploreTag}`;
    const writesBeforeManual = [...site.writes];
    const manualSaved = await api.request("POST", "/api/v1/exploration-requests", {
      body: {
        url: `${site.origin}/`,
        goal: manualGoal,
        authorized_origins: [site.origin],
        target_id: "open-site",
        budget: {
          max_steps: 8,
          max_model_calls: 6,
          max_duration_ms: 40_000,
          max_auto_duration_ms: 25_000,
        },
      },
      headers: { "Idempotency-Key": "verify-online-login-manual-takeover" },
      expect: [201],
    });
    const manualId = manualSaved.data.id;
    await api.request("POST", `/api/v1/exploration-requests/${manualId}/start`, {
      expect: [202],
    });
    await page.goto(`${root}explorations/tasks/${manualId}`, { waitUntil: "domcontentloaded" });
    const pauseButton = page.getByRole("button", { name: "暂停探索", exact: true });
    await pauseButton.waitFor({ timeout: 15_000 });
    await waitUntil(async () => {
      const stats = await fetch(modelServer.statsUrl).then((res) => res.json());
      return (stats.seenStates || []).some((state) => state?.goal === manualGoal);
    }, "探索首个模型观察未开始", 15_000);
    const pauseResponse = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().endsWith(`/api/v1/exploration-requests/${manualId}/pause`),
    );
    await pauseButton.click();
    assert.equal((await pauseResponse).status(), 200, "工作台暂停请求应成功");
    let pauseVisible = true;
    try {
      await page.getByText("探索已暂停", { exact: true }).first().waitFor({ timeout: 20_000 });
    } catch {
      pauseVisible = false;
    }
    if (!pauseVisible) {
      const debugDetail = await api
        .request("GET", `/api/v1/exploration-requests/${manualId}`, { expect: [200] })
        .then((res) => res.data);
      console.error(`[诊断] 暂停后任务状态: ${JSON.stringify(debugDetail)}`);
      console.error(`[诊断] 暂停后页面文本: ${(await page.locator("body").innerText()).slice(0, 1200)}`);
    }
    assert.equal(pauseVisible, true, "工作台应显示探索已暂停");
    const manualPaused = await waitExplorationRequest(
      api,
      manualId,
      (detail) => detail.attention?.kind === "manual",
      "等待人工暂停状态超时",
      20_000,
    );
    assert.equal(manualPaused.stage, "PAUSING");
    assert.equal(manualPaused.execution.state, "PAUSING");
    assert.deepEqual(site.writes, writesBeforeManual, "暂停期间不得继续自动写入");

    const manualRef = await api
      .request("GET", `/api/v1/exploration-requests/${manualId}/browser-session`, {
        expect: [200],
      })
      .then((res) => res.data);
    assert.equal(manualRef.login_supported, false);
    assert.equal(manualRef.manual.state, "waiting");
    const manualSessionId = manualRef.session_id;
    const takeoverPage = page.getByRole("button", { name: "接管页面", exact: true });
    await takeoverPage.waitFor({ timeout: 15_000 });
    await takeoverPage.click();
    await page.getByText("正在控制页面", { exact: true }).first().waitFor({ timeout: 10_000 });
    const manualSurface = page.getByRole("application", { name: "页面控制画面" });
    await manualSurface.waitFor({ timeout: 10_000 });
    const manualImage = manualSurface.locator("img");
    await waitUntil(
      () => manualImage.evaluate((element) => element.complete && element.naturalWidth > 0),
      "页面控制画面未加载",
      10_000,
    );

    // 第二连接与当前页面控制者并存时只能只读或得到忙碌冲突。
    const manualSecondConnection = await page.evaluate((sid) => {
      return new Promise((resolve) => {
        const socket = new WebSocket(
          `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/v1/browser-sessions/${encodeURIComponent(sid)}/stream`,
        );
        const timer = setTimeout(() => {
          try {
            socket.close();
          } catch {
            // ignore
          }
          resolve("TIMEOUT");
        }, 5000);
        socket.onopen = () => socket.send(JSON.stringify({ type: "control_request" }));
        socket.onmessage = (event) => {
          let message = null;
          try {
            message = JSON.parse(event.data);
          } catch {
            return;
          }
          if (message?.type === "error") {
            clearTimeout(timer);
            resolve(message.code);
            socket.close();
          } else if (message?.type === "control_granted") {
            clearTimeout(timer);
            resolve("GRANTED");
            socket.close();
          }
        };
        socket.onerror = () => {
          clearTimeout(timer);
          resolve("ERROR");
        };
      });
    }, manualSessionId);
    assert.equal(manualSecondConnection, "CONTROLLER_BUSY", JSON.stringify(manualSecondConnection));

    await manualSurface.focus();
    await manualSurface.press("Tab");
    await manualSurface.press("Enter");
    await new Promise((resolve) => setTimeout(resolve, 350));
    assert.deepEqual(site.writes, writesBeforeManual, "人工控制期间自动写入必须为零");
    await page.getByRole("button", { name: "交还并继续", exact: true }).click();
    const manualFinished = await waitExplorationRequest(
      api,
      manualId,
      (detail) => detail.status === "RESULT",
      "等待人工交还后探索完成超时",
      40_000,
    );
    assert.equal(
      manualFinished.execution.stop_reason,
      "GOAL_REACHED",
      JSON.stringify(manualFinished.execution),
    );
    assert.equal(manualFinished.stage, "FINISHED");
    assert.equal(manualFinished.attention ?? null, null);
    assert.deepEqual(site.writes, writesBeforeManual, "交还后不得自动写入或重复提交");
    const manualRecord = await api
      .request("GET", `/api/v1/explorations/${manualFinished.result.id}`, { expect: [200] })
      .then((res) => res.data);
    const manualSteps = manualRecord.steps.filter((step) => step.source === "manual");
    assert.equal(manualSteps.length, 1, JSON.stringify(manualRecord.steps));
    assert.equal(manualSteps[0].facts.action, "manual_intervention");
    assert.equal(manualSteps[0].facts.result, "handed_back");
    assert.ok(manualSteps[0].facts.duration_ms > 0);
    const manualFacts = JSON.stringify(manualSteps[0].facts);
    assert.equal(manualFacts.includes("Tab"), false);
    assert.equal(manualFacts.includes("Enter"), false);
    const modelStats = await fetch(modelServer.statsUrl).then((res) => res.json());
    const manualStates = (modelStats.seenStates || []).filter(
      (state) => state && state.goal === manualGoal,
    );
    assert.ok(manualStates.length >= 1, "交还后应恢复模型调用");
    assert.match(
      String(manualStates[manualStates.length - 1].page?.text || ""),
      /已展开标记/,
      "交还后模型应先观察实际新页面再决策",
    );
    console.log(
      `[通过] 探索暂停后普通页面接管：双连接互斥、人工控制时自动写入为零、交还后从新页面继续且不重复提交（请求 ${shortId(manualId)}）`,
    );

    if (process.env.TEST_LENS_REAL_LOGIN_APPROVED === "1") {
      console.log(
        "[未验证] 真实站点同页人工登录需获授权用户人工交互，请在部署验收中独立完成并记录脱敏任务编号。",
      );
    } else {
      console.log(
        "[未验证] 未提供获授权真实站点与人工登录操作，真实站点同页登录路径及未获授权路径未验证。",
      );
    }
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (frontend) await frontend.close().catch(() => {});
    if (platform) await platform.stop().catch(() => {});
    await site.close().catch(() => {});
    if (executor) await executor.stop().catch(() => {});
    if (modelServer) await modelServer.close().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[失败] ${sanitize(error?.message || String(error))}`);
  process.exit(1);
});
