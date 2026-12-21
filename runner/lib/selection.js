export function validId(value) {
  return typeof value === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value);
}

export function parseSelection(raw, legacy = {}) {
  if ("case_id" in legacy || "row_id" in legacy) {
    if (raw !== undefined) throw new Error("selection 不能与旧版 case_id、row_id 混用");
    raw = { kind: "selected", pairs: [{ case_id: legacy.case_id, row_id: legacy.row_id }] };
  }
  if (raw?.kind === "all" && Object.keys(raw).length === 1) return { kind: "all" };
  if (
    raw?.kind !== "selected" ||
    Object.keys(raw).length !== 2 ||
    !Array.isArray(raw.pairs) ||
    raw.pairs.length < 1 ||
    raw.pairs.length > 1000
  ) {
    throw new Error("selection 必须为 all 或指定 1 到 1000 行的 selected");
  }
  const seen = new Set();
  const pairs = raw.pairs.map((pair) => {
    if (!validId(pair?.case_id) || !validId(pair?.row_id) || Object.keys(pair).length !== 2) {
      throw new Error("selection.pairs 只能包含有效的 case_id 和 row_id");
    }
    const key = `${pair.case_id}/${pair.row_id}`;
    if (seen.has(key)) throw new Error(`selection 包含重复的用例行: ${key}`);
    seen.add(key);
    return { case_id: pair.case_id, row_id: pair.row_id };
  });
  return { kind: "selected", pairs };
}

export async function resolveExternalRows(platform, { suiteId, suiteVersion }, selection) {
  if (!validId(suiteId) || !Number.isSafeInteger(suiteVersion) || suiteVersion < 1) {
    throw new Error("任务版本引用无效");
  }
  const { status, data } = await platform.getSuiteVersion(suiteId, suiteVersion);
  if (status !== 200 || data.id !== suiteId || data.version !== suiteVersion) {
    throw new Error(`找不到任务版本: ${suiteId}@${suiteVersion}`);
  }
  const wanted = selection.kind === "selected"
    ? new Set(selection.pairs.map(({ case_id, row_id }) => `${case_id}/${row_id}`))
    : null;
  const rows = [];
  for (const item of data.spec.cases) {
    for (const row of item.rows) {
      if (wanted && !wanted.delete(`${item.id}/${row.id}`)) continue;
      if (item.steps?.length || !Object.keys(item.sources ?? {}).length) {
        throw new Error(`用例 ${item.id} 未绑定外部事实来源`);
      }
      rows.push({ caseId: item.id, row, sources: item.sources });
    }
  }
  if (wanted?.size) throw new Error(`用例行不存在: ${[...wanted].join(", ")}`);
  if (!rows.length) throw new Error("运行范围为空");
  return rows;
}
