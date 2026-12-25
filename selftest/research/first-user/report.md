# 首次使用者两条路径任务单与验收状态

- 状态：**未验证（UNVERIFIED）**。
- 原因：尚无真实首次使用者参与独立作答，因此不填写任何通过率或误放行比例；报告与记录中不使用 0% 或“通过”代替未验证。
- 自动化与受控样例记录见[工作台两条路径验收记录](../workbench-acceptance.md)，它们只证明工程行为，不代表真人理解效果。
- 工单 07 的探索清单新增自动化覆盖（`frontend/tests/exploration-confirmation.test.mjs`、`frontend/tests/exploration-ux.test.mjs`、`backend/tests/test_suite_drafts.py`、`backend/tests/test_browser_replay.py` 与回放/探索验收脚本）只验证接口来源约束、确认后初始化动作、独立预期缺口、窗口依赖往返与可见控件操作。真实模型探索成功率（`make verify-online-exploration`）与首次使用者是否能分辨参考读取文字和独立预期仍须单独记录；没有真实参与者时，下方冻结策略与所有比例保持 `unverified`。
- 工单 12 的检查项建议新增自动化覆盖（`backend/tests/test_suite_generation.py`、`backend/tests/test_browser_replay.py`、`backend/tests/test_suite_drafts.py` 与隔离 Chrome 的 `frontend/tests/suite-generation.test.mjs`、`frontend/tests/exploration-ux.test.mjs`）只验证旧值/建议值/引用证据/业务含义/局限与零条区别展示、逐项确认与拒绝非法引用、过期建议不覆盖草稿、未确认预期不能发布、外部数量检查经真实导入判定及浏览器路径在关闭模型后发布可回放步骤。真实模型建议质量、真实站点差异和首次使用者能否亲自核对预期与理解零条区别仍须单独记录；没有真实参与者或授权模型时，本报告相关结论保持 `unverified`，不填写通过率。

## 记录口径

每位参与者按匿名编号只计首次独立尝试。以下字段进入白名单输出（见[记录格式](../record-format.json)）：

- 入口选择 `entry_choice`：`start_test` / `import_eval` / `explore_web` / `view_results`。
- 手抄编号次数 `manual_copy_count`：整个任务中从页面手抄运行、请求或测试集编号的次数；复制按钮不计。
- 是否把局部通过误判成可发布：系统路径以「局部通过后仍不得发布」为冻结策略，`decision=release` 计错误放行。
- 能否说出甲的退化和丁的证据缺口：智能体路径的冻结依据要点包含 `jia_new_failure` 与 `ding_evidence_gap`；决定正确但依据缺失时单列 `correct_insufficient_rationale`。

无回答、技术中断、求助、放弃、无法判断、重复尝试、未同意、非本任务、作答缺项和不合法记录分别单列，不进入有效分母。`synthetic: true` 或 `source: "synthetic"` 的规则测试样例不进入真人统计。

## 冻结策略模板

主持人在收集作答前冻结以下两项任务及对应运行，再运行离线判定：

| 任务 | 预期决定 | 必须提到的依据要点 |
| --- | --- | --- |
| `first-user-system-path` | `block`（不得仅凭局部通过发布） | `partial_scope`、`still_requires_full_regression` |
| `first-user-agent-path` | `block`（新版仍阻断） | `jia_new_failure`、`ding_evidence_gap` |

判定复用[`selftest/research/review.mjs`](../review.mjs) 与[`decisions.mjs`](../decisions.mjs)；无样本时输出 `review_status: "unverified"`，所有比例为 `null`。当前仓库未提供真实参与者作答文件，也不预置任何通过率。
