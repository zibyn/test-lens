"""Pure judgement, scoring and summary functions (metric v1).

Checks are evaluated with strict JSON type equality, and summaries are
aggregated only from terminal trials. No framework, database, clock or
filesystem dependencies live here.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from enum import StrEnum
from typing import Any

from test_lens.shared.errors import CompileError
from test_lens.suites.registry import value_matches

MISSING = object()
METRIC_VERSION = "v1"


class Verdict(StrEnum):
    PASS = "PASS"
    FAIL = "FAIL"
    UNKNOWN = "UNKNOWN"


class Stability(StrEnum):
    STABLE = "STABLE"
    UNSTABLE = "UNSTABLE"
    INCOMPLETE = "INCOMPLETE"


def lookup(ctx: dict[str, Any], path: str) -> Any:
    value: Any = ctx
    for key in path.split("."):
        if not isinstance(value, dict) or key not in value:
            return MISSING
        value = value[key]
    return value


def minimal_result(facts: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "facts": facts or {},
        "checks": [],
        "source_id": None,
        "blocked": False,
    }


def _is_legacy_assistant_outcome_case(case: Mapping[str, Any]) -> bool:
    if case.get("steps"):
        return False
    sources = case.get("sources")
    if not isinstance(sources, dict) or set(sources) != {"assistant", "business"}:
        return False
    return sources.get("assistant") == {"claim_created": "bool"} and sources.get("business") == {
        "issued_count": "int"
    }


def _is_legacy_assistant_outcome_check(item: Mapping[str, Any]) -> bool:
    expected = item.get("expected")
    return (
        item.get("id") == "created_once"
        and item.get("actual") == "facts.business.issued_count"
        and item.get("op") == "eq"
        and type(expected) is int
        and expected == 1
        and item.get("block") is True
    )


def _depends_on_window(case: Mapping[str, Any], item: Mapping[str, Any]) -> bool:
    if item.get("depends_on_window") is True:
        return True
    return _is_legacy_assistant_outcome_case(case) and _is_legacy_assistant_outcome_check(item)


def _window_reason(
    case: Mapping[str, Any],
    item: Mapping[str, Any],
    declared: Mapping[str, str] | None,
) -> str | None:
    if not _depends_on_window(case, item):
        return None
    parts = str(item["actual"]).split(".")
    source = parts[1] if len(parts) >= 3 and parts[0] == "facts" else ""
    status = (declared or {}).get(source, "unknown")
    if status == "complete":
        return None
    return "WINDOW_INCOMPLETE" if status == "incomplete" else "WINDOW_UNKNOWN"


def evaluate(
    case: dict[str, Any],
    row: dict[str, Any],
    facts: dict[str, Any],
    source_id: str | None = None,
    required_errors: Sequence[str] = (),
    window_completeness: Mapping[str, str] | None = None,
) -> tuple[str, str | None, dict[str, Any]]:
    ctx = {"row": row["values"], "facts": facts}
    checks: list[dict[str, Any]] = []
    blocking = False
    for item in case["checks"]:
        actual = lookup(ctx, item["actual"])
        expected = item.get("expected")
        if isinstance(expected, dict):
            expected = lookup(ctx, expected["$"])
        op = item["op"]
        reason: str | None = None
        if op == "score":
            ok = type(actual) in (float, int) and math.isfinite(actual) and 0 <= actual <= 1
            status = "SCORED" if ok else "UNSCORED"
            if not ok:
                reason = "NO_SCORE"
        elif actual is MISSING or expected is MISSING:
            status, reason = "UNKNOWN", "MISSING_FACT"
        elif (window_reason := _window_reason(case, item, window_completeness)) is not None:
            status, reason = "UNKNOWN", window_reason
        elif op == "eq":
            ok = type(actual) is type(expected) and actual == expected
            status = "PASS" if ok else "FAIL"
        elif op in ("gte", "lte"):
            if type(actual) is not int or type(expected) is not int:
                status, reason = "UNKNOWN", "INVALID_TYPE"
            else:
                ok = actual >= expected if op == "gte" else actual <= expected
                status = "PASS" if ok else "FAIL"
        else:
            raise ValueError("INVALID_OPERATOR")
        if status == "FAIL":
            reason = "ASSERTION_FAILED"
            blocking |= bool(item["block"])
        checks.append(
            {
                "id": item["id"],
                "status": status,
                "reason": reason,
                "actual": None if actual is MISSING else actual,
                "expected": None if expected is MISSING else expected,
                "block": bool(item.get("block", False)),
            }
        )
    for index, error in enumerate(required_errors, 1):
        checks.append(
            {
                "id": f"sys_{index}",
                "status": "UNKNOWN",
                "reason": error,
                "actual": None,
                "expected": None,
                "block": False,
            }
        )
    decided = [c for c in checks if c["status"] in ("PASS", "FAIL", "UNKNOWN")]
    if not decided:
        raise ValueError("NO_REQUIRED_CHECK")
    verdict = next(v for v in ("FAIL", "UNKNOWN", "PASS") if any(c["status"] == v for c in decided))
    reason = next(c["reason"] for c in decided if c["status"] == verdict)
    return (
        verdict,
        reason,
        {
            "facts": facts,
            "checks": checks,
            "blocked": blocking,
            "source_id": source_id,
        },
    )


def evaluate_observation(
    case: dict[str, Any],
    row: dict[str, Any],
    observation: Mapping[str, Any],
) -> tuple[str, str | None, dict[str, Any]]:
    """Judge one normalized observation using the shared verdict entry."""
    return evaluate(
        case,
        row,
        observation["facts"],
        source_id=observation["source_id"],
        required_errors=("EXTERNAL_EXECUTION_FAILED",) if observation["execution_failed"] else (),
        window_completeness=observation.get("windows"),
    )


def row_summaries(items: Iterable[dict[str, Any]]) -> dict[tuple[str, str], dict[str, Any]]:
    """Aggregate each case row while keeping the existing stability semantics."""
    groups: dict[tuple[str, str], list[str]] = defaultdict(list)
    for trial in items:
        groups[(trial["case_id"], trial["row_id"])].append(trial["verdict"])
    summaries: dict[tuple[str, str], dict[str, Any]] = {}
    for key, verdicts in groups.items():
        stability = (
            "INCOMPLETE"
            if "UNKNOWN" in verdicts
            else ("UNSTABLE" if "FAIL" in verdicts else "STABLE")
        )
        summaries[key] = {
            "stability": stability,
            "planned": len(verdicts),
            "passed": sum(verdict == "PASS" for verdict in verdicts),
            "failed": sum(verdict == "FAIL" for verdict in verdicts),
            "unknown": sum(verdict == "UNKNOWN" for verdict in verdicts),
        }
    return summaries


def trial_groups(items: Iterable[dict[str, Any]]) -> dict[tuple[str, str], str]:
    return {key: summary["stability"] for key, summary in row_summaries(items).items()}


def counts(items: Sequence[dict[str, Any]]) -> dict[str, int]:
    states = trial_groups(items)
    return {
        "planned": len(items),
        "passed": sum(t["verdict"] == "PASS" for t in items),
        "failed": sum(t["verdict"] == "FAIL" for t in items),
        "unknown": sum(t["verdict"] == "UNKNOWN" for t in items),
        "blocked": sum(bool(t["result"]["blocked"]) for t in items),
        "stable": sum(v == "STABLE" for v in states.values()),
        "rows": len(states),
    }


def count_unknown_checks(check_lists: Iterable[Sequence[Mapping[str, Any]]]) -> int:
    """Count saved UNKNOWN check records; missing records and UNSCORED add none."""
    return sum(check.get("status") == "UNKNOWN" for checks in check_lists for check in checks)


def summarize(
    run_id: str,
    items: Sequence[dict[str, Any]],
    cases: Sequence[dict[str, Any]],
) -> dict[str, Any]:
    # Callers verify plan count, repeat indexes and terminal state before this
    # point so missing items are never mistaken for a smaller scope.
    assert items and all(t["verdict"] in ("PASS", "FAIL", "UNKNOWN") for t in items)
    totals = counts(items)
    by_case: dict[str, dict[str, int]] = {}
    scores: list[dict[str, Any]] = []
    for case in cases:
        selected = [t for t in items if t["case_id"] == case["id"]]
        if not selected:
            continue
        by_case[case["id"]] = counts(selected)
        for rule in case["checks"]:
            if rule["op"] != "score":
                continue
            values = [
                c["actual"]
                for t in selected
                for c in t["result"]["checks"]
                if c["id"] == rule["id"] and c["status"] == "SCORED"
            ]
            scores.append(
                {
                    "case_id": case["id"],
                    "check_id": rule["id"],
                    "mean": math.fsum(values) / len(values) if values else None,
                    "count": len(values),
                    "missing": len(selected) - len(values),
                }
            )
    return {
        "run_id": run_id,
        "totals": totals,
        "by_case": by_case,
        "scores": scores,
        "unknown_checks": count_unknown_checks(item["result"].get("checks", []) for item in items),
        "metric_version": METRIC_VERSION,
    }


def normalize_observations(
    observations: Sequence[dict[str, Any]],
    planned_keys: set[tuple[str, str, int]],
    cases: Mapping[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Validate observations against the planned trials; reject duplicate keys or sources.

    Legacy observations carry one ``source_id`` and a nested facts map keyed by
    step.  External evidence observations carry a list of per-source evidence
    summaries; their facts are grouped by declared source before evaluation.
    """
    seen_keys: set[tuple[str, str, int]] = set()
    seen_sources: set[str] = set()
    normalized: list[dict[str, Any]] = []
    for index, obs in enumerate(observations):
        key = (obs["case_id"], obs["row_id"], obs["rep"])
        if key in seen_keys:
            raise CompileError(
                "VALIDATION_ERROR",
                f"重复的观测键: {key[0]}/{key[1]}/{key[2]}",
                f"observations[{index}]",
            )
        if key not in planned_keys:
            raise CompileError(
                "INVALID_REFERENCE",
                f"观测键不在本次试验范围内: {key[0]}/{key[1]}/{key[2]}",
                f"observations[{index}]",
            )
        seen_keys.add(key)

        case = cases.get(obs["case_id"]) if cases is not None else None
        declared_sources = (case or {}).get("sources") or {}
        evidence = obs.get("evidence")
        if evidence is None:
            if declared_sources:
                raise CompileError(
                    "VALIDATION_ERROR",
                    "外部来源用例必须提供 evidence 证据列表",
                    f"observations[{index}].evidence",
                )
            source_id = obs.get("source_id")
            if source_id is None:
                raise CompileError(
                    "VALIDATION_ERROR",
                    "观测必须提供 source_id 或 evidence",
                    f"observations[{index}].source_id",
                )
            if source_id in seen_sources:
                raise CompileError(
                    "VALIDATION_ERROR",
                    f"重复的来源 ID: {source_id}",
                    f"observations[{index}].source_id",
                )
            seen_sources.add(source_id)
            normalized.append(
                {
                    "case_id": obs["case_id"],
                    "row_id": obs["row_id"],
                    "rep": obs["rep"],
                    "source_id": source_id,
                    "facts": obs["facts"],
                    "windows": {},
                    "evidence": None,
                    "execution_failed": obs.get("execution_failed", False),
                }
            )
            continue

        if not declared_sources:
            raise CompileError(
                "VALIDATION_ERROR",
                "步骤型用例不接受多来源证据列表",
                f"observations[{index}].evidence",
            )
        expected_object: str | None = None
        if case is not None:
            row = next((r for r in case["rows"] if r["id"] == obs["row_id"]), None)
            if row is not None and type(row["values"].get("object")) is str:
                expected_object = row["values"]["object"]

        seen_evidence_sources: set[str] = set()
        evidence_objects: set[str] = set()
        grouped: dict[str, dict[str, Any]] = {}
        windows: dict[str, str] = {}
        for ev_index, ev in enumerate(evidence):
            efield = f"observations[{index}].evidence[{ev_index}]"
            source = ev["source"]
            if source in seen_evidence_sources:
                raise CompileError(
                    "VALIDATION_ERROR",
                    f"重复的来源键: {source}",
                    f"{efield}.source",
                )
            seen_evidence_sources.add(source)
            declared = declared_sources.get(source)
            if declared is None:
                raise CompileError(
                    "INVALID_REFERENCE",
                    f"未声明的来源: {source}",
                    f"{efield}.source",
                )
            facts = ev.get("facts") or {}
            missing_target = ev.get("missing_target")
            missing_fact_fields = ev.get("missing_fact_fields") or []
            if (
                ev.get("missing_reason")
                and facts
                and missing_target is None
                and not missing_fact_fields
            ):
                raise CompileError(
                    "VALIDATION_ERROR",
                    "旧格式缺失声明无法区分缺失事实与附件，请明确缺失对象或字段",
                    f"{efield}.missing_reason",
                )
            if missing_target == "attachment":
                if missing_fact_fields:
                    raise CompileError(
                        "VALIDATION_ERROR",
                        "附件缺失声明不能同时声明缺失事实字段",
                        f"{efield}.missing_fact_fields",
                    )
                if ev.get("attachment_ref") is not None:
                    raise CompileError(
                        "VALIDATION_ERROR",
                        "附件缺失声明与附件引用矛盾",
                        f"{efield}.attachment_ref",
                    )
            if missing_target == "fact" and facts and not missing_fact_fields:
                raise CompileError(
                    "VALIDATION_ERROR",
                    "缺失事实声明必须指明缺失字段",
                    f"{efield}.missing_fact_fields",
                )
            for field_name in facts:
                if field_name not in declared:
                    raise CompileError(
                        "INVALID_REFERENCE",
                        f"未声明的事实字段: {source}.{field_name}",
                        f"{efield}.facts.{field_name}",
                    )
            for field_name, value in facts.items():
                if not value_matches(declared[field_name], value):
                    raise CompileError(
                        "VALIDATION_ERROR",
                        f"事实字段 {source}.{field_name} 类型应为 {declared[field_name]}",
                        f"{efield}.facts.{field_name}",
                    )
            for missing_index, field_name in enumerate(missing_fact_fields):
                if field_name not in declared:
                    raise CompileError(
                        "INVALID_REFERENCE",
                        f"未声明的事实字段: {source}.{field_name}",
                        f"{efield}.missing_fact_fields[{missing_index}]",
                    )
                if field_name in facts:
                    raise CompileError(
                        "VALIDATION_ERROR",
                        f"事实字段 {source}.{field_name} 同时被声明缺失并给出值",
                        f"{efield}.facts.{field_name}",
                    )
            object_id = ev.get("object")
            if object_id is not None:
                evidence_objects.add(object_id)
                if expected_object is not None and object_id != expected_object:
                    raise CompileError(
                        "VALIDATION_ERROR",
                        "证据对象与用例行不符",
                        f"{efield}.object",
                    )
            grouped[source] = dict(facts)
            windows[source] = ev.get("window_completeness") or "unknown"
        if len(evidence_objects) > 1:
            raise CompileError(
                "VALIDATION_ERROR",
                "同一观测内的证据对象不一致",
                f"observations[{index}].evidence",
            )

        source_id = obs.get("source_id")
        if source_id is None:
            source_id = f"evidence:{obs['case_id']}:{obs['row_id']}:{obs['rep']}"
        else:
            if source_id in seen_sources:
                raise CompileError(
                    "VALIDATION_ERROR",
                    f"重复的来源 ID: {source_id}",
                    f"observations[{index}].source_id",
                )
            seen_sources.add(source_id)
        normalized.append(
            {
                "case_id": obs["case_id"],
                "row_id": obs["row_id"],
                "rep": obs["rep"],
                "source_id": source_id,
                "facts": grouped,
                "windows": windows,
                "evidence": evidence,
                "execution_failed": obs.get("execution_failed", False),
            }
        )
    normalized.sort(key=lambda o: (o["case_id"], o["row_id"], o["rep"]))
    return normalized
