"""Pure judgement, scoring and summary functions (metric v1).

Checks are evaluated with strict JSON type equality, and summaries are
aggregated only from terminal trials. No framework, database, clock or
filesystem dependencies live here.
"""

from __future__ import annotations

import math
from collections import defaultdict
from collections.abc import Iterable, Sequence
from enum import StrEnum
from typing import Any

from test_lens.shared.errors import CompileError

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


def evaluate(
    case: dict[str, Any],
    row: dict[str, Any],
    facts: dict[str, Any],
    source_id: str | None = None,
    required_errors: Sequence[str] = (),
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


def trial_groups(items: Iterable[dict[str, Any]]) -> dict[tuple[str, str], str]:
    groups: dict[tuple[str, str], list[str]] = defaultdict(list)
    for trial in items:
        groups[(trial["case_id"], trial["row_id"])].append(trial["verdict"])
    return {
        key: (
            "INCOMPLETE"
            if "UNKNOWN" in verdicts
            else ("UNSTABLE" if "FAIL" in verdicts else "STABLE")
        )
        for key, verdicts in groups.items()
    }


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
        "metric_version": METRIC_VERSION,
    }


def normalize_observations(
    observations: Sequence[dict[str, Any]],
    planned_keys: set[tuple[str, str, int]],
) -> list[dict[str, Any]]:
    """Validate observations against the planned trials; reject duplicate keys or sources."""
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
        if obs["source_id"] in seen_sources:
            raise CompileError(
                "VALIDATION_ERROR",
                f"重复的来源 ID: {obs['source_id']}",
                f"observations[{index}].source_id",
            )
        seen_keys.add(key)
        seen_sources.add(obs["source_id"])
        normalized.append(
            {
                "case_id": obs["case_id"],
                "row_id": obs["row_id"],
                "rep": obs["rep"],
                "source_id": obs["source_id"],
                "facts": obs["facts"],
            }
        )
    normalized.sort(key=lambda o: (o["case_id"], o["row_id"], o["rep"]))
    return normalized
