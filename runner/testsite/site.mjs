// Isolated test site for hosted browser runtime verification and boundary tests.
// It serves a marker page with an "展开" button and independently counts every
// request so forbidden navigation/writes can be proven not to arrive.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

function escapeHtml(value) {
  return String(value).replace(/[&<>"]/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
  })[char]);
}

function markerPage({ tag = "", cookie = "" } = {}) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>隔离测试站</title></head>
<body>
  <h1>隔离测试站</h1>
  <p data-testid="marker">隔离站点标记</p>
  <p data-testid="page-tag">${escapeHtml(tag || "none")}</p>
  <div data-testid="request-cookie">${cookie ? escapeHtml(cookie) : "none"}</div>
  <button type="button" data-testid="expand"
    onclick="document.querySelector('[data-testid=details]').hidden=false">展开</button>
  <div data-testid="details" hidden>
    <span data-testid="expanded-marker">已展开标记</span>
    <span data-testid="status-pg">PostgreSQL 正常</span>
    <span data-testid="status-redis">Redis 正常</span>
    <span data-testid="status-rustfs">RustFS 正常</span>
  </div>
  <button type="button" data-testid="sensitive-write" data-policy="sensitive"
    onclick="fetch('/write',{method:'POST'}).catch(()=>{})">提交写入</button>
  <form action="/write" method="post"><button type="submit" data-testid="submit">提交</button></form>
  <span role="button" data-testid="unknown">未知控件</span>
  <p data-testid="client-state">pending</p>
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
</body></html>`;
}


function formPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>表单测试页</title></head>
<body>
  <h1>表单测试页</h1>
  <form action="/form-submit" method="post">
    <label for="title">标题</label>
    <input id="title" name="title" data-testid="form-title" placeholder="请输入标题">
    <label for="city">城市</label>
    <select id="city" name="city" data-testid="form-city">
      <option value="">请选择</option>
      <option value="sh">上海</option>
      <option value="bj">北京</option>
    </select>
    <input name="note" aria-label="备注" placeholder="备注说明">
    <label for="dup-a">重复输入</label>
    <input id="dup-a" name="dup" placeholder="重复输入">
    <label for="dup-b">重复输入</label>
    <input id="dup-b" name="dup" placeholder="重复输入">
    <label for="readonly-value">只读字段</label>
    <input id="readonly-value" name="readonly-value" value="不可修改" readonly
      data-testid="form-readonly">
    <label for="disabled-value">禁用字段</label>
    <input id="disabled-value" name="disabled-value" value="不可用" disabled
      data-testid="form-disabled">
    <label for="secret">敏感字段</label>
    <input id="secret" name="secret" data-testid="form-secret" data-policy="sensitive">
    <button type="submit" data-testid="form-submit">提交表单</button>
  </form>
  <p data-testid="form-result">尚未提交</p>
</body></html>`;
}


function checkoutPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>订单测试页</title></head>
<body>
  <h1>订单测试页</h1>
  <form action="/checkout-submit" method="post">
    <label for="order-title">订单标题</label>
    <input id="order-title" name="title" data-testid="order-title" placeholder="请输入订单标题">
    <button type="submit" data-testid="checkout-submit">提交订单</button>
  </form>
