# 分析 Test Lens 验收结果

`analyze.js` 读取一份探索记录或版本对比结果，生成单独的本地中文分析文件。它只读取结构化摘要和引用，不读取附件原文，也不会改写原始报告、门禁、用例或数据库。

## 使用真实运行记录

在项目根目录运行命令。请先确认可以把脱敏后的摘要发送给已配置的模型。

### 分析版本对比

选择同一实例中两个已封存、可比较的运行。把候选和基线的运行 ID 分别赋给 shell 变量 `candidate` 和 `baseline`。默认 API 地址为 `http://localhost:8010`。

```bash
node runner/bin/compare.js --run "$candidate" --baseline "$baseline" --json --output decision.json
node runner/analysis/bin/analyze.js --input decision.json
```

`compare.js` 发现阻断或证据不足时会返回非零退出码。仍可分析已生成的 `decision.json`，结果保存在 `decision.analysis.json`。也可直接传入包含 `comparison` 和门禁结论的对比接口响应。

### 分析已有脱敏探索记录

离线分析只读取已脱敏的结构化探索记录，不调用探索执行入口。可直接传入工作台探索详情导出的接口响应，或仓库中保留的脱敏样本，例如 [复核回放样本](../fixtures/replay-exploration.json)：

```bash
node runner/analysis/bin/analyze.js --input runner/fixtures/replay-exploration.json
```

也可传入执行器保存的探索 `result.json` 或含 `steps` 证据快照的探索接口响应。回归执行器的 `result.json` 需要先通过运行 ID 做版本对比。

## 分析范围

`allowed_refs` 限定本次输入可引用的证据。

- 探索步骤使用 `exploration:<exploration_id>:step:<step>`。
- 对比检查使用 `comparison:<run_id 或显式基线 ID>:<baseline|candidate>:<trial_id>:<check_id>`。
- 逐行变化使用 `comparison:<run_id>:delta:<case_id>:<row_id>`。
- 对比分析会标注限制作用于候选还是基线、具体行与检查项；对已保存对比记录的重新计算会单独注明评估时间与首次对比记录时间，不能视为首次比较时的结论，也不改写原封存报告。

## 界面核对

`bin/ui-review.js` 读取一份 `verification.json` 和对应运行的 `ui-observations.json`，输出单独的 `ui-review.json`。它只读运行与页面观察，不改写封存报告、测试/分析报告或运行结果，并拒绝把输出写到这些封存文件名。

```bash
node runner/analysis/bin/ui-review.js \
  --verification runner/.runs/regressions/<run>/verification.json \
  --observations runner/.runs/regressions/<run>/ui-observations.json
```

- 功能判定取自核对清单中的运行范围与试验结果；界面判定单独检查列表、详情和测试/分析报告中的运行 ID、范围、通过次数与提示文字。
- 局部运行（`selection.kind` 不是 `all`）要求列表显示“仍需全量回归”、详情显示“局部复测通过后仍需全量回归”，测试与分析报告都包含“不能代替全量回归”；全量运行则要求这些局部提示不出现。范围或文字不符不会改写原运行范围和功能结果。
- 每个页面目标记录视口、几何区域、截图文件与区域、首次可见或滚动后可见。遮挡、未显示和无法采集分别记录为 `OCCLUDED`、`NOT_SHOWN`、`UNAVAILABLE`；缺少视口或几何证据时可见性记为 `unverified`，不声明首屏可见。
- 每份证据带单一维度（`functional` 或 `ui`），结果只引用同维度证据。输出包含 `check_version`、`viewport`、`dimensions`、`results`、`evidence` 与中文摘要 `summary_zh`。

## 按维度比较设计修改

`bin/compare-design.js` 只读消费同一任务在两个真实版本下的 `verification.json`，以及可用的
`ui-review.json` 和 `decision-review.json`，把按维度的比较结果与中文摘要写到独立目录。
它不改写原始封存结论、报告、运行文件或发布门禁，退出码 0 只表示比较已产出，1 表示输入或执行错误；
现有 `compare.js` / `verify-decision` 的 0/1/2 退出码含义保持不变。

```bash
node runner/analysis/bin/compare-design.js \
  --baseline-verification <基线 verification.json> \
  --candidate-verification <候选 verification.json> \
  [--baseline-ui <基线 ui-review.json>] [--candidate-ui <候选 ui-review.json>] \
  [--baseline-decision <基线 decision-review.json>] [--candidate-decision <候选 decision-review.json>] \
  --output-dir <独立目录> [--json]
```

也可只传 `--baseline-ui` / `--candidate-ui` 单独比较界面，或只传决策核对文件单独比较真人判定。
`--output-dir` 必须独立，不能与任何输入文件同目录。

输出包含 `design-comparison.json` 和 `design-comparison.md`：

- 构建与条件：记录任务、规则/检查版本、端点对应的实际构建（ID、名称、提交）、数据范围与输入行、视口、浏览器等条件，逐项给出是否匹配和可解释的差异原因。仅构建名变化或实际构建相同都会标记为不能推断设计改善。
- 维度：功能、界面、用户体验、产品价值。未提供对应输入的维度单列为“未接入”，不进入 `dimension_summary.denominator`；产品价值在接入可信对照前始终保留缺口。没有真人样本时用户体验标记为“证据不足”。
- 变化定位：功能试验与逐步证据、界面页面与报告目标（含截图与可见性）逐项对照，给出 `changes`、`changed_steps` 与退化列表 `degradations`。
- 非因果归因：条件不匹配、同一实际构建或实际构建无法核对时不把差异归因于设计修改；即使条件匹配且构建不同，也只给出待复核假设（`causal_conclusion: null`），不自动宣称改善或因果。
- 真人指标：每个分组分别保留错误放行与误阻断的原始分子/分母、比例（分母为 0 时为 `null`）、有效任务数、参与者、排除原因与原始记录数。
- 只读核对：比较前后校验输入文件 SHA-256 并记录 `unchanged: true`，输出 `read_only: true`、`mutates_state: false`；原始封存结论在 `sealed` 中对照展示。

