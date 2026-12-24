# 核对真人对运行范围的理解

这里是一次本地真人核查的任务单、匿名作答格式与离线判定规则。它复用同次自测的 `verification.json`，不修改运行、报告或门禁，也不把这些统计写回平台。

## 任务单与参与者可见信息

[任务单](task-sheet.json)只放参与者可见的目标、同意说明、分组和作答项。参与者只查看隔离实例的真实运行界面，或主持人提供的脱敏静态截图，分为 `static_screenshot`（静态截图）和 `hands_on`（实操）两组。

主持人另持一份冻结策略文件，提前固定运行 ID、基线（如有）和本策略下的门禁要求（预期决定与必须提到的依据要点）。它不向参与者展示，也不写入任务单。冻结策略结构见[记录格式](record-format.json)。

参与者作答分别记录决定、依据、下一步、协助与信心；允许放弃或记为无法判断。只记录首次独立尝试，不采集姓名、账号、凭据、录像或原始输入流。

## 本地流程

1. 主持人复制并填写冻结策略，固定目标 `run_id`、`baseline_run_id` 和门禁要求。
2. 参与者在隔离自测界面或静态截图上完成任务单，主持人导入匿名作答（JSON 数组或逐行 JSONL）。
3. 运行离线判定，写出 `decision-review.json`：

```bash
node selftest/research/review.mjs \
  --verification runner/.runs/regressions/<运行目录>/verification.json \
  --policy <主持人冻结策略.json> \
  --answers <匿名作答.jsonl> \
  --output decision-review.json
```

没有作答时省略 `--answers` 或传入空文件，输出会显示 `review_status: "unverified"`，所有比例为 `null`，不会出现 `0%` 或“通过”。

## 判定口径

- 按参与者、任务和版本只计首次独立尝试。局部通过或按冻结策略不得放行的任务中，判断“可发布”计入错误放行；有效分母是这些策略不得放行的有效任务数。
- 真实可放行却拒绝放行计入误阻断，单独使用可放行任务作分母，避免一律拒绝被当成改善。
- 决定正确但依据未覆盖全部冻结要点时，记为 `correct_insufficient_rationale`，单独保留，不混入错误放行或误阻断。
- 无回答、技术中断、求助、放弃、无法判断、重复尝试、未同意、非本任务、作答缺项和不合法记录分别列入排除原因，不进入有效分母；记录仍保留原始字段供复核。
- 冻结运行或基线不在 `verification.json` 中，或冻结策略缺少门禁要求时，输出缺证并停止计分。
- 分组保留 `static_screenshot` 与 `hands_on` 各自的分子、分母、排除原因与有效人数；输出同时保留匿名逐条作答摘要，额外字段不会复制。
- 标明 `synthetic: true` 或 `source: "synthetic"` 的合成输入只用于规则测试，导入时忽略并单独计数，绝不进入真人统计。测试夹具也只存在于本地测试文件。

## 当前验证状态

本仓库尚未取得真实参与者样本，因此真实运行的无样本输出为 `unverified`。规则由 `selftest/research/decisions.test.mjs` 中的合成输入验证；若之后取得真实样本，应另附脱敏复核记录，并确保由参与者本人完成，不用脚本代替作答。

## 首次使用者两条路径任务单

[first-user/task-sheet.json](first-user/task-sheet.json) 与[参与者版任务单](first-user/task-sheet.md)复用同一组 `decision-task-sheet` 与匿名记录格式，观察首次使用者的入口选择、手抄编号次数、是否把局部通过误判为可发布，以及能否说出甲的退化与丁的证据缺口。主持人冻结策略与记录口径见[首次使用者报告](first-user/report.md)。`decisions.mjs` 以白名单保留 `entry_choice` 与 `manual_copy_count`，不复制姓名、账号或其他额外字段；没有真实参与者时 `review_status` 为 `unverified`，所有比例为 `null`，不填写通过率。

两条路径的工程验收（自动化与连接 Chrome 的隔离走查）见[工作台两条路径验收记录](workbench-acceptance.md)，不与真人理解混记。