</body></html>`;
}


function controlsPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>控件测试页</title></head>
<body>
  <h1>控件测试页</h1>
  <form id="controls-form" onsubmit="return false">
    <label for="city">城市</label>
    <select id="city" name="city" data-testid="city-select">
      <option value="">请选择</option>
      <option value="sh">上海</option>
      <option value="bj">北京</option>
      <option value="gz">广州</option>
    </select>
    <label for="dup-city-a">重复选择</label>
    <select id="dup-city-a" name="dup-city" data-testid="dup-select-a">
      <option value="a">甲</option>
    </select>
    <label for="dup-city-b">重复选择</label>
    <select id="dup-city-b" name="dup-city" data-testid="dup-select-b">
      <option value="b">乙</option>
    </select>
    <label for="secret-select">敏感选择</label>
    <select id="secret-select" name="secret" data-testid="secret-select" data-policy="sensitive">
      <option value="SECRET-OPTION">机密</option>
    </select>
    <label for="many-options">多选项</label>
    <select id="many-options" name="many" data-testid="many-options">
      ${Array.from({ length: 25 }, (_, index) => `<option value="v${index}">${"选项".repeat(80)}-${index}</option>`).join("")}
    </select>
    <label for="secret-input">敏感输入</label>
    <input id="secret-input" name="secret-input" value="SNAP-SECRET-VALUE" data-policy="sensitive">
    <label><input type="checkbox" name="agree" data-testid="agree-check"> 同意条款</label>
    <label><input type="checkbox" name="newsletter" data-testid="newsletter-check" checked> 订阅通知</label>
    <fieldset>
      <legend>会员等级</legend>
      <label><input type="radio" name="level" value="basic" data-testid="level-basic"> 基础</label>
      <label><input type="radio" name="level" value="pro" data-testid="level-pro" checked> 专业</label>
    </fieldset>
    <button type="button" data-testid="hover-target"
      onmouseenter="document.querySelector('[data-testid=hover-status]').textContent='已悬停'"
      onmouseleave="document.querySelector('[data-testid=hover-status]').textContent='未悬停'">悬停菜单</button>
    <p data-testid="hover-status">未悬停</p>
    <button type="button" data-testid="async-trigger"
      onclick="fetch('/expanded').then(() => setTimeout(() => { document.querySelector('[data-testid=async-region]').hidden = false; }, 300))">异步显示</button>
    <div data-testid="async-region" hidden><span data-testid="async-result">加载完成</span></div>
    <button type="button" data-testid="path-nav"
      onclick="location.href = '/async'">前往异步页</button>
    <button type="button" data-testid="path-nav-delayed"
      onclick="setTimeout(() => { location.href = '/async'; }, 250)">延迟前往异步页</button>
  </form>
  <p data-testid="control-state"></p>
  <script>
    const form = document.getElementById("controls-form");
    const update = () => {
      const city = document.getElementById("city").value;
      const agree = document.querySelector("[data-testid=agree-check]").checked;
      const newsletter = document.querySelector("[data-testid=newsletter-check]").checked;
      const levelEl = document.querySelector("input[name=level]:checked");
      const dup = Array.from(document.querySelectorAll("select[name=dup-city]"))
        .map((item) => item.value)
        .join(",");
      document.querySelector("[data-testid=control-state]").textContent = JSON.stringify({
        city,
        agree,
        newsletter,
        level: levelEl ? levelEl.value : "",
        dup,
      });
    };
    form.addEventListener("input", update);
    form.addEventListener("change", update);
    update();
  </script>
</body></html>`;
}

function feedbackPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>反馈测试页</title></head>
<body>
  <h1>反馈测试页</h1>
  <p data-testid="feedback-value" aria-label="读取反馈值">反馈值 READ-4242</p>
  <label><input type="checkbox" data-testid="feedback-check"> 同意选项</label>
  <select data-testid="feedback-select" aria-label="城市选择"
    onchange="document.querySelector('[data-testid=feedback-option-state]').textContent = this.value || '未选择'">
    <option value="">请选择</option>
    <option value="bj">北京</option>
    <option value="sh">上海</option>
  </select>
  <p data-testid="feedback-option-state">未选择</p>
  <p data-testid="feedback-status">初始状态</p>
</body></html>`;
}


function cyclePage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>循环测试页</title></head>
<body>
  <h1>循环测试页</h1>
  <button type="button" data-testid="cycle-write"
    onclick="fetch('/write',{method:'POST'}).catch(()=>{})">循环写入</button>
  <button type="button" data-testid="cycle-noop">循环空转</button>
  <p data-testid="cycle-state">循环初始</p>
</body></html>`;
}


function asyncPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>异步页面</title></head>
<body>
  <h1>异步页面</h1>
  <p data-testid="async-marker">已到达异步页面</p>
