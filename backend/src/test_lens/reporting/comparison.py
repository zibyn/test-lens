"""Baseline comparison and row-level stability deltas."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from test_lens.evaluation.results import trial_groups
from test_lens.shared.errors import CompileError


def compare_items(
    current_items: Sequence[dict[str, Any]],
    baseline_items: Sequence[dict[str, Any]],
) -> list[dict[str, Any]]:
    before = trial_groups(baseline_items)
    after = trial_groups(current_items)
    if before.keys() != after.keys():
        raise CompileError(
            "BASIS_MISMATCH",
            "基线与本次运行的用例行范围不一致",
            "basis_run_id",
        )
    return [
        {
            "case_id": key[0],
            "row_id": key[1],
            "before": before[key],
            "after": after[key],
        }
        for key in sorted(after)
        if before[key] != after[key]
    ]


def regression_count(changes: Sequence[dict[str, Any]]) -> int:
    return sum(
        1 for change in changes if change["before"] == "STABLE" and change["after"] == "UNSTABLE"
    )
