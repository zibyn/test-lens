// End-to-end self-check for the private hosted browser executor. Runs inside
// the isolated verification compose project, never touches deployed services,
// and prints only redacted diagnostics (never the executor token).
import { redactSecrets } from "../lib/evidence.js";
import { HostedExecutorClient, HostedExecutorError } from "../lib/hosted-client.js";

const token = process.env.BROWSER_EXECUTOR_TOKEN || "";
const executorUrl = process.env.BROWSER_EXECUTOR_URL || "http://browser-executor:8090";
const testSiteUrl = process.env.BROWSER_TESTSITE_URL || "http://browser-testsite:8081/";
const timeoutMs = Number(process.env.BROWSER_VERIFY_TIMEOUT_MS || 60_000);
const activeSessions = new Set();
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

async function prepareSession(entry) {
  const session = await client.prepare(entry);
  activeSessions.add(session);
  return session;
}

async function stopSession(session) {
  if (!session) return null;
  try {
    const result = await client.stop(session.session_id, {
      task_id: session.task_id,
      epoch: session.epoch,
    });
    activeSessions.delete(session);
    return result;
  } catch (error) {
    activeSessions.delete(session);
    throw error;
  }
}

async function stopAllSessions() {
  for (const session of Array.from(activeSessions)) {
    await stopSession(session).catch(() => {});
  }
}

function assertCleanup(stopped, label) {
  assert(stopped.cleanup?.temp_removed === true, `${label}停止后临时文件未清理`);
  assert(stopped.cleanup?.browser_closed === true, `${label}停止后浏览器进程未回收`);
  assert(stopped.cleanup?.proxy_closed === true, `${label}停止后隔离代理未回收`);
}

