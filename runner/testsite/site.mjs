// Isolated test site for hosted browser runtime verification and boundary tests.
// It serves a marker page with an "展开" button and independently counts every
// request so forbidden navigation/writes can be proven not to arrive.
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


function healthPage({ mode = "normal" } = {}) {
  const status = (key, label) => {
    if (key === "storage" && mode === "missing") {
      return `<div class="row"><span>${label}</span><span data-testid="health-${key}-status" style="display:inline-block;min-width:2em">&nbsp;</span></div>`;
    }
    const value = key === "redis" && mode === "abnormal" ? "异常" : "正常";
    return `<div class="row"><span>${label}</span><span data-testid="health-${key}-status">${escapeHtml(value)}</span></div>`;
  };
  const onClick = mode === "slow"
    ? "fetch('/expanded').then(() => setTimeout(() => { document.querySelector('[data-testid=health-checks]').hidden=false; }, 2500))"
    : "document.querySelector('[data-testid=health-checks]').hidden=false";
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>健康检查</title></head>
<body>
  <h1>健康检查</h1>
  <p>只读自测视图，仅显示依赖状态。</p>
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

export async function startTestSite({ host = "127.0.0.1", port = 0, healthMode = "normal" } = {}) {
  const requests = [];
  const writes = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url || "/", "http://test-site.invalid");
    if (url.pathname === "/__stats") {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({
        requests: [...requests],
        writes: [...writes],
        total: requests.length,
      }));
      return;
    }
    const key = `${req.method} ${url.pathname}${url.search}`;
    requests.push(key);
    if (req.method !== "GET" && req.method !== "HEAD") writes.push(key);
    if (req.method !== "GET" && req.method !== "HEAD" && url.pathname === "/write") {
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.end("written");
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
      res.end(healthPage({ mode: healthMode }));
      return;
    }
    if (url.pathname === "/evidence") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(evidencePage());
      return;
    }
    if (url.pathname === "/evidence-login") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(evidenceLoginPage());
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
    async close() {
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    },
  };
}
