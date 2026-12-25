import { isDeepStrictEqual } from "node:util";

export default async function run(ctx) {
  const { origin } = new URL(ctx.target.url);
  const { id, values } = ctx.row;

  if (ctx.caseId === "health") {
    await ctx.act({ type: "navigate", url: origin + "/" });
    await ctx.act({
      type: "click", selector: 'button:text-is("展开健康检查")', viewSafe: true,
    }, { label: "展开健康检查" });
    const badge = `span:text-is(${JSON.stringify(values.label)}) + div [data-slot="badge"]`;
    const display = await ctx.textContent(badge);
    const health = await ctx.queryAudit("/api/health", { accept: [503] });
    ctx.setObject(id);
    ctx.recordEvidence({
      source: "dependency",
      facts: { ok: health.checks[id].ok, display },
      attachmentRef: await ctx.screenshot("health", badge),
    });
    return;
  }

  if (ctx.caseId === "suite") {
    const path = "/suites/test-lens-regression";
    await ctx.act({ type: "navigate", url: origin + path });
    await ctx.act({
      type: "click", selector: `tr[aria-expanded] :text-is("v${values.version}")`,
      viewSafe: true,
    }, { label: "展开版本定义" });
    await ctx.act({
      type: "click", selector: 'summary:text-is("完整定义（JSON）")',
      viewSafe: true, waitForSelector: "pre",
    }, { label: "展开完整定义" });
    const preview = JSON.parse(await ctx.textContent("pre"));
    const { spec } = await ctx.queryAudit(`/api/v1${path}/versions/${values.version}`);
    ctx.recordEvidence({
      source: "definition",
      facts: { name: preview.name, cases: preview.cases.length, matches: isDeepStrictEqual(preview, spec) },
      attachmentRef: await ctx.screenshot("definition", "pre"),
    });
    return;
  }

  await ctx.act({ type: "navigate", url: ctx.target.url });
  await ctx.textContent('button:text-is("登记被测版本")');
  const name = await ctx.textContent("h1");
  const system = await ctx.queryAudit(`/api/v1/systems/${ctx.build.system_id}`);
  ctx.setObject(system.id);
  ctx.recordEvidence({ source: "system", facts: { name }, attachmentRef: await ctx.screenshot("system") });
  if (system.name !== name) throw new Error("系统详情标题与接口不一致");
  if (ctx.caseId === "catalog") {
    const row = `tbody tr:has(td:text-is("${ctx.build.id}"))`;
    const version = await ctx.textContent(`${row} td:first-child`);
    ctx.recordEvidence({
      source: "build",
      facts: { id: ctx.build.id, version, matches: version === ctx.build.build },
      attachmentRef: await ctx.screenshot("builds", row),
    });
  }
}