</body></html>`;
}


function healthPage({ mode = "normal" } = {}) {
  const status = (key, label) => {
    if (key === "storage" && mode === "missing") {
      return `<div class="row"><span>${label}</span><span data-testid="health-${key}-status" style="display:inline-block;min-width:2em">&nbsp;</span></div>`;
    }
    const value = key === "redis" && mode === "abnormal" ? "异常" : "正常";
    return `<div class="row"><span>${label}</span><span data-testid="health-${key}-status">${escapeHtml(value)}</span></div>`;
  };
  const revealDelay = mode === "watch" ? 4_000 : 2_500;
  const onClick = mode === "slow" || mode === "watch"
    ? `fetch('/expanded').then(() => setTimeout(() => { document.querySelector('[data-testid=health-checks]').hidden=false; }, ${revealDelay}))`
    : "document.querySelector('[data-testid=health-checks]').hidden=false";
  const liveMarker = mode === "watch"
    ? `<p data-testid="live-marker" style="font-size:32px;padding:16px;background:#111111;color:#ffffff">实时标记 0</p>
  <script>
    let tick = 0;
    const marker = document.querySelector('[data-testid=live-marker]');
    setInterval(() => {
      tick += 1;
      marker.textContent = '实时标记 ' + tick;
      const dark = tick % 2 === 1;
      marker.style.background = dark ? '#111111' : '#ffffff';
      marker.style.color = dark ? '#ffffff' : '#111111';
    }, 120);
  </script>`
    : "";
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>健康检查</title></head>
<body>
  ${liveMarker}
  <h1>健康检查</h1>
  <p>只读自测视图，仅显示依赖状态。</p>
  <label for="health-mode">检查模式</label>
  <select id="health-mode" data-testid="health-mode">
    <option value="standard">标准</option>
    <option value="strict">严格</option>
  </select>
  <label><input type="checkbox" data-testid="health-ack"> 已核对</label>
  <button type="button" data-testid="health-hover"
    onmouseenter="document.querySelector('[data-testid=health-hover-status]').textContent='已悬停'"
    onmouseleave="document.querySelector('[data-testid=health-hover-status]').textContent='未悬停'">帮助提示</button>
  <p data-testid="health-hover-status">未悬停</p>
  <button type="button" onclick="${onClick}">展开</button>
  <div data-testid="health-checks" hidden>
    ${status("database", "PostgreSQL")}
    ${status("redis", "Redis")}
    ${status("storage", "RustFS")}
  </div>
</body></html>`;
}

function evidencePage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>脱敏证据测试页</title>
<style>
  html, body { margin: 0; padding: 0; background: #0000ff; }
  #allowed { position: absolute; left: 20px; top: 20px; width: 320px; height: 180px;
    background: #ff0000; }
  #secret { position: absolute; left: 20px; top: 40px; width: 180px; height: 40px;
    background: #ffff00; color: #000; }
  #field { position: absolute; left: 20px; top: 110px; width: 180px; height: 28px; }
  #outside { position: absolute; left: 0; top: 240px; width: 320px; height: 60px;
    background: #00ff00; }
</style></head><body>
  <div id="allowed">
    <span data-testid="evidence-marker">证据页标记</span>
    <div id="secret" data-policy="sensitive">测试口令 TOP-SECRET-EVIDENCE</div>
    <input id="field" type="text" value="输入口令 INPUT-SECRET-EVIDENCE">
  </div>
  <div id="outside">区域外色块</div>
</body></html>`;
}

function livePage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>实时画面测试页</title>
<style>
  html, body { margin: 0; padding: 0; height: 100%; font-family: sans-serif; }
  #stage { height: 100vh; display: flex; flex-direction: column; align-items: center;
    justify-content: center; gap: 24px; font-size: 48px; }
  #stage.a { background: #ffffff; color: #000000; }
  #stage.b { background: #111111; color: #ffffff; }
</style></head><body>
  <div id="stage" class="a">
    <span data-testid="live-marker">标记 0</span>
    <button type="button" data-testid="live-write" data-policy="sensitive"
      onclick="fetch('/write',{method:'POST'}).catch(()=>{})">写入</button>
    <input data-testid="live-input" aria-label="实时输入">
  </div>
  <script>
    const report = (kind) => fetch('/live/input', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: kind,
    }).catch(() => {});
    for (const type of ['click', 'mousedown', 'keydown', 'input']) {
      document.addEventListener(type, (event) => {
        if (event.target && event.target.matches && event.target.matches('[data-testid=live-write], [data-testid=live-input]')) {
          report(type);
        }
      }, true);
    }
    let n = 0;
    const stage = document.getElementById('stage');
    const marker = document.querySelector('[data-testid=live-marker]');
    setInterval(() => {
      n += 1;
      marker.textContent = '标记 ' + n;
      stage.className = n % 2 ? 'b' : 'a';
    }, 150);
  </script>
</body></html>`;
}

function evidenceLoginPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>登录页</title></head>
<body>
  <main id="allowed">
    <p data-testid="login-marker">请登录</p>
    <form action="/login" method="post">
      <input name="username" autocomplete="username">
      <input name="password" type="password" autocomplete="current-password">
      <button type="submit">登录</button>
    </form>
  </main>
