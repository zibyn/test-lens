#!/usr/bin/env node
// Isolated end-to-end verification for read-only live viewing through the same
// web proxy users open: watches a changing page marker, closes and reopens the
// viewer, confirms the task continues, and proves ended sessions cannot reconnect.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { serveFrontend } from "../../frontend/tests/serve.mjs";
import onlineSuite from "../../selftest/online-suite.json" with { type: "json" };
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
const EXECUTOR_IMAGE = "test-lens-browser-executor:verify-online-view";
const SYSTEM_ID = "test-lens";
const BUILD_ID = "bld_online_v1";
const SUITE_ID = "health-check";
const USER_ID = "usr_verify";
const USERNAME = "verify";
const PASSWORD = "verify-password-1";
const token = randomBytes(24).toString("hex");

function sanitize(value) {
  return redactSecrets(String(value ?? ""), [token], 4000);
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
      "build",
      "-q",
      "-f",
      path.join(RUNNER_DIR, "executor", "Dockerfile"),
      "--target",
      "executor",
      "-t",
      EXECUTOR_IMAGE,
      RUNNER_DIR,
    ],
    { cwd: ROOT, timeout: 600_000, maxBuffer: 16 * 1024 * 1024 },
  );
  const port = await freePort();
  const name = `tl-view-exec-${process.pid}-${randomBytes(3).toString("hex")}`;
  const url = `http://127.0.0.1:${port}`;
  await execFileAsync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "--network",
      "host",
      "--user",
      "10001:10001",
      "--read-only",
      "--tmpfs",
      "/tmp:size=128m,mode=1777,nosuid,nodev",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges:true",
      "--security-opt",
      "seccomp=unconfined",
      "--pids-limit",
      "256",
      "--memory",
      "1g",
      "--cpus",
      "1",
      "--init",
      "-e",
      `BROWSER_EXECUTOR_TOKEN=${token}`,
      "-e",
      "BROWSER_EXECUTOR_BIND=127.0.0.1",
      "-e",
      `BROWSER_EXECUTOR_PORT=${port}`,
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
    async with async_session_factory() as session:
        async with session.begin():
            session.add(SystemModel(id="test-lens", name="见微测试部署", description="", created_ms=1))
            await session.flush()
            session.add(BuildModel(id="bld_online_v1", system_id="test-lens", build="online-v1", commit=None, created_ms=2))
            session.add(EnvironmentModel(
                id="browser",
                name="服务器浏览器（实时观看）",
                adapter="browser",
                config={"target_id": "health"},
                created_ms=10,
            ))
    await engine.dispose()

