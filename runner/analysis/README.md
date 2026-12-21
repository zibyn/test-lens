# 独立改进建议分析（`runner/analysis/`）

这个目录是项目侧的只读分析入口：读取一次探索记录或一次版本对比的脱敏摘要，调用已配置且授权的模型，生成单独的本地中文分析文件。它不修改 UI、数据库、用例、基线、门禁、已有报告快照或执行器策略，也不会触发写操作或发送 PR 评论。

## 输入

支持 02 / 03 已发布的两种格式，按字段自动识别：

- **探索记录**：`runner/` 本地探索结果（含 `evidence`、`missing_evidence`），或 01 接口返回的探索记录（含 `steps` 证据快照）。
- **版本对比**：`node runner/bin/compare.js --json --output decision.json` 的输出，或比较接口返回的 `comparison` / 门禁结论结构。

分析只读取有限结构化摘要与引用，不读取附件原文；`allowed_refs` 由当前输入构建：

- 探索：`exploration:<exploration_id>:step:<step>`
- 版本对比：`comparison:<run_id 或显式基线 ID>:<baseline|candidate>:<trial_id>:<check_id>`，以及逐行变化 `comparison:<run_id>:delta:<case_id>:<row_id>`

## 使用

```bash
node runner/analysis/bin/analyze.js \
  --input runner/analysis/samples/early-payout.json \
  --output /tmp/early-payout.analysis.json
node runner/analysis/bin/analyze.js --input runner/analysis/samples/normal.json --json
```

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

使用内置 `node --test`，不需要数据库或真实模型（模型 CLI 用本地假命令替代以检查边界）：

- `test_reject_unknown_evidence`：未知/虚构引用被拒绝，不得作为已确认现象。
- `test_missing_model_keeps_decision`：无授权模型时仍输出确定性报告，原始门禁保持不变并标记效果未验证。
- `test_reject_cross_task_reference`：其他任务/运行的证据引用按 `CROSS_TASK_REFERENCE` 拒绝。
- 其余覆盖：大写 `GOAL_REACHED` 正常识别、真人数据结论限制（含同句“建议”绕过的回归用例）、报告内容按数据处理、超过 128 KB 提示词经 stdin 传递、对比 `actual`/`expected` 脱敏截断、探索 `agent` 主张与缺证条目的确定性分类、推测标识、模型输出不合法与超时回退。

## 盲评与复验

```bash
make -C runner/analysis evaluate
```

读取 `samples/manifest.json` 中 `authorized: true` 且 `desensitized: true` 的样例（正常、提前发款、缺证、合法替代路径），逐个调用已授权模型，并在 `runner/analysis/.runs/evaluate/<时间>-<pid>/` 下记录：

- `blind-review.md`：隐藏场景标签的盲评材料，分别展示“只看原始报告/门禁”和“附加建议后的材料”
- `review-sheet.json`：供人工填写有证据支持的建议数、误报、遗漏、正确定位耗时与复测结果
- `answer-key.json`：场景与盲评编号的映射，评分前不应查看
- `evaluation.json`：模型版本、每个样例状态、前后门禁一致性与效果验证状态
- `analyses/`：每个样例的完整分析 JSON

退出码：`0` 表示模型已完成且前后门禁一致（效果仍待独立人工盲评，不宣称准确率），`1` 表示门禁不一致或执行错误，`2` 表示无授权模型或分析未完成——此时明确标记“效果未验证”，不会报告全部通过。
