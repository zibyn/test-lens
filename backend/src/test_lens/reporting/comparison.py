"""Baseline comparison and row-level stability deltas."""

from __future__ import annotations

import json
from collections.abc import Collection, Sequence
from typing import Any

from test_lens.evaluation.results import evaluate, row_summaries
from test_lens.shared.errors import CompileError


def compare_items(
    current_items: Sequence[dict[str, Any]],
    baseline_items: Sequence[dict[str, Any]],
) -> list[dict[str, Any]]:
    before = row_summaries(baseline_items)
    after = row_summaries(current_items)
    if before.keys() != after.keys():
        raise CompileError(
            "BASIS_MISMATCH",
            "对照运行与本次运行的样例范围不一致",
            "basis_run_id",
        )
    changes: list[dict[str, Any]] = []
    for key in sorted(after):
        old, new = before[key], after[key]
        if old == new:
            continue
        changes.append(
            {
                "case_id": key[0],
                "row_id": key[1],
                "before": old["stability"],
                "after": new["stability"],
                "before_counts": {
                    "planned": old["planned"],
                    "passed": old["passed"],
                    "failed": old["failed"],
                    "unknown": old["unknown"],
                },
                "after_counts": {
                    "planned": new["planned"],
                    "passed": new["passed"],
                    "failed": new["failed"],
                    "unknown": new["unknown"],
                },
            }
        )
    return changes


def regression_count(changes: Sequence[dict[str, Any]]) -> int:
    count = 0
    for change in changes:
        before = change["before"]
        after = change["after"]
        before_counts = change.get("before_counts")
        after_counts = change.get("after_counts")
        if before_counts and after_counts:
            if (
                after_counts["passed"] < before_counts["passed"]
                or after_counts["failed"] > before_counts["failed"]
                or after_counts["unknown"] > before_counts["unknown"]
            ):
                count += 1
                continue
        if before == "STABLE" and after != "STABLE":
            count += 1
        elif before == "UNSTABLE" and after == "INCOMPLETE":
            count += 1
    return count


