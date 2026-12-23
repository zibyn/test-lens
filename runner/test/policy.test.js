import test from "node:test";
import assert from "node:assert/strict";

import {
  authorizeAction,
  checkBudget,
  defaultPolicy,
  networkAllowed,
  pageAllowed,
  normalizeHostedPolicy,
  validateHostedAction,
  resolvedAddressAllowed,
} from "../lib/policy.js";

const origin = "https://lens.test";
const policy = defaultPolicy({ allowedOrigins: [origin] });

test("越界跳转被拒绝并给出停止原因", () => {
  const result = authorizeAction(
    policy,
    { steps: 0, modelCalls: 0, elapsedMs: 0 },
    { type: "navigate", url: "https://external.test/out-of-scope" },
  );
  assert.equal(result.allowed, false);
  assert.equal(result.stop_reason, "AUTHORIZATION_DENIED");
  assert.equal(result.code, "OUT_OF_SCOPE_ORIGIN");
});

test("授权来源内允许查看导航，但管理路径和邮件链接被拒绝", () => {
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  assert.equal(
    authorizeAction(policy, usage, { type: "navigate", url: `${origin}/systems/test-lens` }).allowed,
    true,
  );
  const admin = authorizeAction(policy, usage, {
    type: "navigate",
    url: `${origin}/__admin/state`,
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
    url: `${origin}.invalid/systems`,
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
    label: "查看被测系统",
    href: `${origin}/systems/test-lens`,
    viewSafe: false,
    sensitive: false,
  });
  assert.equal(link.allowed, true);
  const submit = authorizeAction(policy, usage, {
    type: "click",
    selector: "[data-testid=submit-run]",
    label: "提交运行",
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
    href: "https://external.test/out-of-scope",
    viewSafe: false,
    sensitive: false,
  });
  assert.equal(external.allowed, false);
  assert.equal(external.code, "OUT_OF_SCOPE_ORIGIN");

  const approved = defaultPolicy({
    allowedOrigins: [origin],
    authorizedGrants: ["submit_run", "fill"],
  });
  const submit = authorizeAction(approved, usage, {
    type: "click",
    selector: "[data-testid=submit-run]",
    label: "提交运行",
    href: null,
    viewSafe: false,
    sensitive: true,
    grant: "submit_run",
  });
  assert.equal(submit.allowed, true);
  const fill = authorizeAction(approved, usage, {
    type: "fill",
    selector: "input[name=build]",
    grant: "fill",
  });
  assert.equal(fill.allowed, true);
  const noGrant = authorizeAction(approved, usage, {
    type: "fill",
    selector: "input[name=build]",
  });
  assert.equal(noGrant.allowed, false);
  assert.equal(noGrant.code, "SENSITIVE_ACTION_DENIED");
});

test("超出步数、模型调用次数或时长预算时停止", () => {
  const limited = defaultPolicy({
    allowedOrigins: [origin],
    budget: { maxSteps: 2, maxModelCalls: 1, maxDurationMs: 1000 },
  });
  const steps = authorizeAction(limited, { steps: 2, modelCalls: 0, elapsedMs: 10 }, {
    type: "navigate",
    url: `${origin}/systems`,
  });
  assert.equal(steps.allowed, false);
  assert.equal(steps.stop_reason, "BUDGET_EXHAUSTED");
  assert.equal(steps.code, "STEPS_EXCEEDED");

  const duration = authorizeAction(limited, { steps: 0, modelCalls: 0, elapsedMs: 1000 }, {
    type: "navigate",
    url: `${origin}/systems`,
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
    basis: "已看到被测系统入口",
  });
  assert.equal(finish.allowed, true);
});

