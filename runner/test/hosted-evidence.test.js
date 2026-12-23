import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { inflateSync } from "node:zlib";

import {
  createIsolatedSession,
  disposeLiveMask,
  launchChromium,
  showLiveMask,
  stopSession,
} from "../lib/browser.js";
import { normalizeHostedPolicy } from "../lib/policy.js";
import { startHostedExecutor } from "../executor/service.js";

async function listen(t, html) {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(typeof html === "function" ? html(req, res) : html);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function startExecutor(t) {
  const tmpRoot = await mkdtemp(path.join(tmpdir(), "test-lens-evidence-"));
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

async function openSession(service, origin, policyExtra = {}) {
  const prepared = await executorRequest(service, "POST", "/internal/browser/v1/sessions/prepare", {
    task_id: `task-${randomBytes(4).toString("hex")}`,
    epoch: 1,
    policy: { entry_url: `${origin}/`, allowed_origins: [origin], ...policyExtra },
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
  const stop = () =>
    executorRequest(service, "POST", `/internal/browser/v1/sessions/${session.session_id}/stop`, {
      task_id: session.task_id,
      epoch: session.epoch,
    });
  return { session, act, stop };
}

function decodePng(buffer) {
  assert.equal(buffer.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG 签名不匹配");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  let bitDepth = 0;
  const idat = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.subarray(offset + 4, offset + 8).toString("ascii");
    const data = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
    } else if (type === "IDAT") {
      idat.push(data);
    }
    offset += 12 + length;
  }
  assert.equal(bitDepth, 8, "测试解码只支持 8 位 PNG");
  const channels = { 0: 1, 2: 3, 4: 2, 6: 4 }[colorType];
  assert.ok(channels, `不支持的 PNG 颜色类型 ${colorType}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const pixels = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y += 1) {
    const filter = raw[pos];
    pos += 1;
    for (let x = 0; x < stride; x += 1) {
      const value = raw[pos];
      pos += 1;
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = y > 0 && x >= channels ? pixels[(y - 1) * stride + x - channels] : 0;
      let restored = value;
      if (filter === 1) restored = value + left;
      else if (filter === 2) restored = value + up;
      else if (filter === 3) restored = value + Math.floor((left + up) / 2);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const predictor = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        restored = value + predictor;
      } else assert.equal(filter, 0, `未知 PNG 过滤器 ${filter}`);
      pixels[y * stride + x] = restored & 0xff;
    }
  }
  return {
    width,
    height,
    pixel(x, y) {
      const base = y * stride + x * channels;
      return [pixels[base], pixels[base + 1], pixels[base + 2]];
    },
  };
}

const ALLOWED_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><style>
html,body{margin:0;padding:0;background:#0000ff}
#allowed{position:relative;margin:20px 0 0 20px;width:300px;height:160px;background:#ff0000}
#secret{position:absolute;left:20px;top:40px;width:120px;height:40px;background:#ffff00;color:#000}
#field{position:absolute;left:20px;top:95px;width:120px;height:24px;background:#ffffff;color:#000}
#outside{position:absolute;left:0;top:220px;width:320px;height:60px;background:#00ff00}
</style></head><body>
<div id="allowed"><span>可见区域</span>
<div id="secret">测试口令 TOP-SECRET-9</div>
<input id="field" type="text" value="输入口令 INPUT-SECRET-9">
</div>
<div id="outside">区域外色块</div>
</body></html>`;

test("live_mask_overlay_masks_configured_elements", async (t) => {
  const origin = await listen(t, ALLOWED_PAGE);
  const launched = await launchChromium({ hosted: true });
  const browser = launched.browser;
  t.after(() => browser.close().catch(() => {}));
  const policy = normalizeHostedPolicy({
    entry_url: `${origin}/`,
    allowed_origins: [origin],
    capture: { region: "#allowed", mask_selectors: ["#secret"] },
  });
  const session = await createIsolatedSession(browser, policy, { hosted: true });
  t.after(async () => {
    await disposeLiveMask(session.page);
    await stopSession(session).catch(() => {});
  });
  const page = session.page;
  await page.goto(`${origin}/`);
  assert.equal(await showLiveMask(page, policy), true);
  const png = decodePng(await page.screenshot({ type: "png" }));
  assert.deepEqual(png.pixel(80, 80), [156, 163, 175], "配置的敏感区域应被实时遮罩遮挡");
  assert.notDeepEqual(png.pixel(80, 125), [156, 163, 175], "未配置遮挡的输入框不应被遮罩");
  assert.deepEqual(png.pixel(5, 5), [0, 0, 255], "未命中遮罩的背景不应受影响");
});

test("capture_allowed_region", async (t) => {
  const origin = await listen(t, ALLOWED_PAGE);
  const service = await startExecutor(t);
  const { act, stop } = await openSession(service, origin, {
    capture: { region: "#allowed", mask_selectors: ["#secret"] },
  });

  const response = await act({ type: "open", path: "/" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const result = response.json.result;
  assert.equal(result.ok, true, JSON.stringify(result));
  const shot = result.screenshot;
  assert.ok(shot, "动作结果应包含截图证据");
  assert.equal(shot.status, "AVAILABLE", JSON.stringify(shot));
  assert.equal(shot.media_type, "image/png");
  assert.equal(shot.redacted, true);
  assert.equal(typeof shot.description, "string");
  assert.ok(shot.description.length > 0);
  assert.ok(shot.data_base64, "缺少截图字节");
  assert.equal("local_path" in shot, false);
  assert.doesNotMatch(JSON.stringify(shot), /TOP-SECRET-9|INPUT-SECRET-9|tmp\//);

  const buffer = Buffer.from(shot.data_base64, "base64");
  assert.equal(shot.bytes, buffer.length);
  assert.equal(shot.sha256, createHash("sha256").update(buffer).digest("hex"));
  const png = decodePng(buffer);
  assert.equal(png.width, 300);
  assert.equal(png.height, 160);

  const visible = png.pixel(5, 5);
  assert.ok(visible[0] > 240 && visible[1] < 20 && visible[2] < 20, `应保留允许区域红色色块: ${visible}`);
  const maskedSecret = png.pixel(60, 60);
  assert.deepEqual(maskedSecret, [156, 163, 175], "配置的敏感区域应被遮挡");
  const visibleInput = png.pixel(60, 105);
  assert.notDeepEqual(visibleInput, [156, 163, 175], "未配置遮挡的输入框不应被遮挡");

  const stopped = await stop();
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("no_capture_on_sensitive_page", async (t) => {
  const origin = await listen(
    t,
    `<!doctype html><html><body>
      <main id="allowed">
        <form data-testid="login-form" action="/login" method="post">
          <input name="username" autocomplete="username">
          <input name="password" type="password" autocomplete="current-password">
          <button type="submit">登录</button>
        </form>
      </main>
    </body></html>`,
  );
  const service = await startExecutor(t);
  const { act, stop } = await openSession(service, origin, {
    capture: { region: "#allowed" },
  });

  const response = await act({ type: "open", path: "/login" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  const result = response.json.result;
  assert.equal(result.ok, true, JSON.stringify(result));
  const shot = result.screenshot;
  assert.equal(shot?.status, "MISSING", JSON.stringify(shot));
  assert.equal(shot.code, "SENSITIVE_PAGE");
  assert.match(shot.reason, /疑似登录|敏感页面/);
  assert.equal("data_base64" in shot, false);
  assert.equal("sha256" in shot, false);
  assert.doesNotMatch(JSON.stringify(result), /password|当前密码/);

  const stopped = await stop();
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
  assert.equal(stopped.json.cleanup.temp_removed, true);
});

test("missing_capture_without_safe_region", async (t) => {
  const origin = await listen(t, ALLOWED_PAGE);
  const service = await startExecutor(t);

  const unconfigured = await openSession(service, origin);
  let response = await unconfigured.act({ type: "open", path: "/" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  let shot = response.json.result.screenshot;
  assert.ok(shot, "缺少截图证据记录");
  assert.equal(shot.status, "MISSING", JSON.stringify(shot));
  assert.equal(shot.code, "CAPTURE_NOT_CONFIGURED");
  assert.match(shot.reason, /未配置.*采集区域|未配置.*安全范围/);
  assert.equal("data_base64" in shot, false);
  await unconfigured.stop();

  const absent = await openSession(service, origin, {
    capture: { region: "#does-not-exist" },
  });
  response = await absent.act({ type: "open", path: "/" });
  assert.equal(response.status, 200, JSON.stringify(response.json));
  shot = response.json.result.screenshot;
  assert.ok(shot, "缺少截图证据记录");
  assert.equal(shot.status, "MISSING", JSON.stringify(shot));
  assert.equal(shot.code, "CAPTURE_REGION_UNAVAILABLE");
  assert.match(shot.reason, /未找到.*可采集区域|可采集区域.*不可用/);
  assert.equal("data_base64" in shot, false);
  const stopped = await absent.stop();
  assert.equal(stopped.status, 200, JSON.stringify(stopped.json));
});