def _mapping(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def comparison_conditions(manifest: dict[str, Any]) -> dict[str, Any]:
    """Project frozen execution conditions that must match between versions."""
    plan = _mapping(manifest.get("plan"))
    system = _mapping(plan.get("system"))
    suite = _mapping(plan.get("suite"))
    environment = plan.get("environment")
    environment_map = _mapping(environment)
    environment_config = environment_map.get("config")
    config = _mapping(environment_config)
    target = _mapping(manifest.get("target"))
    selection_rows = manifest.get("selection_rows")
    if not isinstance(selection_rows, list):
        selection_rows = _mapping(manifest.get("selection")).get("pairs") or []
    rows = sorted(
        [
            str(item.get("case_id")),
            str(item.get("row_id")),
        ]
        for item in selection_rows
        if isinstance(item, dict)
    )

    def _value(name: str, config_names: tuple[str, ...] = ()) -> Any:
        if manifest.get(name) is not None:
            return manifest.get(name)
        for key in config_names:
            if key in config and config[key] is not None:
                return config[key]
        return None

    policy_config = {
        key: value
        for key, value in config.items()
        if key not in {"device", "data_seed", "seed", "target_id"}
    }
    operations = manifest.get("operations") or []
    allowed_connections = manifest.get("allowed_connections") or []
    observation_window = manifest.get("observation_window")
    return {
        "system_id": system.get("id", manifest.get("system_id")),
        "suite_id": suite.get("id"),
        "suite_version": suite.get("version"),
        "rows": rows,
        "repeats": plan.get("repeats", manifest.get("repeats")),
        "source_kind": _mapping(manifest.get("source")).get("kind"),
        "operations": sorted(operations) if isinstance(operations, list) else operations,
        "environment_adapter": environment_map.get("adapter") if environment is not None else None,
        "target_id": target.get("id"),
        "target_policy_version": target.get("policy_version"),
        "executor_version": target.get("executor_version"),
        "browser_version": target.get("browser_version"),
        "device": _value("device", ("device",)),
        "data_seed": _value("data_seed", ("data_seed", "seed")),
        "execution_policy": policy_config,
        "allowed_connections": (
            sorted(allowed_connections)
            if isinstance(allowed_connections, list)
            else allowed_connections
        ),
        "evaluator_version": manifest.get("evaluator_version"),
        "metric_version": manifest.get("metric_version"),
        "observation_window": observation_window,
    }


COMPARISON_DIMENSIONS: tuple[tuple[str, str], ...] = (
    ("system_id", "被测对象"),
    ("suite_id", "测试集"),
    ("suite_version", "测试集版本"),
    ("rows", "样例"),
    ("source_kind", "执行方式"),
    ("repeats", "重复次数"),
    ("operations", "执行入口"),
    ("environment_adapter", "运行环境"),
    ("target_id", "访问入口"),
    ("target_policy_version", "访问入口策略"),
    ("executor_version", "执行器版本"),
    ("browser_version", "浏览器版本"),
    ("device", "设备"),
    ("data_seed", "数据种子"),
    ("execution_policy", "执行策略"),
    ("allowed_connections", "执行策略连接白名单"),
    ("evaluator_version", "评测器"),
    ("metric_version", "指标版本"),
    ("observation_window", "观测窗口"),
)


def compare_conditions(
    current_manifest: dict[str, Any],
    basis_manifest: dict[str, Any],
    *,
    exclude: Collection[str] = (),
) -> list[dict[str, Any]]:
    current = comparison_conditions(current_manifest)
    baseline = comparison_conditions(basis_manifest)
    mismatches: list[dict[str, Any]] = []
    for key, label in COMPARISON_DIMENSIONS:
        if key in exclude:
            continue
        if baseline.get(key) != current.get(key):
            mismatches.append(
                {
                    "key": key,
                    "label": label,
                    "baseline": baseline.get(key),
                    "candidate": current.get(key),
                }
            )
    return mismatches


def _plain(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def mismatch_message(
    mismatches: Sequence[dict[str, Any]],
    *,
    prefix: str = "对照运行与本次运行的执行条件不一致：",
    baseline_label: str = "对照运行",
    candidate_label: str = "本次",
) -> str:
    parts: list[str] = []
    for mismatch in mismatches:
        baseline = _plain(mismatch["baseline"])
        candidate = _plain(mismatch["candidate"])
        parts.append(
            f"{mismatch['label']}({mismatch['key']})："
            f"{baseline_label} {baseline}，{candidate_label} {candidate}"
        )
    return prefix + "；".join(parts)


def build_rule_evidence(
    current_items: Sequence[dict[str, Any]],
    baseline_items: Sequence[dict[str, Any]],
    *,
    current_run_id: str,
    baseline_run_id: str,
) -> list[dict[str, Any]]:
    """Index failed and missing checks with run, trial and source references."""
    evidence: list[dict[str, Any]] = []
    for side, run_id, items in (
        ("baseline", baseline_run_id, baseline_items),
        ("candidate", current_run_id, current_items),
    ):
        ordered = sorted(
            items,
            key=lambda item: (
                item["case_id"],
                item["row_id"],
                item["rep"],
                item.get("trial_id") or "",
            ),
        )
        for item in ordered:
            result = item.get("result") or {}
            checks = result.get("checks") or []
            seen_failure = False
            seen_unknown = False
            for check in checks:
                status = check.get("status")
                if status not in ("FAIL", "UNKNOWN"):
                    continue
                first_failure = status == "FAIL" and not seen_failure
                first_unknown = status == "UNKNOWN" and not seen_unknown
                if status == "FAIL":
                    seen_failure = True
                else:
                    seen_unknown = True
                evidence.append(
                    {
                        "side": side,
                        "run_id": run_id,
                        "case_id": item["case_id"],
                        "row_id": item["row_id"],
                        "rep": item["rep"],
                        "trial_id": item.get("trial_id") or item.get("id") or "",
                        "verdict": item["verdict"],
                        "check_id": check.get("id", ""),
                        "status": status,
                        "reason": check.get("reason"),
                        "blocking": bool(check.get("block", False)),
                        "first_failure": first_failure,
                        "first_unknown": first_unknown,
                        "actual": check.get("actual"),
                        "expected": check.get("expected"),
                        "source_id": result.get("source_id"),
                        "sources": list(item.get("sources") or []),
                        "artifact_ids": list(item.get("artifact_ids") or []),
                    }
                )
            if item["verdict"] == "UNKNOWN" and not seen_unknown:
                evidence.append(
                    {
                        "side": side,
                        "run_id": run_id,
                        "case_id": item["case_id"],
                        "row_id": item["row_id"],
                        "rep": item["rep"],
                        "trial_id": item.get("trial_id") or item.get("id") or "",
                        "verdict": item["verdict"],
                        "check_id": "trial_record",
                        "status": "UNKNOWN",
                        "reason": item.get("reason"),
                        "blocking": False,
                        "first_failure": False,
                        "first_unknown": True,
                        "actual": None,
                        "expected": None,
                        "source_id": result.get("source_id"),
                        "sources": list(item.get("sources") or []),
                        "artifact_ids": list(item.get("artifact_ids") or []),
                    }
                )
    return evidence


def _fact_source(item: dict[str, Any]) -> str | None:
    actual = item.get("actual")
    if not isinstance(actual, str):
        return None
    parts = actual.split(".")
    if len(parts) >= 3 and parts[0] == "facts":
        return parts[1]
    return None


def _evidence_sources(
    case: dict[str, Any], evidence: Sequence[dict[str, Any]]
) -> tuple[dict[str, dict[str, Any]], dict[str, str], set[str], set[str]]:
    """Group stored evidence and flag conflicts or absent declared sources."""
    declared = case.get("sources") or {}
    facts: dict[str, dict[str, Any]] = {}
    windows: dict[str, str] = {}
    contradictory: set[str] = set()
    present: set[str] = set()
    for entry in evidence:
        if not isinstance(entry, dict):
            continue
        source = entry.get("source")
        if not isinstance(source, str):
            continue
        present.add(source)
        row_facts = entry.get("facts")
        if not isinstance(row_facts, dict):
            row_facts = {}
        fields = entry.get("missing_fact_fields")
        missing_fields = fields if isinstance(fields, list) else []
        reason = entry.get("missing_reason")
        target = entry.get("missing_target")
        conflict = False
        if target == "attachment":
            if missing_fields or entry.get("attachment_ref") is not None:
                conflict = True
        elif target == "fact":
            if (row_facts and not missing_fields) or (set(missing_fields) & set(row_facts)):
                conflict = True
        else:
            if row_facts and reason and not missing_fields:
                conflict = True
            if set(missing_fields) & set(row_facts):
                conflict = True
        if conflict:
            contradictory.add(source)
        facts[source] = dict(row_facts)
        window = entry.get("window_completeness")
        windows[source] = window if window in ("complete", "incomplete", "unknown") else "unknown"
    missing_sources = {str(source) for source in declared if source not in present}
    return facts, windows, contradictory, missing_sources


def reassess_evidence_item(
    case: dict[str, Any],
    row: dict[str, Any],
    evidence: Sequence[dict[str, Any]],
    *,
    source_id: str | None,
    stored_checks: Sequence[dict[str, Any]],
) -> tuple[str, str | None, dict[str, Any]]:
    """Re-check historical external facts under current evidence rules."""
    facts, windows, contradictory, missing_sources = _evidence_sources(case, evidence)
    verdict, reason, result = evaluate(
        case, row, facts, source_id=source_id, window_completeness=windows
    )
    spec_by_id = {item["id"]: item for item in case["checks"]}
    checks: list[dict[str, Any]] = []
    for check in result["checks"]:
        item = spec_by_id.get(check["id"], {})
        source = _fact_source(item)
        updated = dict(check)
        if source in contradictory:
            updated["status"] = "UNKNOWN"
            updated["reason"] = "CONTRADICTORY_EVIDENCE"
        elif source in missing_sources and updated["status"] == "UNKNOWN":
            updated["reason"] = "MISSING_SOURCE"
        checks.append(updated)
    known = {check["id"] for check in checks}
    for stored in stored_checks:
        if (
            str(stored.get("id", "")).startswith("sys_")
            and stored.get("status") == "UNKNOWN"
            and stored.get("id") not in known
        ):
            checks.append(dict(stored))
    decided = [check for check in checks if check["status"] in ("PASS", "FAIL", "UNKNOWN")]
    if not decided:
        return verdict, reason, {**result, "facts": facts, "checks": checks}
    verdict = next(
        value
        for value in ("FAIL", "UNKNOWN", "PASS")
        if any(check["status"] == value for check in decided)
    )
    reason = next(check["reason"] for check in decided if check["status"] == verdict)
    blocked = any(check["status"] == "FAIL" and check.get("block") for check in checks)
    return (
        verdict,
        reason,
        {
            "facts": facts,
            "checks": checks,
            "source_id": source_id,
            "blocked": blocked,
        },
    )
