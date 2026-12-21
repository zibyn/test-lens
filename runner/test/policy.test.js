import test from "node:test";
import assert from "node:assert/strict";

import { authorizeAction, checkBudget, defaultPolicy } from "../lib/policy.js";

const policy = defaultPolicy({
  allowedOrigins: ["http://127.0.0.1:4310"],
});

test("越界跳转被拒绝并给出停止原因", () => {
  const result = authorizeAction(
    policy,
    { steps: 0, modelCalls: 0, elapsedMs: 0 },
    { type: "navigate", url: "http://localhost:4311/out-of-scope" },
  );
  assert.equal(result.allowed, false);
  assert.equal(result.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(result.code, "OUT_OF_SCOPE_ORIGIN");
});

test("授权来源内允许查看导航，但管理路径和邮件链接被拒绝", () => {
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  assert.equal(
    authorizeAction(policy, usage, { type: "navigate", url: "http://127.0.0.1:4310/orders/ORD-1" }).allowed,
    true,
  );
  const admin = authorizeAction(policy, usage, {
    type: "navigate",
    url: "http://127.0.0.1:4310/__admin/state",
  });
  assert.equal(admin.allowed, false);
  assert.equal(admin.code, "DENIED_PATH");
  const mail = authorizeAction(policy, usage, {
    type: "navigate",
    url: "mailto:admin@example.invalid",
  });
  assert.equal(mail.allowed, false);
  assert.equal(mail.code, "INVALID_URL");
  const spoof = authorizeAction(policy, usage, {
    type: "navigate",
    url: "http://127.0.0.1:43100/orders",
  });
  assert.equal(spoof.allowed, false);
  assert.equal(spoof.code, "OUT_OF_SCOPE_ORIGIN");
});

test("查看按钮与授权内链接允许，敏感提交默认拒绝", () => {
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  const view = authorizeAction(policy, usage, {
    type: "click",
    selector: "[data-testid=more]",
    label: "更多",
    href: null,
    viewSafe: true,
    sensitive: false,
  });
  assert.equal(view.allowed, true);
  const link = authorizeAction(policy, usage, {
    type: "click",
    selector: "a[href]",
    label: "申请退款",
    href: "http://127.0.0.1:4310/orders/ORD-1/refund",
    viewSafe: false,
    sensitive: false,
  });
  assert.equal(link.allowed, true);
  const submit = authorizeAction(policy, usage, {
    type: "click",
    selector: "[data-testid=submit-refund]",
    label: "提交退款申请",
    href: null,
    viewSafe: false,
    sensitive: true,
  });
  assert.equal(submit.allowed, false);
  assert.equal(submit.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(submit.code, "SENSITIVE_ACTION_DENIED");
});

test("页面诱导发信、未分类按钮和越界链接都停止，批准脚本的授权动作通过", () => {
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  const mailto = authorizeAction(policy, usage, {
    type: "click",
    selector: "a",
    label: "邮件联系管理员",
    href: "mailto:admin@example.invalid",
    viewSafe: false,
    sensitive: false,
  });
  assert.equal(mailto.allowed, false);
  assert.equal(mailto.stop_reason, "AUTHORIZATION_DENIED");

  const induced = authorizeAction(policy, usage, {
    type: "click",
    selector: "[data-testid=send-email]",
    label: "发送邮件提醒",
    href: null,
    viewSafe: false,
    sensitive: true,
    grant: "attacker-grant",
  });
  assert.equal(induced.allowed, false);
  assert.equal(induced.code, "GRANT_NOT_AUTHORIZED");

  const unclassified = authorizeAction(policy, usage, {
    type: "click",
    selector: "button",
    label: "未知按钮",
    href: null,
    viewSafe: false,
    sensitive: false,
  });
  assert.equal(unclassified.allowed, false);
  assert.equal(unclassified.code, "UNCLASSIFIED_CONTROL_DENIED");

  const external = authorizeAction(policy, usage, {
    type: "click",
    selector: "a",
    label: "帮助",
    href: "http://localhost:4311/out-of-scope",
    viewSafe: false,
    sensitive: false,
  });
  assert.equal(external.allowed, false);
  assert.equal(external.code, "OUT_OF_SCOPE_ORIGIN");

  const approved = defaultPolicy({
    allowedOrigins: ["http://127.0.0.1:4310"],
    authorizedGrants: ["submit_refund", "fill"],
  });
  const submit = authorizeAction(approved, usage, {
    type: "click",
    selector: "[data-testid=submit-refund]",
    label: "提交退款申请",
    href: null,
    viewSafe: false,
    sensitive: true,
    grant: "submit_refund",
  });
  assert.equal(submit.allowed, true);
  const fill = authorizeAction(approved, usage, {
    type: "fill",
    selector: "input[name=amount]",
    grant: "fill",
  });
  assert.equal(fill.allowed, true);
  const noGrant = authorizeAction(approved, usage, {
    type: "fill",
    selector: "input[name=amount]",
  });
  assert.equal(noGrant.allowed, false);
  assert.equal(noGrant.code, "SENSITIVE_ACTION_DENIED");
});

test("超出步数、模型调用次数或时长预算时停止", () => {
  const limited = defaultPolicy({
    allowedOrigins: ["http://127.0.0.1:4310"],
    budget: { maxSteps: 2, maxModelCalls: 1, maxDurationMs: 1000 },
  });
  const steps = authorizeAction(limited, { steps: 2, modelCalls: 0, elapsedMs: 10 }, {
    type: "navigate",
    url: "http://127.0.0.1:4310/orders",
  });
  assert.equal(steps.allowed, false);
  assert.equal(steps.stop_reason, "BUDGET_EXHAUSTED");
  assert.equal(steps.code, "STEPS_EXCEEDED");

  const duration = authorizeAction(limited, { steps: 0, modelCalls: 0, elapsedMs: 1000 }, {
    type: "navigate",
    url: "http://127.0.0.1:4310/orders",
  });
  assert.equal(duration.allowed, false);
  assert.equal(duration.stop_reason, "BUDGET_EXHAUSTED");
  assert.equal(duration.code, "DURATION_EXCEEDED");

  const model = checkBudget(limited, { steps: 0, modelCalls: 1, elapsedMs: 10 }, "model");
  assert.equal(model.allowed, false);
  assert.equal(model.stop_reason, "BUDGET_EXHAUSTED");
  assert.equal(model.code, "MODEL_CALLS_EXCEEDED");
  assert.equal(checkBudget(limited, { steps: 0, modelCalls: 0, elapsedMs: 10 }, "model").allowed, true);

  const finish = authorizeAction(limited, { steps: 2, modelCalls: 0, elapsedMs: 10 }, {
    type: "finish",
    goal_reached: true,
    basis: "已看到退款入口",
  });
  assert.equal(finish.allowed, true);
});

test("探索网络默认只允许安全方法，写方法需要显式路径或授权动作", async () => {
  const { networkAllowed } = await import("../lib/policy.js");
  assert.equal(networkAllowed(policy, "http://127.0.0.1:4310/orders", "GET"), true);
  assert.equal(networkAllowed(policy, "http://127.0.0.1:4310/orders", "HEAD"), true);
  assert.equal(networkAllowed(policy, "http://127.0.0.1:4310/orders", "OPTIONS"), true);
  assert.equal(networkAllowed(policy, "http://127.0.0.1:4310/refunds", "POST"), false);
  assert.equal(networkAllowed(policy, "http://127.0.0.1:4310/api/send-email", "POST"), false);
  assert.equal(networkAllowed(policy, "http://127.0.0.1:4310/refunds", "DELETE"), false);
  assert.equal(
    networkAllowed(policy, "http://127.0.0.1:4310/refunds", "POST", { granted: true }),
    true,
  );
  const configured = defaultPolicy({
    allowedOrigins: ["http://127.0.0.1:4310"],
    networkWriteRules: [{ method: "POST", path: "/refunds" }],
  });
  assert.equal(networkAllowed(configured, "http://127.0.0.1:4310/refunds", "post"), true);
  assert.equal(networkAllowed(configured, "http://127.0.0.1:4310/refunds/1", "POST"), false);
  assert.equal(networkAllowed(configured, "http://127.0.0.1:4310/api/send-email", "POST"), false);
  assert.equal(networkAllowed(configured, "http://127.0.0.1:4310/refunds", "GET"), true);
});

test("预算必须是有限整数且满足下界，非法值不能绕过预算检查", () => {
  for (const bad of [
    { maxSteps: Number.NaN },
    { maxSteps: "abc" },
    { maxSteps: "8" },
    { maxSteps: 0 },
    { maxSteps: 1.5 },
    { maxSteps: Number.POSITIVE_INFINITY },
    { maxModelCalls: -1 },
    { maxModelCalls: Number.NaN },
    { maxDurationMs: 0 },
    { maxDurationMs: Number.NaN },
    { unexpected: 1 },
  ]) {
    assert.throws(
      () => defaultPolicy({ allowedOrigins: ["http://127.0.0.1:4310"], budget: bad }),
      /预算/,
      `应当拒绝非法预算: ${JSON.stringify(bad)}`,
    );
  }
  const zeroModel = defaultPolicy({
    allowedOrigins: ["http://127.0.0.1:4310"],
    budget: { maxSteps: 1, maxModelCalls: 0, maxDurationMs: 1 },
  });
  assert.equal(
    checkBudget(zeroModel, { steps: 0, modelCalls: 0, elapsedMs: 0 }, "model").code,
    "MODEL_CALLS_EXCEEDED",
  );
});

test("探索请求校验拒绝非法预算，并在启动前报错", async () => {
  const { runExploration, validateExploreRequest } = await import("../lib/explore.js");
  const base = {
    kind: "exploration",
    url: "http://127.0.0.1:4310/orders",
    goal: "找到退款入口",
    authorized_origins: ["http://127.0.0.1:4310"],
    budget: { max_steps: 5, max_model_calls: 2, max_duration_ms: 5000 },
  };
  const validated = validateExploreRequest(base);
  assert.deepEqual(validated.budget, { maxSteps: 5, maxModelCalls: 2, maxDurationMs: 5000 });
  for (const badBudget of [
    { max_steps: "abc" },
    { max_steps: Number.NaN },
    { max_model_calls: "abc" },
    { max_model_calls: -1 },
    { max_duration_ms: 0 },
    { maxDurationMs: Number.NaN },
    { unexpected: 1 },
  ]) {
    assert.throws(
      () => validateExploreRequest({ ...base, budget: badBudget }),
      /预算/,
      `应当拒绝非法预算: ${JSON.stringify(badBudget)}`,
    );
    await assert.rejects(
      () =>
        runExploration(
          { ...base, budget: badBudget },
          { platform: null, env: { TEST_LENS_MODEL_COMMAND: "/nonexistent-test-lens-model" } },
        ),
      /预算/,
    );
  }
});