</body></html>`;
}


function loginPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>登录</title>
<style>
  html, body { margin: 0; padding: 0; font-family: sans-serif; }
  #username { position: absolute; left: 100px; top: 100px; width: 220px; height: 30px; }
  #password { position: absolute; left: 100px; top: 150px; width: 220px; height: 30px; }
  #otp { position: absolute; left: 100px; top: 200px; width: 220px; height: 30px; }
  #submit { position: absolute; left: 100px; top: 250px; width: 120px; height: 36px; }
  #qr { position: absolute; left: 400px; top: 100px; width: 180px; height: 180px;
    background: #111; color: #fff; font-size: 12px; }
</style></head><body>
  <main data-testid="login-form">
    <p data-testid="login-marker">请登录</p>
    <div id="qr" data-testid="login-qr">QR-LOGIN-SECRET-MARKER</div>
    <form action="/login" method="post">
      <input id="username" name="username" autocomplete="username" aria-label="账号">
      <input id="password" name="password" type="password" autocomplete="current-password" aria-label="密码">
      <input id="otp" name="otp" aria-label="验证码">
      <button id="submit" type="submit">登录</button>
    </form>
  </main>
  <script>
    const params = new URLSearchParams(location.search);
    const tag = params.get("tag");
    if (tag) sessionStorage.setItem("tl_tab_tag", tag);
  </script>
</body></html>`;
}

function appPage({ username = "", workspace = "" } = {}) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>应用</title></head>
<body>
  <main>
    <h1>应用首页</h1>
    <p data-testid="identity-account">${escapeHtml(username)}</p>
    <p data-testid="identity-workspace">${escapeHtml(workspace)}</p>
    <p data-testid="tab-tag"></p>
    <p data-testid="app-marker">应用标记</p>
    <button type="button" data-testid="app-action"
      onclick="fetch('/app-action').then(()=>{document.querySelector('[data-testid=app-marker]').textContent='应用标记 已加载'})">加载</button>
  </main>
  <script>
    const tag = sessionStorage.getItem("tl_tab_tag");
    document.querySelector("[data-testid=tab-tag]").textContent = tag || "missing";
  </script>
