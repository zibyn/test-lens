// End-to-end self-check for the private hosted browser executor. Runs inside
// the isolated verification compose project, never touches deployed services,
// and prints only redacted diagnostics (never the executor token).
import { redactSecrets } from "../lib/evidence.js";
import { HostedExecutorClient, HostedExecutorError } from "../lib/hosted-client.js";

const token = process.env.BROWSER_EXECUTOR_TOKEN || "";
const executorUrl = process.env.BROWSER_EXECUTOR_URL || "http://browser-executor:8090";
const testSiteUrl = process.env.BROWSER_TESTSITE_URL || "http://browser-testsite:8081/";
const timeoutMs = Number(process.env.BROWSER_VERIFY_TIMEOUT_MS || 60_000);
let currentSession = null;
let client = null;

function sanitize(value) {
  return redactSecrets(value, [token], 600);
}

function fail(message, code = 1) {
  console.error(`[失败] ${sanitize(message)}`);
  process.exit(code);
}

async function fetchStats(origin) {
  const response = await fetch(`${origin}/__stats`, { signal: AbortSignal.timeout(4000) });
  if (!response.ok) throw new Error(`测试站计数接口不可用: HTTP ${response.status}`);
  return response.json();
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function waitForReady(deadline) {
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await client.readiness();
      if (response.status === 200 && response.data?.ready) return response.data;
      if (response.status === 503 && response.data?.starting === false) {
        throw Object.assign(
          new Error(`执行器未就绪: ${response.data?.reason || "隔离能力不可用"}`),
          { fatal: true },
        );
      }
    } catch (error) {
      if (error.fatal) fail(error.message, 2);
      if (error instanceof HostedExecutorError && error.status === 0) {
        lastError = error;
      } else if (error instanceof HostedExecutorError) {
        fail(error.message, 2);
      } else {
        lastError = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  fail(`等待执行器就绪超时${lastError ? `: ${lastError.message}` : ""}`, 2);
}

async function action(session, payload) {
  const result = await client.execute(session.session_id, {
    task_id: session.task_id,
    epoch: session.epoch,
    action: payload,
  });
  return result;
}

async function stopSession(session) {
  if (!session) return null;
  const result = await client.stop(session.session_id, {
    task_id: session.task_id,
    epoch: session.epoch,
  });
  if (currentSession && currentSession.session_id === session.session_id) currentSession = null;
  return result;
}

async function main() {
  if (!token) fail("缺少 BROWSER_EXECUTOR_TOKEN", 2);
  let site;
  try {
    site = new URL(testSiteUrl);
  } catch {
    fail("BROWSER_TESTSITE_URL 无效", 2);
  }
  if (!["http:", "https:"].includes(site.protocol) || site.username || site.password) {
    fail("BROWSER_TESTSITE_URL 必须是无凭据的 http/https 地址", 2);
  }
  client = new HostedExecutorClient({ baseUrl: executorUrl, token, timeoutMs: 5000 });
  const deadline = Date.now() + timeoutMs;
  const ready = await waitForReady(deadline);
  console.log(`[通过] 执行器就绪：${ready.executor?.display || "unknown"}，沙箱已启用`);

  const origin = site.origin;
  const before = await fetchStats(origin);
  assert(before.writes.length === 0, "初始化前测试站已收到写入请求");
  const policy = {
    entry_url: testSiteUrl.endsWith("/") ? testSiteUrl : `${testSiteUrl}/`,
    allowed_origins: [origin],
  };
  const taskBase = `selfcheck-${Date.now()}`;
  const prepared = await client.prepare({
    task_id: `${taskBase}-1`,
    epoch: 1,
    policy,
    deadline_ms: Date.now() + 30_000,
  });
  currentSession = prepared;
  assert(typeof prepared.session_id === "string" && prepared.session_id.startsWith("browser_"), "缺少会话标识");
  assert(prepared.executor?.version && prepared.browser_version, "缺少执行器或浏览器版本");
  console.log(`[通过] 准备会话 ${prepared.session_id}：${prepared.executor.display}`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const afterPrepare = await fetchStats(origin);
  assert(
    afterPrepare.total === before.total,
    `准备会话不应访问目标站（请求数 ${before.total} -> ${afterPrepare.total}）`,
  );
  console.log(`[通过] 准备会话未访问目标站（请求数 ${afterPrepare.total}）`);

  const open = await action(prepared, { type: "open", path: "/" });
  assert(open.seq === 1 && open.result.ok, `打开隔离站点失败: ${open.result.code || open.result.detail}`);
  const marker = await action(prepared, { type: "read", target: { testid: "marker" } });
  assert(marker.seq === 2 && marker.result.ok, `读取页面标记失败: ${marker.result.code}`);
  assert(marker.result.text.includes("隔离站点标记"), `页面标记不符: ${marker.result.text}`);
  const renewed = await client.renew(prepared.session_id, {
    task_id: prepared.task_id,
    epoch: prepared.epoch,
    deadline_ms: Date.now() + 30_000,
  });
  assert(renewed.deadline_ms > Date.now() + 20_000, "续租未延长截止时间");
  const clicked = await action(prepared, { type: "click", target: { role: "button", name: "展开" } });
  assert(clicked.result.ok, `点击展开失败: ${clicked.result.code || clicked.result.detail}`);
  const expanded = await action(prepared, { type: "read", target: { testid: "expanded-marker" } });
  assert(expanded.result.ok && expanded.result.text.includes("已展开标记"), `展开后内容不符: ${expanded.result.text}`);
  console.log(`[通过] 打开、点击展开并读回文本：${expanded.result.text}`);
  const stopped = await stopSession(prepared);
  assert(stopped.cleanup?.temp_removed === true, "停止后临时文件未清理");
  assert(stopped.cleanup?.browser_closed === true, "停止后浏览器进程未回收");
  assert(stopped.cleanup?.proxy_closed === true, "停止后隔离代理未回收");

  const afterActions = await fetchStats(origin);
  assert(afterActions.writes.length === 0, `禁止的写入请求到达测试站: ${afterActions.writes.join(", ")}`);
  assert(afterActions.requests.some((entry) => entry.startsWith("GET /")), "测试站未收到页面请求");
  console.log(`[通过] 测试站请求计数 ${afterActions.total}，写入 0`);

  const second = await client.prepare({
    task_id: `${taskBase}-2`,
    epoch: 1,
    policy,
    deadline_ms: Date.now() + 30_000,
  });
  currentSession = second;
  const secondOpen = await action(second, { type: "open", path: "/" });
  assert(secondOpen.result.ok, `下一次会话打开失败: ${secondOpen.result.code || secondOpen.result.detail}`);
  const secondRead = await action(second, { type: "read", target: { testid: "marker" } });
  assert(secondRead.result.text.includes("隔离站点标记"), "下一次会话读取标记失败");
  const secondStop = await stopSession(second);
  assert(secondStop.cleanup?.temp_removed === true, "下一次会话临时文件未清理");
  const readyAgain = await client.readiness();
  assert(readyAgain.status === 200 && readyAgain.data.slot_available === true, "会话结束后名额未释放");
  console.log("[通过] 会话结束后名额与临时资源回收，下一次会话成功");
  console.log("[通过] 服务端浏览器运行时自检完成");
}

try {
  await main();
  process.exit(0);
} catch (error) {
  if (currentSession && client) {
    await stopSession(currentSession).catch(() => {});
  }
  const status = error instanceof HostedExecutorError ? error.status : 0;
  fail(error?.message || String(error), status === 503 ? 2 : 1);
}