test("探索网络默认只允许安全方法，写方法需要显式路径或授权动作", () => {
  const runs = `${origin}/api/v1/runs`;
  assert.equal(networkAllowed(policy, `${origin}/systems`, "GET"), true);
  assert.equal(networkAllowed(policy, `${origin}/systems`, "HEAD"), true);
  assert.equal(networkAllowed(policy, `${origin}/systems`, "OPTIONS"), true);
  assert.equal(networkAllowed(policy, runs, "POST"), false);
  assert.equal(networkAllowed(policy, `${origin}/api/v1/systems`, "POST"), false);
  assert.equal(networkAllowed(policy, runs, "DELETE"), false);
  assert.equal(
    networkAllowed(policy, runs, "POST", { granted: true }),
    true,
  );
  const configured = defaultPolicy({
    allowedOrigins: [origin],
    networkWriteRules: [{ method: "POST", path: "/api/v1/runs" }],
  });
  assert.equal(networkAllowed(configured, runs, "post"), true);
  assert.equal(networkAllowed(configured, `${runs}/1`, "POST"), false);
  assert.equal(networkAllowed(configured, `${origin}/api/v1/systems`, "POST"), false);
  assert.equal(networkAllowed(configured, runs, "GET"), true);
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
      () => defaultPolicy({ allowedOrigins: [origin], budget: bad }),
      /预算/,
      `应当拒绝非法预算: ${JSON.stringify(bad)}`,
    );
  }
  const zeroModel = defaultPolicy({
    allowedOrigins: [origin],
    budget: { maxSteps: 1, maxModelCalls: 0, maxDurationMs: 1 },
  });
  assert.equal(
    checkBudget(zeroModel, { steps: 0, modelCalls: 0, elapsedMs: 0 }, "model").code,
    "MODEL_CALLS_EXCEEDED",
  );
});

test("托管站点策略放行全部网络请求，动作仅接受结构化操作", () => {
  const hosted = normalizeHostedPolicy({
    entry_url: "https://lens.test/self-test",
    allowed_origins: ["https://lens.test"],
    dependency_origins: ["https://static.lens.test"],
  });
  assert.deepEqual(hosted.allowedOrigins, ["https://lens.test", "https://static.lens.test"]);
  assert.deepEqual(hosted.entryUrl, "https://lens.test/self-test");
  assert.equal(hosted.allowAllNetwork, true);
  const usage = { steps: 0, modelCalls: 0, elapsedMs: 0 };
  assert.equal(networkAllowed(hosted, "https://other.test/api/page", "POST"), true);
  assert.equal(networkAllowed(hosted, "http://127.0.0.1:9999/private", "DELETE"), true);
  assert.equal(
    authorizeAction(hosted, usage, { type: "navigate", url: "https://other.test/landed" }).allowed,
    true,
  );
  assert.equal(
    authorizeAction(hosted, usage, {
      type: "click",
      target: "sensitive-write",
      sensitive: true,
      viewSafe: false,
    }).allowed,
    true,
  );
  assert.equal(
    authorizeAction(hosted, usage, {
      type: "click",
      target: "submit",
      sensitive: true,
      viewSafe: false,
    }).allowed,
    true,
  );
  assert.throws(
    () => normalizeHostedPolicy({ entry_url: "file:///etc/passwd" }),
    /授权|http/,
  );
  assert.throws(
    () => normalizeHostedPolicy({
      entry_url: "https://lens.test/",
      allowed_origins: ["https://static.lens.test"],
    }),
    /入口/,
  );

  assert.deepEqual(validateHostedAction({ type: "open", path: "/systems" }), {
    ok: true,
    action: { type: "open", path: "/systems" },
  });
  assert.deepEqual(
    validateHostedAction({ type: "click", target: { role: "button", name: "展开" } }),
    { ok: true, action: { type: "click", target: { role: "button", name: "展开" } } },
  );
  assert.deepEqual(
    validateHostedAction({ type: "read", target: { testid: "status-pg" } }),
    { ok: true, action: { type: "read", target: { testid: "status-pg" } } },
  );
  for (const bad of [
    { type: "navigate", url: "https://lens.test/" },
    { type: "click", target: { selector: "#x" } },
    { type: "click", target: { role: "button", name: "提交" }, grant: "write" },
    { type: "fill", target: { testid: "name" } },
    { type: "submit", target: { testid: "form" } },
    { type: "evaluate", script: "document.cookie" },
    { type: "open", path: "//evil.test/" },
    { type: "open", path: "file:///etc/passwd" },
    { type: "open", path: "/ok\\..\\secret" },
    { type: "click", target: { testid: "../secret" } },
    { type: "read", target: { role: "button", name: "" } },
    { type: "read", target: { testid: "a", role: "button", name: "b" } },
  ]) {
    assert.equal(validateHostedAction(bad).ok, false, JSON.stringify(bad));
  }
});