function assertPrepared(session, label) {
  assert(
    typeof session.session_id === "string" && session.session_id.startsWith("browser_"),
    `${label}缺少会话标识`,
  );
  assert(session.executor?.version && session.browser_version, `${label}缺少执行器或浏览器版本`);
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
  assert(ready.slot_available === true, "初始化时执行器名额不可用");
  console.log(`[通过] 执行器就绪：${ready.executor?.display || "unknown"}，沙箱已启用`);

  const origin = site.origin;
  const before = await fetchStats(origin);
  assert(before.writes.length === 0, "初始化前测试站已收到写入请求");
  const policy = {
    entry_url: testSiteUrl.endsWith("/") ? testSiteUrl : `${testSiteUrl}/`,
    allowed_origins: [origin],
  };
  const taskBase = `selfcheck-${Date.now()}`;
  const prepareEntry = (suffix) => ({
    task_id: `${taskBase}-${suffix}`,
    epoch: 1,
    policy,
    deadline_ms: Date.now() + 30_000,
  });

  const settled = await Promise.allSettled([
    prepareSession(prepareEntry("a")),
    prepareSession(prepareEntry("b")),
  ]);
  const rejectedPrepare = settled.find((result) => result.status === "rejected");
  if (rejectedPrepare) {
    await stopAllSessions();
    throw rejectedPrepare.reason;
  }
  const first = settled[0].value;
  const second = settled[1].value;
  assertPrepared(first, "会话 A");
  assertPrepared(second, "会话 B");
  assert(first.session_id !== second.session_id, "两个并行会话标识不应相同");
  console.log(`[通过] 同时准备两个会话 ${first.session_id} 与 ${second.session_id}`);
  await new Promise((resolve) => setTimeout(resolve, 150));
  const afterPrepare = await fetchStats(origin);
  assert(
    afterPrepare.total === before.total,
    `准备会话不应访问目标站（请求数 ${before.total} -> ${afterPrepare.total}）`,
  );
  console.log(`[通过] 准备会话未访问目标站（请求数 ${afterPrepare.total}）`);

  const fullReady = await client.readiness();
  assert(
    fullReady.status === 200 &&
      fullReady.data?.ready === true &&
      fullReady.data.slot_available === false,
    "两个会话占满名额时 slot_available 应为 false",
  );

  let slotBusy = null;
  try {
    const unexpected = await prepareSession(prepareEntry("overflow"));
    console.error(`[失败] 第三个会话不应准备成功: ${unexpected.session_id}`);
  } catch (error) {
    if (!(error instanceof HostedExecutorError)) throw error;
    slotBusy = error;
  }
  assert(slotBusy, "满额时第三个会话应被拒绝");
  assert(
    slotBusy.status === 409 && slotBusy.code === "SLOT_BUSY",
    `第三个会话拒绝应为 409 SLOT_BUSY: HTTP ${slotBusy.status} ${slotBusy.code}`,
  );
  console.log("[通过] 满额时第三个会话收到 409 SLOT_BUSY");

  const openFirst = await action(first, { type: "open", path: "/?tag=selfcheck-a" });
  assert(
    openFirst.seq === 1 && openFirst.result.ok,
    `打开会话 A 的隔离站点失败: ${openFirst.result.code || openFirst.result.detail}`,
  );
  const openSecond = await action(second, { type: "open", path: "/?tag=selfcheck-b" });
  assert(
    openSecond.result.ok,
    `打开会话 B 的隔离站点失败: ${openSecond.result.code || openSecond.result.detail}`,
  );
  const tagFirst = await action(first, { type: "read", target: { testid: "page-tag" } });
  assert(
    tagFirst.result.ok && tagFirst.result.text === "selfcheck-a",
    `会话 A 页面标记不符: ${tagFirst.result.text}`,
  );
  const tagSecond = await action(second, { type: "read", target: { testid: "page-tag" } });
  assert(
    tagSecond.result.ok && tagSecond.result.text === "selfcheck-b",
    `会话 B 页面标记不符: ${tagSecond.result.text}`,
  );
  const marker = await action(first, { type: "read", target: { testid: "marker" } });
  assert(marker.result.ok, `读取页面标记失败: ${marker.result.code}`);
  assert(marker.result.text.includes("隔离站点标记"), `页面标记不符: ${marker.result.text}`);
  console.log("[通过] 两个会话独立打开并读取各自页面");

  const renewed = await client.renew(first.session_id, {
    task_id: first.task_id,
    epoch: first.epoch,
    deadline_ms: Date.now() + 30_000,
  });
  assert(renewed.deadline_ms > Date.now() + 20_000, "续租未延长截止时间");
  const clicked = await action(first, { type: "click", target: { role: "button", name: "展开" } });
  assert(clicked.result.ok, `点击展开失败: ${clicked.result.code || clicked.result.detail}`);
  const expanded = await action(first, { type: "read", target: { testid: "expanded-marker" } });
  assert(
    expanded.result.ok && expanded.result.text.includes("已展开标记"),
    `展开后内容不符: ${expanded.result.text}`,
  );
  console.log(`[通过] 续租、点击展开并读回文本：${expanded.result.text}`);

  const stoppedFirst = await stopSession(first);
  assertCleanup(stoppedFirst, "会话 A");
  const afterFirstStop = await client.readiness();
  assert(
    afterFirstStop.status === 200 && afterFirstStop.data.slot_available === true,
    "停止一个会话后应释放名额",
  );
  console.log("[通过] 停止会话 A 后名额释放，临时文件与浏览器进程回收");

  const replacement = await prepareSession(prepareEntry("replacement"));
  assertPrepared(replacement, "会话 C");
  assert(replacement.session_id !== second.session_id, "替换会话标识不应相同");
  const replacementReady = await client.readiness();
  assert(
    replacementReady.status === 200 && replacementReady.data.slot_available === false,
    "停止一个会话并准备替换会话后名额应再次占满",
  );
  const replacementOpen = await action(replacement, { type: "open", path: "/" });
  assert(
    replacementOpen.result.ok,
    `第三个会话打开失败: ${replacementOpen.result.code || replacementOpen.result.detail}`,
  );
  const replacementRead = await action(replacement, {
    type: "read",
    target: { testid: "marker" },
  });
  assert(
    replacementRead.result.ok && replacementRead.result.text.includes("隔离站点标记"),
    "第三个会话读取标记失败",
  );
  console.log(`[通过] 停止一个会话后第三个会话成功准备并打开：${replacement.session_id}`);

  const stoppedSecond = await stopSession(second);
  assertCleanup(stoppedSecond, "会话 B");
  const stoppedReplacement = await stopSession(replacement);
  assertCleanup(stoppedReplacement, "会话 C");
  const readyAgain = await client.readiness();
  assert(
    readyAgain.status === 200 && readyAgain.data.slot_available === true,
    "全部会话结束后名额未释放",
  );
  console.log("[通过] 全部会话停止后名额与临时资源回收");

  const afterActions = await fetchStats(origin);
  assert(afterActions.writes.length === 0, `禁止的写入请求到达测试站: ${afterActions.writes.join(", ")}`);
  assert(afterActions.requests.some((entry) => entry.startsWith("GET /")), "测试站未收到页面请求");
  console.log(`[通过] 测试站请求计数 ${afterActions.total}，写入 0`);
  console.log("[通过] 服务端浏览器运行时自检完成");
}

try {
  await main();
  process.exit(0);
} catch (error) {
  if (activeSessions.size > 0 && client) {
    await stopAllSessions();
  }
  const status = error instanceof HostedExecutorError ? error.status : 0;
  fail(error?.message || String(error), status === 503 ? 2 : 1);
}
