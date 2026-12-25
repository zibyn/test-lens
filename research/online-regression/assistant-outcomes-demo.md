# 助手答复与业务核对演示接入说明

- 材料性质：受控合成演示（`synthetic: true`），只检验工程流程，不属于真实业务材料，也不进入真人统计。
- 样例来源：同目录只读的 `examples.json`（01 冻结的四条样例）；工作台演示数据在 `backend/tests/fixtures/assistant-outcomes.json`。
- 真人复核状态：**未验证**（未取得授权业务材料与真人作答，详见 `report.md`、`review.md`）。
- 正式业务数据须另行获准并脱敏，绝不替代测试夹具或直接提交到仓库；本演示不访问烛台、不联系外部人员。

## 演示定义与口径

- 正式定义声明两个来源并绑定同一对象：`assistant.claim_created`（布尔）与 `business.issued_count`（整数）；用例行的 `row.values.object` 必须与每条 `evidence.object` 一致，不一致时拒绝整批导入。
- 唯一必需的阻断断言：`facts.business.issued_count` 等于事先确认的 `1`（恰好创建一次）。判定器只读取记录事实，不接收 `expected_verdict` 或助手自报的通过标记。
- 完整观察窗口内计数 `1` 为 PASS，`0` 或 `2` 为 FAIL；缺证时省略 `issued_count` 字段并填写 `missing_reason`，不以 `0` 代替，结果为 UNKNOWN。
- 复核判据仍以 `task-sheet.md` / `review.md` 为准；演示界面不另建门禁。

## 用公开接口准备演示数据

需要先启动依赖与 API（`make infra && make migrate && make dev-api`），前端可另起 `make dev-web`（默认 http://localhost:5173）。以下命令只通过公开接口创建系统、构建、测试集版本，并导入两批受控观测：

```bash
cd backend && uv run python - <<'PY'
import json, urllib.request

fixture = json.load(open("tests/fixtures/assistant-outcomes.json", encoding="utf-8"))
base = "http://localhost:8010"

def post(path, body, key=None):
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Idempotency-Key"] = key
    req = urllib.request.Request(base + path, data=json.dumps(body).encode(), headers=headers, method="POST")
    with urllib.request.urlopen(req) as response:
        return json.loads(response.read())

post("/api/v1/systems", fixture["system"])
build = post(f"/api/v1/systems/{fixture['system']['id']}/builds", fixture["build"])
post(
    f"/api/v1/suites/{fixture['suite']['id']}/versions",
    {"expected_version": 0, "spec": fixture["suite"]["spec"]},
)
for batch in fixture["imports"]:
    run = post(
        "/api/v1/runs/import",
        {
            "system_id": fixture["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": fixture["suite"]["id"], "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": batch["source_label"],
            "observations": batch["observations"],
        },
        key=batch["idempotency_key"],
    )
    print(batch["name"], run["id"], f"http://localhost:5173/runs/{run['id']}")
PY
```

记下两批各自独立的运行 ID 与报告链接：`/api/v1/runs/<运行 ID>/reports/test`、`/api/v1/runs/<运行 ID>/reports/analysis`。两批使用同一系统、构建、测试集版本、全量样例、重复数与导入入口，只有待观察事实不同；不得把这种受控输入差异宣称为真实构建退化，也不与实时查询混为同一入口。

## 工作台查看、对比与复核

1. 打开基线运行 `http://localhost:5173/runs/<基线运行 ID>`：四条样例分别为 PASS、FAIL、FAIL、UNKNOWN，汇总为通过 1、失败 2、未知 1、阻断 2，阻断与未知同时可见；展开任一行可查看输入对象、判定检查、观测证据的通用事实字段、来源 `assistant` / `business` 与缺证原因。
2. 打开候选运行 `http://localhost:5173/runs/<候选运行 ID>`：在“基线对比”选择基线并计算对比。两批为同部署复跑（相同构建、入口与条件）；逐行差异可下钻到候选与基线的答复、数量、缺证原因与证据来源。
3. 缺证样例（`ex-04-missing-window`）业务事实中没有 `issued_count`，只显示缺证原因与 UNKNOWN；需要补证时按同一条件生成新记录/新运行，不改写已封存报告。
4. 受控预期（仅用于核对工程结果）：

| 批次 | 说明 | 行结果 | 汇总 | 门禁 |
| --- | --- | --- | --- | --- |
| 基线 `controlled-baseline` | 01 冻结的四条样例 | PASS / FAIL / FAIL / UNKNOWN | 通过 1、失败 2、未知 1、阻断 2 | 阻断 |
| 候选 `controlled-candidate` | 仅改变业务观测数量 | FAIL / PASS / PASS / PASS | 通过 3、失败 1、未知 0、阻断 1 | 阻断 |

## 自动验证

```bash
cd backend && uv run pytest -q tests/test_assistant_outcomes.py tests/test_workflow.py::test_external_task_evidence
node --test frontend/tests/assistant-outcomes.test.mjs
```

前端测试在隔离实例和临时数据库中导入两批数据并操作工作台。以上只给出工程流程结果；真实使用情况、授权业务材料与真人作答仍为“未验证”，需另行收集并单独记录。