asyncio.run(main())
`;

async function readFrameSeq(page) {
  const text = await page.locator('[data-live-state="live"]').first().innerText();
  const match = text.match(/帧 #(\d+)/);
  return match ? Number(match[1]) : null;
}

async function startNginxProxy(apiUrl) {
  const dir = await mkdtemp(path.join(tmpdir(), "test-lens-nginx-"));
  const port = await freePort();
  const template = await readFile(path.join(ROOT, "frontend", "nginx.conf"), "utf8");
  const config = template
    .replace(/listen\s+80;/, `listen ${port};`)
    .replace("proxy_pass http://backend:8000;", `proxy_pass ${apiUrl};`);
  await writeFile(path.join(dir, "default.conf"), config, "utf8");
  await mkdir(path.join(dir, "html"), { recursive: true });
  const name = `tl-view-nginx-${process.pid}-${randomBytes(3).toString("hex")}`;
  await execFileAsync(
    "docker",
    [
      "run",
      "-d",
      "--rm",
      "--name",
      name,
      "--network",
      "host",
      "-v",
      `${path.join(dir, "default.conf")}:/etc/nginx/conf.d/default.conf:ro`,
      "-v",
      `${path.join(dir, "html")}:/usr/share/nginx/html:ro`,
      "nginx:alpine",
    ],
    { cwd: ROOT, timeout: 60_000 },
  );
  try {
    await waitUntil(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        signal: AbortSignal.timeout(2000),
      });
      return response.status === 200;
    }, "等待部署 nginx 代理就绪超时", 15_000);
  } catch (error) {
    await execFileAsync("docker", ["rm", "-f", name], { cwd: ROOT }).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    async stop() {
      await execFileAsync("docker", ["rm", "-f", name], { cwd: ROOT, timeout: 30_000 }).catch(
        () => {},
      );
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

function checkNginxUpgrade({ port, origin, sessionId, cookie }) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const request = http.request({
      host: "127.0.0.1",
      port,
      path: `/api/v1/browser-sessions/${encodeURIComponent(sessionId)}/stream`,
      method: "GET",
      headers: {
        Host: `127.0.0.1:${port}`,
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        Origin: origin,
        Cookie: cookie,
      },
    });
    request.on("upgrade", (response, socket) => {
      socket.destroy();
      resolve(response.statusCode);
    });
    request.on("response", (response) => {
      response.resume();
      reject(new Error(`部署 nginx 未升级 WebSocket 连接: HTTP ${response.statusCode}`));
    });
    request.on("error", reject);
    request.end();
  });
}

async function main() {
  let executor = null;
  let platform = null;
  let frontend = null;
  let nginx = null;
  let browser = null;
  const site = await startTestSite({ healthMode: "watch" });
  try {
    executor = await startExecutor();
    const frontendPort = await freePort();
    const frontendUrl = `http://127.0.0.1:${frontendPort}`;
    const targets = [
      {
        id: "health",
        name: "见微健康检查",
        entry_url: `${site.origin}/selftest`,
        allowed_origins: [site.origin],
        dependency_origins: [],
        login_mode: "none",
        system_id: SYSTEM_ID,
        build_id: BUILD_ID,
        capture: { region: "body" },
      },
    ];
    platform = await startIsolatedPlatform({
      label: "verify_online_view",
      worker: true,
      isolatedTestMode: false,
      env: {
        ...process.env,
        TEST_LENS_ISOLATED_REDIS_URL: "redis://localhost:6379/11",
        BROWSER_EXECUTOR_URL: executor.url,
        BROWSER_EXECUTOR_TOKEN: token,
        BROWSER_TARGETS: JSON.stringify(targets),
        HOSTED_BROWSER_ENABLED: "true",
        EXPLORATION_MODEL_BASE_URL: "",
        EXPLORATION_MODEL_NAME: "",
        EXPLORATION_MODEL_API_KEY: "",
        TEST_LENS_WORKER_LOOP: "",
        SESSION_COOKIE_SECURE: "false",
        CORS_ORIGINS: frontendUrl,
        TEST_LENS_MODEL_COMMAND: "",
        LEASE_MS: "3000",
        HEARTBEAT_MS: "1000",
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
    nginx = await startNginxProxy(platform.baseUrl);
    const root = `${frontendUrl}/`;
    const api = new PlatformClient(platform.baseUrl);
    await api.signIn({ username: USERNAME, password: PASSWORD });
    const suite = await api.request("POST", `/api/v1/suites/${SUITE_ID}/versions`, {
      body: { expected_version: 0, spec: onlineSuite },
      expect: [201],
    });
    assert.equal(suite.data.version, 1);

    const { browser: launched } = await launchChromium();
    browser = launched;
    const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    let page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(20_000);
    await page.goto(root, { waitUntil: "domcontentloaded" });
    await page.getByLabel("用户名").fill(USERNAME);
    await page.getByLabel("密码").fill(PASSWORD);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.waitForURL((url) => url.pathname === "/");

    const created = await api.request("POST", "/api/v1/runs", {
      body: {
        system_id: SYSTEM_ID,
        build_id: BUILD_ID,
        environment_id: "browser",
        suite: { id: SUITE_ID, version: 1 },
        repeats: 1,
        selection: {
          kind: "selected",
          pairs: [{ case_id: "health", row_id: "database" }],
        },
      },
      headers: { "Idempotency-Key": "verify-online-view-run-1" },
      expect: [202],
    });
    const runId = created.data.id;

    await page.goto(`${root}runs/${runId}`, { waitUntil: "domcontentloaded" });
    await page.getByText("运行进度", { exact: true }).waitFor();
    const liveCard = page.locator("[data-session-id]").first();
    await liveCard.waitFor({ timeout: 30_000 });
    const sessionId = await liveCard.getAttribute("data-session-id");
    assert.ok(sessionId, "运行详情未提供临时会话引用");
    await waitUntil(
      async () => (await page.locator('[data-live-state="live"]').count()) > 0,
      "实时画面未进入直播状态",
      20_000,
    );
    const activeRef = (
      await api.request("GET", `/api/v1/runs/${runId}/browser-session`, { expect: [200] })
    ).data;
    assert.equal(activeRef.session_id, sessionId);
    const image = page.getByAltText("远程浏览器实时画面").first();
    await image.waitFor();
    await waitUntil(
      () => image.evaluate((element) => element.complete && element.naturalWidth > 0),
      "实时画面未加载出图像",
      15_000,
    );
    await waitUntil(async () => ((await readFrameSeq(page)) ?? 0) >= 1, "缺少帧序号", 10_000);
    const firstSeq = await readFrameSeq(page);
    const firstShot = await image.screenshot();
    await waitUntil(
      async () => {
        const seq = await readFrameSeq(page);
        return seq !== null && seq >= firstSeq + 2;
      },
      "实时画面未持续更新",
      10_000,
    );
    const secondShot = await image.screenshot();
    const firstHash = createHash("sha256").update(firstShot).digest("hex");
    const secondHash = createHash("sha256").update(secondShot).digest("hex");
    assert.notEqual(firstHash, secondHash, "连续画面未反映页面标记的变化");
    await waitUntil(
      () => site.requests.filter((item) => item === "GET /expanded").length >= 1,
      "目标页面未观察到自动化展开动作",
      10_000,
    );
    const expandedCount = site.requests.filter((item) => item === "GET /expanded").length;
    console.log("[通过] 通过前端同源代理建立实时观看，连续看到变化的页面标记与递增帧序号");

    const sessionCookie = (await context.cookies(frontendUrl)).find(
      (cookie) => cookie.name === "test_lens_session",
    );
    assert.ok(sessionCookie, "缺少登录会话 Cookie");
    const upgradeStatus = await checkNginxUpgrade({
      port: nginx.port,
      origin: nginx.origin,
      sessionId,
      cookie: `${sessionCookie.name}=${sessionCookie.value}`,
    });
    assert.equal(upgradeStatus, 101, "部署 nginx 应完成 WebSocket 升级");
    console.log("[通过] 部署 nginx 配置与 Vite 开发代理均支持同源 WebSocket 升级");

    await page.close();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const running = await api.getRun(runId);
    assert.equal(running.state, "RUNNING", "关闭观看页面后运行仍应继续执行");
    const stillActive = (
      await api.request("GET", `/api/v1/runs/${runId}/browser-session`, { expect: [200] })
    ).data;
    assert.equal(stillActive.session_id, sessionId, "关闭观看页面不应更换任务会话");

    page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(20_000);
    await page.goto(`${root}runs/${runId}`, { waitUntil: "domcontentloaded" });
    await page.locator("[data-session-id]").first().waitFor({ timeout: 20_000 });
    const reopenedSession = await page
      .locator("[data-session-id]")
      .first()
      .getAttribute("data-session-id");
    assert.equal(reopenedSession, sessionId, "重新打开应只恢复当前授权的同一任务");
    await waitUntil(
      async () => (await page.locator('[data-live-state="live"]').count()) > 0,
      "重新打开后未恢复实时画面",
      15_000,
    );
    await waitUntil(async () => ((await readFrameSeq(page)) ?? 0) >= 1, "重开后缺少帧序号", 10_000);
    assert.equal(
      site.requests.filter((item) => item === "GET /expanded").length,
      expandedCount,
      "重新观看不应重新执行目标动作",
    );
    console.log("[通过] 关闭再打开观看页面恢复同一任务会话，后台任务继续执行");

    const finished = await waitUntil(async () => {
      const run = await api.getRun(runId);
      return run.state === "FINISHED" || run.state === "CANCELLED" ? run : null;
    }, "运行未按时进入终态", 45_000);
    assert.equal(finished.state, "FINISHED");
    await page.getByText("会话结束", { exact: true }).first().waitFor({ timeout: 20_000 });
    await page.getByText("单次结论", { exact: true }).first().waitFor();
    await page.getByRole("row").filter({ hasText: "database" }).first().click();
    await page.getByText("步骤截图与媒体证据", { exact: true }).waitFor();
    const historyImage = page.locator('img[alt^="步骤"]').first();
    await historyImage.waitFor();
    const reconnect = await page.evaluate(
      (sid) =>
        new Promise((resolve) => {
          const scheme = location.protocol === "https:" ? "wss" : "ws";
          let opened = false;
          let received = 0;
          const socket = new WebSocket(
            `${scheme}://${location.host}/api/v1/browser-sessions/${encodeURIComponent(sid)}/stream`,
          );
          const finish = (extra) => {
            clearTimeout(timer);
            resolve({ opened, received, ...extra });
          };
          const timer = setTimeout(() => {
            try {
              socket.close();
            } catch {
              // ignore
            }
            finish({ timedOut: true });
          }, 2500);
          socket.onopen = () => {
            opened = true;
          };
          socket.onmessage = () => {
            received += 1;
          };
          socket.onerror = () => {};
          socket.onclose = (event) => finish({ code: event.code });
        }),
      sessionId,
    );
    assert.equal(reconnect.opened, false, "已结束会话不得重新建立观看连接");
    assert.equal(reconnect.received, 0, "已结束会话不得返回任何画面数据");
    assert.equal(site.writes.length, 0, "只读观看与执行过程中不应向目标写入");
    assert.equal(site.inputs.length, 0, "只读观看不应向目标页面产生输入");
    console.log("[通过] 运行结束后标记会话结束并保留历史截图，已结束会话经同一代理无法重连");
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (nginx) await nginx.stop().catch(() => {});
    if (frontend) await frontend.close().catch(() => {});
    if (platform) await platform.stop().catch(() => {});
    await site.close().catch(() => {});
    if (executor) await executor.stop().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`[失败] ${sanitize(error?.message || String(error))}`);
  process.exit(1);
});