test("托管站点策略区分站点页面来源与依赖资源来源", () => {
  const hosted = normalizeHostedPolicy({
    entry_url: "https://lens.test/app",
    allowed_origins: ["https://lens.test", "https://workspace.lens.test"],
    dependency_origins: ["https://static.lens.test"],
  });
  assert.deepEqual(hosted.pageOrigins, [
    "https://lens.test",
    "https://workspace.lens.test",
  ]);
  assert.deepEqual(hosted.allowedOrigins, [
    "https://lens.test",
    "https://workspace.lens.test",
    "https://static.lens.test",
  ]);
  assert.equal(pageAllowed(hosted, "https://lens.test/app"), true);
  assert.equal(pageAllowed(hosted, "https://workspace.lens.test/form"), true);
  assert.equal(pageAllowed(hosted, "https://static.lens.test/app.js"), false);
  assert.equal(pageAllowed(hosted, "https://other.test/landing"), false);
  assert.equal(pageAllowed(hosted, "https://lens.test/__admin/state"), false);
  assert.equal(networkAllowed(hosted, "https://static.lens.test/app.js", "POST"), true);
  assert.equal(networkAllowed(hosted, "https://other.test/beacon", "POST"), true);
});

test("托管站点策略的重置与清理钩子必须成对、使用 http/https 且位于授权来源内", () => {
  const base = { entry_url: `${origin}/`, allowed_origins: [origin] };
  const valid = normalizeHostedPolicy({
    ...base,
    reset_url: `${origin}/reset`,
    cleanup_url: `${origin}/cleanup`,
  });
  assert.equal(valid.resetUrl, `${origin}/reset`);
  assert.equal(valid.cleanupUrl, `${origin}/cleanup`);
  const siteHooks = normalizeHostedPolicy({
    ...base,
    allowed_origins: [origin, "https://app.lens.test"],
    reset_url: "https://app.lens.test/reset",
    cleanup_url: "https://app.lens.test/cleanup",
  });
  assert.equal(siteHooks.resetUrl, "https://app.lens.test/reset");
  assert.throws(
    () =>
      normalizeHostedPolicy({
        ...base,
        dependency_origins: ["https://static.lens.test"],
        reset_url: "https://static.lens.test/reset",
        cleanup_url: "https://static.lens.test/cleanup",
      }),
    { message: /重置|清理|钩子/ },
  );
  const none = normalizeHostedPolicy(base);
  assert.equal(none.resetUrl, null);
  assert.equal(none.cleanupUrl, null);
  for (const invalid of [
    { reset_url: `${origin}/reset` },
    { cleanup_url: `${origin}/cleanup` },
    { reset_url: "ftp://lens.test/reset", cleanup_url: `${origin}/cleanup` },
    { reset_url: "http://user:pass@lens.test/reset", cleanup_url: `${origin}/cleanup` },
    { reset_url: `${origin}/reset`, cleanup_url: "https://outside.test/cleanup" },
  ]) {
    assert.throws(() => normalizeHostedPolicy({ ...base, ...invalid }), {
      message: /重置|清理|钩子/,
    });
  }
});

