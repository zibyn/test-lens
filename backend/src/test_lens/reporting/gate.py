"""Release gate policies and decisions."""

from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from test_lens.shared.errors import CompileError

DEFAULT_POLICY_VERSION = "v1"
POLICY_VERSIONS = frozenset({"v1"})


class GateConclusion(StrEnum):
    BLOCKED = "BLOCKED"
    INCOMPLETE = "INCOMPLETE"
    REGRESSION = "REGRESSION"
    FAILED = "FAILED"
    CLEAR = "CLEAR"


@dataclass(frozen=True)
class GateInputs:
    blocked: int
    failed: int
    unknown: int
    cancelled: bool
    baseline_incomplete: bool = False
    partial_scope: bool = False
    regressions: int = 0


def validate_policy_version(policy_version: str) -> None:
    if policy_version not in POLICY_VERSIONS:
        raise CompileError(
            "VALIDATION_ERROR",
            f"未知的门禁策略版本: {policy_version}",
            "policy_version",
        )


def decide(policy_version: str, inputs: GateInputs) -> GateConclusion:
    validate_policy_version(policy_version)
    if inputs.blocked:
        return GateConclusion.BLOCKED
    if inputs.cancelled or inputs.unknown or inputs.baseline_incomplete or inputs.partial_scope:
        return GateConclusion.INCOMPLETE
    if inputs.regressions:
        return GateConclusion.REGRESSION
    if inputs.failed:
        return GateConclusion.FAILED
    return GateConclusion.CLEAR