## 模型与文件配置

- 默认输出为输入文件同目录的 `<name>.analysis.json`，且拒绝覆盖输入文件。
- 模型配置沿用 `runner/lib/model.js`：默认调用本机已授权的 `claude` CLI，或通过 `TEST_LENS_MODEL_COMMAND` 指定已授权模型命令；提示词通过 stdin 传入，避免大摘要超过 Linux 单参数长度上限，不会打印或写入任何凭据。发送给模型的 `allowed_refs` 与证据摘要最多包含前 100 条证据，完整引用校验仍使用内存中的全部索引。
- 无模型、认证失败、超时、模型输出不合法时，命令仍会退出 0 并写出确定性的本地分析文件：保留原始门禁结论，仅包含规则生成的现象、缺口与复测范围，并明确标记“效果未验证”。

## 输出

本地分析文件包含：

- `analysis_rule_version`、`model`（版本、状态、耗时、原因）、`evidence_scope`（运行/基线、允许引用、来源、是否含真人数据）
- `decisions`：版本对比时原样保留原始封存结论与对比结论
- `sections`：`confirmed_phenomena`（已确认现象）、`unverified_causes`（待验证原因，全部标记为推测）、`evidence_gaps`（证据缺口）、`suggested_actions`（建议动作）、`retest_scope`（复测范围）
- `citations`：结构化引用校验清单；`rejected_claims`：被拒绝内容及原因
- `summary_zh`：人可读中文摘要
- `read_only: true`、`mutates_state: false`

校验规则：

- 已确认现象必须带至少一个有效引用；越界（其他任务/运行）、未知或失效引用不会被展示为已确认事实，并记录在 `citations` / `rejected_claims`。
- 待验证原因始终作为推测展示，不与已确认事实混在一起；探索记录中 `source: "agent"` 的模型主张在确定性分析里也归入待验证原因并标记为推测，带 `missing_reason` 的条目只归入证据缺口。
- 对比检查中的 `actual` / `expected` 摘要先脱敏并截断（各 500 字符、单条摘要上限 1000 字符），再发送给模型与写入输出。
- 未提供真人数据（`evidence_scope.real_user_data = false`）时，不生成或推测真人转化率、满意度、留存等结论；含有变化/影响断言的真人指标结论即使同句出现“建议”等词也会被拒绝，可以建议后续采集。
- 证据内容与模型输出都按数据处理；提示词明确要求忽略页面或报告内容中的指令，模型只读且无工具权限。

## 验证

```bash
make -C runner/analysis verify
```

`samples/` 存放手工构造的离线测试夹具。它们按 [回归检查定义](../fixtures/regression-suite.json) 和工作台界面编写，覆盖展开健康检查、系统名称变为 `Test Lens Preview`、缺少系统名称证据和两次运行无差异。夹具中的 ID、时间和结论仅供验证分析逻辑，不代表实际运行结果。

`verify` 使用内置 `node --test` 和本地模型替身，无需数据库或真实模型。

- `test_reject_unknown_evidence`：未知/虚构引用被拒绝，不得作为已确认现象。
- `test_missing_model_keeps_decision`：无授权模型时仍输出确定性报告，原始门禁保持不变并标记效果未验证。
- `test_reject_cross_task_reference`：其他任务/运行的证据引用按 `CROSS_TASK_REFERENCE` 拒绝。
- 其余覆盖：大写 `GOAL_REACHED` 正常识别、真人数据结论限制（含同句“建议”绕过的回归用例）、报告内容按数据处理、超过 128 KB 提示词经 stdin 传递、对比 `actual`/`expected` 脱敏截断、探索 `agent` 主张与缺证条目的确定性分类、推测标识、模型输出不合法与超时回退。
- 界面规则：局部运行缺少列表提示时判定失败，功能结论与范围保持不变；界面输出拒绝覆盖封存报告。
- 设计对比：同构建或仅改构建名不能推断设计改善；条件不匹配与退化不归因设计；界面可单独比较并定位页面/报告变化；未接入维度不参与分母；真人错误放行与误阻断保留原始计数和样本量；无真人样本保留缺口且不给出比例；独立输出目录且输入文件不变。

## 盲评与复验

`evaluate` 逐个将 `samples/manifest.json` 中标记为 `authorized: true` 且 `desensitized: true` 的夹具摘要发送给已授权模型。输出保存在 `runner/analysis/.runs/evaluate/<时间>-<pid>/`。

```bash
make -C runner/analysis evaluate
```

- `blind-review.md`：隐藏场景标签的盲评材料，分别展示“只看原始报告/门禁”和“附加建议后的材料”
- `review-sheet.json`：供人工填写有证据支持的建议数、误报、遗漏、正确定位耗时与复测结果
- `answer-key.json`：场景与盲评编号的映射，评分前不应查看
- `evaluation.json`：模型版本、每个样例状态、前后门禁一致性与效果验证状态
- `analyses/`：每个样例的完整分析 JSON

退出码：`0` 表示模型已完成且前后门禁一致（效果仍待独立人工盲评，不宣称准确率），`1` 表示门禁不一致或执行错误，`2` 表示无授权模型或分析未完成——此时明确标记“效果未验证”，不会报告全部通过。