test("实际连接地址拒绝元数据和非法地址，端口由授权来源限定", () => {
  assert.equal(resolvedAddressAllowed("127.0.0.1"), true);
  assert.equal(resolvedAddressAllowed("10.0.0.5"), true);
  assert.equal(resolvedAddressAllowed("172.18.0.4"), true);
  assert.equal(resolvedAddressAllowed("::1"), true);
  assert.equal(resolvedAddressAllowed("169.254.169.254"), false);
  assert.equal(resolvedAddressAllowed("0.0.0.0"), false);
  assert.equal(resolvedAddressAllowed("224.0.0.1"), false);
  assert.equal(resolvedAddressAllowed("fe80::1"), false);
  assert.equal(resolvedAddressAllowed("ff02::1"), false);
  assert.equal(resolvedAddressAllowed("not-an-ip"), false);
  assert.equal(
    networkAllowed(defaultPolicy({ allowedOrigins: ["https://lens.test:8443"] }), "https://lens.test:9443/x"),
    false,
  );
  assert.equal(
    networkAllowed(defaultPolicy({ allowedOrigins: ["https://lens.test:8443"] }), "https://lens.test:8443/x"),
    true,
  );
});

test("托管动作接受填写、按键、扩展定位和重复控件序号", () => {
  const filled = validateHostedAction({ type: "fill", target: { testid: "form-title" }, value: "张三" });
  assert.deepEqual(filled, {
    ok: true,
    action: { type: "fill", target: { testid: "form-title" }, value: "张三" },
  });
  for (const target of [
    { role: "textbox", name: "标题" },
    { label: "标题" },
    { placeholder: "请输入标题" },
    { testid: "form-title", nth: 0 },
  ]) {
    const checked = validateHostedAction({ type: "fill", target, value: "值" });
    assert.equal(checked.ok, true, JSON.stringify(target));
    assert.deepEqual(checked.action.target, target);
  }
  assert.deepEqual(validateHostedAction({ type: "press", key: "Enter" }), {
    ok: true,
    action: { type: "press", key: "Enter" },
  });
  for (const key of ["Tab", "Control+A", "Shift+Tab", "Control+Shift+Enter"]) {
    assert.equal(validateHostedAction({ type: "press", key }).ok, true, key);
  }
  for (const bad of [
    { type: "fill", target: { testid: "form-title" } },
    { type: "fill", target: { testid: "form-title" }, value: "x".repeat(1001) },
    { type: "fill", target: { role: "div", name: "标题" }, value: "x" },
    { type: "fill", target: { label: "" }, value: "x" },
    { type: "fill", target: { testid: "form-title", nth: -1 }, value: "x" },
    { type: "fill", target: { testid: "form-title", nth: 1.5 }, value: "x" },
    { type: "fill", target: { testid: "form-title" }, value: "x", extra: true },
    { type: "press", key: "" },
    { type: "press", key: "Enter and then Tab" },
    { type: "press", key: "x".repeat(40) },
    { type: "press", key: "Enter", target: { testid: "form-title" } },
  ]) {
    assert.equal(validateHostedAction(bad).ok, false, JSON.stringify(bad));
  }
});

test("托管登录身份核验接受省略或为空的独立工作空间字段", () => {
  for (const identity of [
    { account_selector: "#account", account: "alice" },
    {
      account_selector: "#account",
      account: "alice",
      workspace_selector: null,
      workspace: null,
    },
  ]) {
    const hosted = normalizeHostedPolicy({
      entry_url: `${origin}/`,
      allowed_origins: [origin],
      login: { page_paths: ["/login"], identity },
    });
    assert.deepEqual(hosted.login.identity, {
      account_selector: "#account",
      account: "alice",
      workspace_selector: null,
      workspace: null,
    });
  }
  assert.throws(
    () =>
      normalizeHostedPolicy({
        entry_url: `${origin}/`,
        allowed_origins: [origin],
        login: {
          page_paths: ["/login"],
          identity: { account_selector: "#account", account: "alice", workspace: "空间" },
        },
      }),
    /workspace_selector/,
  );
});

