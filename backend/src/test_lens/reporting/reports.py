"""Offline Markdown renderers for the test and analysis reports."""

from __future__ import annotations

import json
import re
from typing import Any

_PARTIAL_NOTICE = "本次为局部范围，结论仅适用于所选行，不能代替全量回归。"
_BACKTICKS = re.compile(r"`+")

_RUN_STATE_LABELS = {
    "QUEUED": "排队中",
    "RUNNING": "运行中",
    "CANCELLING": "取消中",
    "FINISHED": "已结束",
    "CANCELLED": "已取消",
}
_TRIAL_STATE_LABELS = {
    "READY": "待执行",
    "RUNNING": "执行中",
    "DONE": "已完成",
    "CANCELLED": "已取消",
}
_VERDICT_LABELS = {"PASS": "通过", "FAIL": "失败", "UNKNOWN": "未知"}
_DECISION_LABELS = {
    "BLOCKED": "阻断",
    "INCOMPLETE": "不完整",
    "REGRESSION": "回归",
    "FAILED": "失败",
    "CLEAR": "通过",
}
_CHECK_STATUS_LABELS = {
    "PASS": "通过",
    "FAIL": "失败",
    "UNKNOWN": "未知",
    "SCORED": "已评分",
    "UNSCORED": "未评分",
}
_STABILITY_LABELS = {"STABLE": "稳定", "UNSTABLE": "不稳定", "INCOMPLETE": "不完整"}
_REASON_LABELS = {
    "ASSERTION_FAILED": "断言失败",
    "MISSING_FACT": "缺少事实",
    "TARGET_NOT_FOUND": "未找到目标",
    "TARGET_AMBIGUOUS": "目标不唯一",
    "WAIT_TIMEOUT": "等待超时",
    "ACTION_FAILED": "动作失败",
    "TARGET_UNREACHABLE": "目标不可达",
    "INVALID_TYPE": "类型不符",
    "MISSING_RECORD": "缺少记录",
    "NO_SCORE": "无评分",
    "UNKNOWN": "未知原因",
    "AUTHORIZATION_DENIED": "越权被拒",
    "CANCELLED": "已取消",
    "EFFECT_UNKNOWN": "效果未知",
    "ENVIRONMENT_PREPARE_FAILED": "环境准备失败",
    "EXECUTOR_LOST": "执行器失联",
    "LEASE_LOST": "租约丢失",
    "LOGIN_REQUIRED": "需要登录",
    "START_FAILED": "启动失败",
    "DURATION_EXCEEDED": "超过时长限制",
    "SENSITIVE_PAGE": "敏感页面",
}


def _plain(value: Any) -> str:
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def code(value: Any, *, table: bool = False) -> str:
    """Render untrusted data inside a Markdown code span.

    Code spans do not interpret HTML or URLs. Table cells also need literal
    pipes escaped for GFM table parsing.
    """
    text = _plain(value).replace("\r", " ").replace("\n", " ")
    if table:
        text = text.replace("|", "\\|")
    longest = max((len(match.group(0)) for match in _BACKTICKS.finditer(text)), default=0)
    fence = "`" * (longest + 1)
    pad = " " if text.startswith("`") or text.endswith("`") else ""
    return f"{fence}{pad}{text}{pad}{fence}"


def _labeled(labels: dict[str, str], value: Any) -> str:
    text = str(value)
    label = labels.get(text)
    if label is None:
        return code(value)
    return f"{label}（{code(text)}）"


def _reason_label(reason: Any) -> str:
    if isinstance(reason, str) and reason in _REASON_LABELS:
        return f"{_REASON_LABELS[reason]}（{code(reason)}）"
    return code(reason)


def _percent(numerator: int, denominator: int) -> str:
    if denominator == 0:
        return "无数据"
    return f"{numerator / denominator:.1%}（{numerator}/{denominator}）"


def _selection_label(selection: dict[str, Any]) -> str:
    kind = selection.get("kind", "")
    return {
        "all": "all（全量）",
        "selected": "selected（选定行）",
        "failed": "failed（失败项复测）",
    }.get(kind, kind)


def _source_label(source: dict[str, Any]) -> str:
    if source.get("kind") == "imported":
        return f"imported（导入来源 {source.get('source_label')}）"
    return "live（实时执行）"


def _plan_lines(run: dict[str, Any]) -> list[str]:
    plan = run["plan"]
    system = plan["system"]
    build = plan["build"]
    environment = plan.get("environment")
    suite = plan["suite"]
    lines = [
        f"- 被测系统：{code(system['id'])} 名称 {code(system['name'])}",
        f"- 构建版本：{code(build['build'])}（ID {code(build['id'])}，"
        f"commit {code(build.get('commit')) if build.get('commit') else '无'}）",
    ]
    if environment:
        lines.append(
            f"- 运行环境：{code(environment['id'])} 名称 {code(environment['name'])} "
            f"适配器 {code(environment['adapter'])}"
        )
    else:
        lines.append("- 运行环境：无（导入评测）")
    lines.append(
        f"- 测试集：{code(suite['id'])} 版本 {code(suite['version'])} "
        f"名称 {code(suite.get('name', ''))}"
    )
    return lines


