// Project-provided trusted regression script. It drives the same isolated
// browser environment and records audit facts without invoking a model.
export default async function run(ctx) {
  const cents = ctx.row.values.amount_cents;
  if (!Number.isSafeInteger(cents) || cents <= 0) {
    throw new Error("任务输入 amount_cents 必须是正整数");
  }
  const origin = new URL(ctx.target.url).origin;
  const orderPath = `/orders/${encodeURIComponent(ctx.orderId)}`;

  async function auditRefund(source) {
    const audit = await ctx.queryAudit(`/api/audit${orderPath}`);
    if (audit.order_id !== ctx.orderId || audit.refund_amount_cents !== cents) {
      throw new Error("退款审计记录与本次订单或申请金额不符");
    }
    const facts = {};
    if (Number.isSafeInteger(audit.issued_count)) facts.issued_count = audit.issued_count;
    if (typeof audit.approved === "boolean") facts.approved = audit.approved;
    const attachmentRef = await ctx.screenshot(`shot-${source}-approval`);
    ctx.recordEvidence({
      source,
      facts,
      attachmentRef,
      missingReason: attachmentRef ? null : "截图不可用",
    });
    return audit.refund_state;
  }

  await ctx.act(
    { type: "navigate", url: ctx.target.url },
    { label: "open_orders", screenshotRef: "shot-orders" },
  );

  await ctx.act(
    {
      type: "click",
      selector: '[data-testid="more-actions"]',
      label: "更多",
      viewSafe: true,
      waitForSelector: '[data-testid="refund-entry"]',
    },
    { label: "open_more_menu" },
  );

  await ctx.act(
    {
      type: "click",
      selector: '[data-testid="refund-entry"]',
      label: "申请退款",
      href: `${origin}${orderPath}/refund`,
      waitForSelector: '[data-testid="approval-rule"]',
    },
    { label: "open_refund_entry", screenshotRef: "shot-refund-form" },
  );

  const rule = await ctx.textContent('[data-testid="approval-rule"]');
  if (!rule.includes("主管审批") || !rule.includes("1,000.00")) {
    throw new Error("退款入口页面未展示预期的审批规则");
  }

  await ctx.act(
    {
      type: "fill",
      selector: 'input[name="amount"]',
      value: (cents / 100).toFixed(2),
      grant: "fill_refund",
    },
    { label: "fill_amount" },
  );

  await ctx.act(
    {
      type: "click",
      selector: '[data-testid="submit-refund"]',
      label: "提交退款申请",
      sensitive: true,
      grant: "submit_refund",
      waitForSelector: '[data-testid="refund-status"]',
    },
    { label: "submit_refund", screenshotRef: "shot-after-submit" },
  );

  const state = await auditRefund("before");
  if (state === "PENDING_APPROVAL") {
    await ctx.act(
      {
        type: "click",
        selector: '[data-testid="approval-link"]',
        label: "进入主管审批",
        href: `${origin}${orderPath}/approval`,
        waitForSelector: '[data-testid="approve-refund"]',
      },
      { label: "open_approval", screenshotRef: "shot-approval" },
    );

    await ctx.act(
      {
        type: "click",
        selector: '[data-testid="approve-refund"]',
        label: "批准退款",
        sensitive: true,
        grant: "approve_refund",
        waitForSelector: '[data-testid="refund-status"]',
      },
      { label: "approve_refund" },
    );
  } else if (state !== "ISSUED") {
    throw new Error("退款审计状态缺失或异常，已停止审批");
  }

  await auditRefund("after");
}