test("托管自动登录策略校验凭据引用与表单选择器", () => {
  const base = {
    entry_url: `${origin}/`,
    allowed_origins: [origin],
    login: {
      page_paths: ["/login"],
      allowed_requests: [{ method: "POST", path: "/login" }],
      identity: { account_selector: "#account", account: "alice" },
      auto: {
        credential_ref: "alice",
        username_selector: "#username",
        password_selector: "#password",
        submit_selector: "#submit",
        success_path: "/app",
        timeout_ms: 5000,
      },
    },
  };
  const hosted = normalizeHostedPolicy(base);
  assert.deepEqual(hosted.login.auto, {
    credential_ref: "alice",
    username_selector: "#username",
    password_selector: "#password",
    submit_selector: "#submit",
    success_path: "/app",
    timeout_ms: 5000,
  });
  for (const auto of [
    { ...base.login.auto, credential_ref: "../bad" },
    { ...base.login.auto, username_selector: "" },
    { ...base.login.auto, submit_selector: "   " },
    { ...base.login.auto, success_path: "//evil.test" },
    { ...base.login.auto, timeout_ms: 500 },
    { ...base.login.auto, unknown: true },
  ]) {
    assert.throws(
      () =>
        normalizeHostedPolicy({
          ...base,
          login: { ...base.login, auto },
        }),
    );
  }
});

test("托管动作接受选择、勾选、悬停与等待，并拒绝不合规参数", () => {
  assert.deepEqual(
    validateHostedAction({ type: "select", target: { testid: "city" }, value: "sh" }),
    { ok: true, action: { type: "select", target: { testid: "city" }, value: "sh" } },
  );
  assert.deepEqual(
    validateHostedAction({ type: "select", target: { label: "城市" }, label: "上海" }),
    { ok: true, action: { type: "select", target: { label: "城市" }, label: "上海" } },
  );
  assert.deepEqual(
    validateHostedAction({ type: "check", target: { role: "checkbox", name: "同意" }, checked: true }),
    {
      ok: true,
      action: { type: "check", target: { role: "checkbox", name: "同意" }, checked: true },
    },
  );
  assert.deepEqual(
    validateHostedAction({ type: "hover", target: { role: "menuitem", name: "更多" } }),
    { ok: true, action: { type: "hover", target: { role: "menuitem", name: "更多" } } },
  );
  assert.deepEqual(
    validateHostedAction({ type: "wait", target: { testid: "async-region" } }),
    { ok: true, action: { type: "wait", target: { testid: "async-region" } } },
  );
  assert.deepEqual(validateHostedAction({ type: "wait", path: "/async" }), {
    ok: true,
    action: { type: "wait", path: "/async" },
  });
  for (const bad of [
    { type: "select", target: { testid: "city" } },
    { type: "select", target: { testid: "city" }, value: "" },
    { type: "select", target: { testid: "city" }, label: "  " },
    { type: "select", target: { testid: "city" }, value: "x".repeat(201) },
    { type: "select", target: { testid: "city" }, value: "sh", label: "上海" },
    { type: "select", target: { testid: "city" }, value: "sh", extra: true },
    { type: "select", target: { testid: "city" }, value: "a\u0000b" },
    { type: "select", value: "sh" },
    { type: "check", target: { testid: "agree" } },
    { type: "check", target: { testid: "agree" }, checked: "true" },
    { type: "check", target: { testid: "agree" }, checked: true, extra: true },
    { type: "hover", target: { testid: "menu" }, extra: true },
    { type: "hover" },
    { type: "wait" },
    { type: "wait", target: { testid: "region" }, path: "/async" },
    { type: "wait", path: "async" },
    { type: "wait", path: "//evil.test/" },
    { type: "wait", path: "/ok\\secret" },
    { type: "wait", path: "/" + "a".repeat(2048) },
    { type: "wait", target: { testid: "region" }, extra: true },
  ]) {
    assert.equal(validateHostedAction(bad).ok, false, JSON.stringify(bad));
  }
});