def render_test(summary: dict[str, Any], details: dict[str, Any]) -> str:
    run = details["run"]
    totals = summary["totals"]
    selection = run["selection"]
    source = run["source"]
    notice = "" if selection["kind"] == "all" else "。" + _PARTIAL_NOTICE
    lines: list[str] = [
        f"# 测试报告 · {code(summary['run_id'])}",
        "",
        "## 执行清单",
        "",
        f"- 运行 ID：{code(summary['run_id'])}",
        *_plan_lines(run),
        f"- 来源：{code(_source_label(source))}",
        f"- 选择范围：{code(_selection_label(selection))}{notice}",
        f"- 重复数：{code(run['plan']['repeats'])}",
        "- 父运行 ID："
        f"{code(selection['parent_run_id']) if selection.get('parent_run_id') else '无'}",
        f"- 运行状态：{_labeled(_RUN_STATE_LABELS, run['state'])}",
        "",
        "## 统计快照",
        "",
        "| 计划数 | 达标数 | 失败数 | 未知数 | 阻断试验 | 稳定行 | 用例行数 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        "| "
        + " | ".join(
            str(totals[key])
            for key in ("planned", "passed", "failed", "unknown", "blocked", "stable", "rows")
        )
        + " |",
        "",
        f"- 通过占比：{_percent(totals['passed'], totals['planned'])}，"
        f"以计划数为分母，未知 {totals['unknown']} 条不计为通过。",
        f"- 已判定覆盖：{_percent(totals['passed'] + totals['failed'], totals['planned'])}，"
        "仅代表本次运行清单。",
        "",
        "## 试验明细",
        "",
    ]

    for trial in details["trials"]:
        result = trial.get("result")
        verdict = trial.get("verdict")
        verdict_text = _labeled(_VERDICT_LABELS, verdict) if verdict else "未判定"
        lines.append(
            f"### 试验 {code(trial['id'])} · {code(trial['case_id'])} / "
            f"{code(trial['row_id'])} / 第 {code(trial['rep'])} 次 · {verdict_text}"
        )
        lines.append("")
        lines.append(
            f"- 状态：{_labeled(_TRIAL_STATE_LABELS, trial['state'])}；"
            f"原因：{_reason_label(trial.get('reason'))}"
        )
        row = trial.get("row", {})
        values = row.get("values", {})
        if values:
            input_text = "；".join(f"{key} = {code(value)}" for key, value in values.items())
        else:
            input_text = "（空）"
        lines.append(f"- 输入：{input_text}")
        artifact_ids = trial.get("artifact_ids", [])
        lines.append(
            "- 附件 ID：" + ("、".join(code(a) for a in artifact_ids) if artifact_ids else "无")
        )
        if result is None:
            lines.append("- 判定结果：尚未产生")
            lines.append("")
            continue
        checks = result.get("checks", [])
        failed: list[dict[str, Any]] = []
        missing: list[dict[str, Any]] = []
        for check in checks:
            status = check["status"]
            if status == "FAIL":
                failed.append(check)
            elif status == "UNKNOWN":
                missing.append(check)
            if status in ("SCORED", "UNSCORED"):
                continue
            block_text = "；阻断" if check.get("block") else ""
            reason_text = f"；原因 {_reason_label(check['reason'])}" if check.get("reason") else ""
            lines.append(
                f"  - 检查 {code(check['id'])}：{_labeled(_CHECK_STATUS_LABELS, status)}；"
                f"实际 {code(check.get('actual'))}；预期 {code(check.get('expected'))}"
                f"{block_text}{reason_text}"
            )
        for check in checks:
            if check["status"] in ("SCORED", "UNSCORED"):
                status_text = _labeled(_CHECK_STATUS_LABELS, check["status"])
                lines.append(
                    f"  - 评分 {code(check['id'])}：{status_text}；"
                    f"值 {code(check.get('actual'))}"
                    + (f"；原因 {_reason_label(check['reason'])}" if check.get("reason") else "")
                )
        lines.append(
            "- 失败检查：" + ("、".join(code(c["id"]) for c in failed) if failed else "无")
        )
        lines.append(
            "- 缺证检查："
            + (
                "、".join(f"{code(c['id'])}（{_reason_label(c.get('reason'))}）" for c in missing)
                if missing
                else "无"
            )
        )
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def render_analysis(
    summary: dict[str, Any],
    details: dict[str, Any],
    decision: str,
    changes: list[dict[str, Any]] | None = None,
    baseline: dict[str, Any] | None = None,
) -> str:
    run = details["run"]
    totals = summary["totals"]
    selection = run["selection"]
    selection_kind = selection.get("kind", "")
    trials = details["trials"]
    delta_changes = changes or []
    missing_entries: list[tuple[dict[str, Any], list[str]]] = []
    for trial in trials:
        result = trial.get("result") or {}
        missing = [
            f"{code(c['id'])}（{_reason_label(c.get('reason'))}）"
            for c in result.get("checks", [])
            if c["status"] == "UNKNOWN"
        ]
        if missing or trial.get("verdict") == "UNKNOWN":
            missing_entries.append((trial, missing))

    lines: list[str] = [
        f"# 分析报告 · {code(summary['run_id'])}",
        "",
        "## 基准与范围",
        "",
        f"- 本次运行：{code(summary['run_id'])}，选择范围 {code(_selection_label(selection))}，"
        f"来源 {code(_source_label(run['source']))}，重复数 {code(run['plan']['repeats'])}",
        *_plan_lines(run),
    ]
    if baseline is not None:
        lines.append(f"- 基准运行 ID：{code(baseline.get('id'))}")
        lines.append(
            f"- 对比范围：基准状态 {_labeled(_RUN_STATE_LABELS, baseline.get('state'))}，"
            f"基准选择范围 {code(_selection_label(baseline.get('selection', {})))}，"
            f"基准计划数 {code(baseline.get('planned'))}"
        )
    else:
        lines.append("- 基准运行 ID：无")
        lines.append("- 本次封存时未指定基线，仅给出当次事实与结论，不生成版本趋势。")
    not_run: list[str] = []
    if selection_kind != "all":
        not_run.append(_PARTIAL_NOTICE)
    cancelled_trials = [t for t in trials if t.get("state") == "CANCELLED"]
    if cancelled_trials or run["state"] == "CANCELLED":
        not_run.append(
            f"运行被取消：{len(cancelled_trials)} 条试验未执行或未完成，未执行项仍计入分母。"
        )
    if missing_entries:
        not_run.append(
            "存在未验证项："
            + "、".join(
                f"{code(t['case_id'])}/{code(t['row_id'])}#{code(t['rep'])}"
                for t, _ in missing_entries
            )
        )
    if not not_run:
        not_run.append("无；本次为全量运行，清单内试验均已判定。")
    lines.append("- 未运行或未判定部分：")
    for item in not_run:
        lines.append(f"  - {item}")
    lines.append("")

    lines.extend(
        [
            "## 结论",
            "",
            f"- 本次封存结论：{_labeled(_DECISION_LABELS, decision)}",
            "- 基线对比结论：未包含在本次封存报告中；版本对比需显式指定基线后单独读取。",
        ]
    )
    blocking_trials = [t for t in trials if t.get("result") and t["result"].get("blocked")]
    regression_changes = [
        c for c in delta_changes if c["before"] == "STABLE" and c["after"] == "UNSTABLE"
    ]
    improved_changes = [
        c for c in delta_changes if c["after"] == "STABLE" and c["before"] != "STABLE"
    ]
    if decision == "BLOCKED":
        lines.append(f"- 说明：存在 {len(blocking_trials)} 条阻断违规试验。")
    elif decision == "INCOMPLETE":
        lines.append("- 说明：运行被取消、存在未验证项或基准存在未验证项，结论不完整。")
    elif decision == "REGRESSION":
        lines.append(f"- 说明：相比基准存在 {len(regression_changes)} 个退化用例行。")
    elif decision == "FAILED":
        lines.append(f"- 说明：本次仍有 {totals['failed']} 条失败试验（无阻断违规）。")
    else:
        lines.append("- 说明：本次运行清单内的必需检查均已通过。")
    lines.append("")

    lines.extend(["## 差异与变化", ""])
    if baseline is None:
        lines.append("- 无基准，不生成版本趋势。")
    else:
        lines.append("- 退步行：")
        if regression_changes:
            for change in regression_changes:
                lines.append(
                    f"  - {code(change['case_id'])} / {code(change['row_id'])}："
                    f"{_labeled(_STABILITY_LABELS, change['before'])} → "
                    f"{_labeled(_STABILITY_LABELS, change['after'])}"
                )
        else:
            lines.append("  - 无")
        lines.append("- 改善行：")
        if improved_changes:
            for change in improved_changes:
                lines.append(
                    f"  - {code(change['case_id'])} / {code(change['row_id'])}："
                    f"{_labeled(_STABILITY_LABELS, change['before'])} → "
                    f"{_labeled(_STABILITY_LABELS, change['after'])}"
                )
        else:
            lines.append("  - 无")
        other = [
            c for c in delta_changes if c not in regression_changes and c not in improved_changes
        ]
        if other:
            lines.append("- 其他变化行：")
            for change in other:
                lines.append(
                    f"  - {code(change['case_id'])} / {code(change['row_id'])}："
                    f"{_labeled(_STABILITY_LABELS, change['before'])} → "
                    f"{_labeled(_STABILITY_LABELS, change['after'])}"
                )
    lines.append("")

    lines.extend(["## 阻断项", ""])
    if blocking_trials:
        for trial in blocking_trials:
            result = trial["result"]
            blocking_checks = [
                c for c in result.get("checks", []) if c["status"] == "FAIL" and c.get("block")
            ]
            check_text = "、".join(
                f"{code(c['id'])}（实际 {code(c.get('actual'))}，预期 {code(c.get('expected'))}）"
                for c in blocking_checks
            )
            lines.append(
                f"- 试验 {code(trial['id'])}：{code(trial['case_id'])} / {code(trial['row_id'])}"
                f"#{code(trial['rep'])}；阻断检查：{check_text or '未记录明细'}"
            )
    else:
        lines.append("- 无")
    lines.append("")

    lines.extend(["## 缺证项及影响范围", ""])
    if missing_entries:
        for trial, missing in missing_entries:
            lines.append(
                f"- 试验 {code(trial['id'])}：{code(trial['case_id'])} / "
                f"{code(trial['row_id'])}#{code(trial['rep'])}，"
                f"原因 {_reason_label(trial.get('reason'))}；"
                f"缺证检查：{('、'.join(missing)) or '无明细'}"
            )
        affected_rows = sorted({(t["case_id"], t["row_id"]) for t, _ in missing_entries})
        lines.append(
            "- 影响范围："
            + "、".join(f"{code(c)}/{code(r)}" for c, r in affected_rows)
            + " 这些行缺少必要证据，不能判为完全通过。"
        )
    else:
        lines.append("- 无")
    lines.append("")

    lines.extend(
        [
            "## 按用例统计与评分",
            "",
            "| 用例 | 计划 | 通过 | 失败 | 未知 | 阻断 | 稳定行 | 行数 |",
            "| --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )
    for case_id, case_counts in summary.get("by_case", {}).items():
        lines.append(
            "| "
            + code(case_id, table=True)
            + " | "
            + " | ".join(
                str(case_counts[key])
                for key in ("planned", "passed", "failed", "unknown", "blocked", "stable", "rows")
            )
            + " |"
        )
    lines.append("")
    scores = summary.get("scores", [])
    if scores:
        lines.append("| 用例 | 评分检查 | 均值 | 有效数 | 缺失数 | 样本量 |")
        lines.append("| --- | --- | --- | --- | --- | --- |")
        for score in scores:
            mean_text = "无数据" if score["mean"] is None else f"{score['mean']:.4f}"
            lines.append(
                f"| {code(score['case_id'], table=True)} | {code(score['check_id'], table=True)} | "
                f"{mean_text} | {score['count']} | {score['missing']} | "
                f"{score['count'] + score['missing']} |"
            )
        lines.append("")
        lines.append("- 评分项独立统计，不参与硬性通过判定。")
    else:
        lines.append("- 本次运行没有评分检查。")
    lines.append("")

    lines.extend(["## 下一步", ""])
    steps: list[str] = []
    if decision == "BLOCKED":
        rows = sorted({(t["case_id"], t["row_id"]) for t in blocking_trials})
        steps.append(
            "优先修复阻断项涉及的用例行："
            + "、".join(f"{code(c)}/{code(r)}" for c, r in rows)
            + "。"
        )
    if regression_changes:
        steps.append(
            "定位退步行 "
            + "、".join(f"{code(c['case_id'])}/{code(c['row_id'])}" for c in regression_changes)
            + " 并重新对比。"
        )
    if missing_entries:
        steps.append("恢复缺失的观测来源或补跑未验证项，确保缺证项得到明确结论。")
    if totals["failed"] and decision not in ("BLOCKED", "REGRESSION"):
        steps.append("修复失败检查对应的行为后重新运行。")
    if selection_kind != "all":
        steps.append(
            "运行全量范围（selection.kind=all）的完整回归；局部复测或选择性运行的成功"
            "不能代替规定回归。"
        )
    if decision == "CLEAR":
        steps.append(
            "当前范围结论为 CLEAR；CI 仅接受 FINISHED、selection.kind=all 且门禁结论为 CLEAR "
            "的全量运行。"
        )
    if not steps:
        steps.append("保持当前配置并持续回归。")
    for index, step in enumerate(steps, 1):
        lines.append(f"{index}. {step}")
    lines.append("")
    lines.append("- 归因说明：以上仅陈述已观测事实；未经验证的根因属于假设，需要另行确认。")
    return "\n".join(lines).rstrip() + "\n"