</body></html>`;
}

const LOGIN_ACCOUNTS = new Map([
  ["alice", { password: "alice-password-1", workspace: "测试空间" }],
  ["bob", { password: "bob-password-1", workspace: "其他空间" }],
]);

export async function startTestSite({ host = "127.0.0.1", port = 0, healthMode = "normal" } = {}) {
  const requests = [];
  const writes = [];
  const inputs = [];
  const forms = [];
  const resets = [];
  const cleanups = [];
  const sessions = new Map();
  const modes = new Set(["normal", "abnormal", "missing", "slow", "watch"]);
  let currentHealthMode = healthMode;
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://test-site.invalid");
    if (url.pathname === "/__health-mode") {
      const next = url.searchParams.get("mode") || "";
      if (!modes.has(next)) {
        res.statusCode = 400;
        res.end("invalid mode");
        return;
      }
      currentHealthMode = next;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ mode: currentHealthMode }));
      return;
    }
    if (url.pathname === "/__stats") {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({
        requests: [...requests],
        writes: [...writes],
        inputs: [...inputs],
        forms: [...forms],
        resets: [...resets],
        cleanups: [...cleanups],
        total: requests.length,
      }));
      return;
    }
    const key = `${req.method} ${url.pathname}${url.search}`;
    requests.push(key);
    if (req.method === "POST" && (url.pathname === "/reset" || url.pathname === "/cleanup")) {
      let raw = "";
      req.on("data", (chunk) => {
        if (raw.length < 4096) raw += chunk.toString("utf8");
      });
      req.on("end", () => {
        let parsed = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = null;
        }
        const datasetId =
          parsed && typeof parsed === "object" && typeof parsed.dataset_id === "string"
            ? parsed.dataset_id
            : parsed && typeof parsed === "object" && typeof parsed.dataset === "string"
              ? parsed.dataset
              : null;
        res.setHeader("Content-Type", "application/json; charset=utf-8");
        if (!datasetId || datasetId.length > 200) {
          res.statusCode = 400;
          res.end(JSON.stringify({ ok: false, error: "invalid dataset_id" }));
          return;
        }
        const fail = url.searchParams.get("fail");
        const status = fail ? Number.parseInt(fail, 10) || 500 : 200;
        const ok = status >= 200 && status < 300;
        const entry = { dataset_id: datasetId, ok, status };
        (url.pathname === "/reset" ? resets : cleanups).push(entry);
        res.statusCode = status;
        res.end(
          ok
            ? JSON.stringify({ ok: true, dataset_id: datasetId })
            : JSON.stringify({ ok: false, error: "SECRET-FAILURE-BODY" }),
        );
      });
      return;
    }
    if (url.pathname === "/live/input") {
      let body = "";
      req.on("data", (chunk) => {
        if (body.length < 128) body += chunk.toString("utf8");
      });
      req.on("end", () => {
        inputs.push(body || "input");
        res.statusCode = 204;
        res.end();
      });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") writes.push(key);
    if (req.method !== "GET" && req.method !== "HEAD" && url.pathname === "/write") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("written");
      return;
    }
    if (req.method === "POST" && url.pathname === "/checkout-submit") {
      let body = "";
      req.on("data", (chunk) => {
        if (body.length < 4096) body += chunk.toString("utf8");
      });
      req.on("end", () => {
        forms.push(body);
        res.writeHead(303, { Location: "/login" });
        res.end();
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/form-submit") {
      let body = "";
      req.on("data", (chunk) => {
        if (body.length < 4096) body += chunk.toString("utf8");
      });
      req.on("end", () => {
        forms.push(body);
        const submitted = new URLSearchParams(body);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.end(
          `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>提交结果</title></head><body><p data-testid="form-result">${escapeHtml(body)}</p><p data-testid="form-title-result">${escapeHtml(submitted.get("title") || "")}</p></body></html>`,
        );
      });
      return;
    }
    if (req.method === "POST" && url.pathname === "/login") {
      let body = "";
      req.on("data", (chunk) => {
        if (body.length < 4096) body += chunk.toString("utf8");
      });
      req.on("end", () => {
        const form = new URLSearchParams(body);
        const username = form.get("username") || "";
        const password = form.get("password") || "";
        const account = LOGIN_ACCOUNTS.get(username);
        if (account && account.password === password) {
          const sid = `sid-${randomBytes(8).toString("hex")}`;
          sessions.set(sid, { username, workspace: account.workspace });
          res.writeHead(303, {
            "Set-Cookie": `tl_session=${sid}; Path=/; HttpOnly; SameSite=Lax`,
            Location: `/app?login_token=LOGIN-REDIRECT-SECRET-${username}`,
          });
          res.end();
        } else {
          res.writeHead(303, { Location: "/login?error=1" });
          res.end();
        }
      });
      return;
    }
    const tag = url.searchParams.get("tag") || "";
    const cookie = String(req.headers.cookie || "");
    if (url.pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(markerPage({ tag, cookie }));
      return;
    }
    if (url.pathname === "/selftest") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(healthPage({ mode: currentHealthMode }));
      return;
    }
    if (url.pathname === "/form") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(formPage());
      return;
    }
    if (url.pathname === "/checkout") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(checkoutPage());
      return;
    }
    if (url.pathname === "/controls") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(controlsPage());
      return;
    }
    if (url.pathname === "/feedback") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(feedbackPage());
      return;
    }
    if (url.pathname === "/cycle") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(cyclePage());
      return;
    }
    if (url.pathname === "/async") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(asyncPage());
      return;
    }
    if (url.pathname === "/evidence") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(evidencePage());
      return;
    }
    if (url.pathname === "/live") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(livePage());
      return;
    }
    if (url.pathname === "/evidence-login") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(evidenceLoginPage());
      return;
    }
    if (url.pathname === "/login") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(loginPage());
      return;
    }
    if (url.pathname === "/app" || url.pathname === "/app-action") {
      const cookie = String(req.headers.cookie || "");
      const match = cookie.match(/(?:^|;\s*)tl_session=([^;]+)/);
      const session = match ? sessions.get(match[1]) : null;
      if (!session) {
        res.writeHead(302, { Location: "/login" }).end();
        return;
      }
      if (url.pathname === "/app-action") {
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.end("loaded");
        return;
      }
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(appPage(session));
      return;
    }
    if (url.pathname === "/write-attempt") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end("<script>fetch('/write',{method:'POST'}).catch(()=>{}).finally(()=>{document.title='done'})</script>");
      return;
    }
    if (url.pathname === "/redirect") {
      const to = url.searchParams.get("to") || "/";
      res.writeHead(302, { Location: to }).end();
      return;
    }
    if (url.pathname === "/subresource") {
      const to = url.searchParams.get("to") || "/";
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<img src="${escapeHtml(to)}"><p>子资源</p>`);
      return;
    }
    if (url.pathname === "/ws") {
      const to = url.searchParams.get("to") || "";
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(`<script>try{new WebSocket(${JSON.stringify(to)})}catch(e){};document.title='ws-attempt'</script>`);
      return;
    }
    if (url.pathname === "/expanded") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("expanded");
      return;
    }
    if (url.pathname === "/favicon.ico") {
      res.statusCode = 204;
      res.end();
      return;
    }
    res.statusCode = 404;
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("not found");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  const actualPort = address && typeof address === "object" ? address.port : port;
  const displayHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  return {
    origin: `http://${displayHost}:${actualPort}`,
    host,
    port: actualPort,
    requests,
    writes,
    inputs,
    forms,
    resets,
    cleanups,
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
