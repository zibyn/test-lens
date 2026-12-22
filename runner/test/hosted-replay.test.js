import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test, { before } from "node:test";

import {
  createIsolatedSession,
  executeHostedAction,
  launchChromium,
  stopSession,
} from "../lib/browser.js";
import { normalizeHostedPolicy } from "../lib/policy.js";

let browser;

before(async (t) => {
  ({ browser } = await launchChromium());
  t.after(() => browser.close());
});

async function startPage(t, html, policyOverrides = {}) {
  const server = createServer((req, res) => {
    if (req.method !== "GET") {
      res.statusCode = 403;
      res.end("blocked");
      return;
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(html);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const policy = normalizeHostedPolicy({
    entry_url: `${origin}/`,
    allowed_origins: [origin],
    ...policyOverrides,
  });
  const session = await createIsolatedSession(browser, policy, { hosted: true });
  t.after(() => stopSession(session));
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  const act = (action) => executeHostedAction(session, policy, usage, action);
  return { origin, policy, session, act };
}

test("stable_locator_after_reorder", async (t) => {
  const { act, session } = await startPage(
    t,
    `<!doctype html>
<html lang="zh-CN"><body>
  <div id="controls">
    <button type="button" data-testid="other"
      onclick="document.body.dataset.clicked='other'">删除</button>
    <button type="button" data-testid="target"
      onclick="document.body.dataset.clicked='target'">展开</button>
    <button type="button" hidden
      onclick="document.body.dataset.clicked='hidden'">展开</button>
  </div>
  <div id="statuses">
    <p data-testid="status-a">正常</p>
    <p data-testid="status-b">异常</p>
  </div>
</body></html>`,
  );
  const opened = await act({ type: "open", path: "/" });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  // Reorder DOM nodes and insert a new control before the target. Stable
  // locators must still resolve the confirmed control, not a positional index.
  await session.page.evaluate(() => {
    const controls = document.getElementById("controls");
    const target = controls.querySelector("[data-testid=target]");
    controls.insertBefore(target, controls.firstChild);
    const inserted = document.createElement("button");
    inserted.type = "button";
    inserted.textContent = "新增";
    inserted.onclick = () => {
      document.body.dataset.clicked = "inserted";
    };
    controls.insertBefore(inserted, target);
    const statuses = document.getElementById("statuses");
    statuses.insertBefore(statuses.lastElementChild, statuses.firstElementChild);
  });

  const clicked = await act({
    type: "click",
    target: { role: "button", name: "展开" },
  });
  assert.equal(clicked.ok, true, JSON.stringify(clicked));
  assert.equal(await session.page.evaluate(() => document.body.dataset.clicked), "target");

  const byTestId = await act({ type: "read", target: { testid: "status-b" } });
  assert.equal(byTestId.ok, true, JSON.stringify(byTestId));
  assert.equal(byTestId.text.trim(), "异常");

  const byRole = await act({
    type: "read",
    target: { role: "button", name: "展开" },
  });
  assert.equal(byRole.ok, true, JSON.stringify(byRole));
  assert.equal(byRole.text.trim(), "展开");
});

test("sensitive_page_blocks_read", async (t) => {
  const { act } = await startPage(
    t,
    `<!doctype html>
<html lang="zh-CN"><body>
  <div id="billing">
    <p data-testid="billing-secret">账单敏感信息 BILLING-SECRET</p>
  </div>
</body></html>`,
    { capture: { region: "#billing", sensitive_page_selectors: ["#billing"] } },
  );
  const opened = await act({ type: "open", path: "/" });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const read = await act({ type: "read", target: { testid: "billing-secret" } });
  assert.equal(read.ok, false, JSON.stringify(read));
  assert.equal(read.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(read.code, "SENSITIVE_PAGE");
  assert.equal(read.text, undefined);
});

test("ambiguous_locator_stops", async (t) => {
  const { act, session } = await startPage(
    t,
    `<!doctype html>
<html lang="zh-CN"><body>
    <button type="button"
      onclick="document.body.dataset.clicked='first'">展开</button>
    <button type="button"
      onclick="document.body.dataset.clicked='second'">展开</button>
    <span data-testid="duplicate">甲</span>
    <span data-testid="duplicate">乙</span>
</body></html>`,
  );
  const opened = await act({ type: "open", path: "/" });
  assert.equal(opened.ok, true, JSON.stringify(opened));

  const click = await act({
    type: "click",
    target: { role: "button", name: "展开" },
  });
  assert.equal(click.ok, false, JSON.stringify(click));
  assert.equal(click.code, "TARGET_AMBIGUOUS");
  assert.equal(
    await session.page.evaluate(() => document.body.dataset.clicked ?? null),
    null,
    "定位不唯一时不得猜测点击任一控件",
  );

  const read = await act({ type: "read", target: { testid: "duplicate" } });
  assert.equal(read.ok, false, JSON.stringify(read));
  assert.equal(read.code, "TARGET_AMBIGUOUS");
  assert.equal(read.text, undefined);
});
