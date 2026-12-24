"""Comparison and gate decision API models."""

from __future__ import annotations

from enum import StrEnum
from typing import Any, Literal

from pydantic import Field, field_validator

from test_lens.evaluation.results import Stability, Verdict
from test_lens.reporting.gate import GateConclusion
from test_lens.shared.evidence import Evidence
from test_lens.shared.schemas import IdStr, StrictModel


class RowCounts(StrictModel):
    planned: int = Field(ge=0)
    passed: int = Field(ge=0)
    failed: int = Field(ge=0)
    unknown: int = Field(ge=0)


class Delta(StrictModel):
    case_id: IdStr
    row_id: IdStr
    before: Stability
    after: Stability
    before_counts: RowCounts
    after_counts: RowCounts


class RuleEvidence(StrictModel):
    side: Literal["baseline", "candidate"]
    run_id: IdStr
    case_id: IdStr
    row_id: IdStr
    rep: int = Field(ge=1)
    trial_id: IdStr
    verdict: Verdict
    check_id: IdStr
    status: Literal["FAIL", "UNKNOWN"]
    reason: str | None
    blocking: bool
    first_failure: bool
    first_unknown: bool
    actual: Any
    expected: Any
    source_id: str | None
    sources: list[str]
    artifact_ids: list[IdStr]


class Comparison(StrictModel):
    run_id: IdStr
    basis_run_id: IdStr
    comparison_sha: str
    changes: list[Delta]
    rule_evidence: list[RuleEvidence]
    created_ms: int
    evaluated_ms: int = Field(ge=0)
    recomputed: bool


class GateDecision(StrictModel):
    run_id: IdStr
    policy_version: str
    decision: GateConclusion


class CompareRequest(StrictModel):
    basis_run_id: IdStr
    policy_version: str = "v1"


class CompareResult(StrictModel):
    comparison: Comparison
    sealed_decision: GateDecision
    comparison_decision: GateDecision
    gate_decision: GateDecision


class FindingState(StrEnum):
    OPEN = "OPEN"
    STILL_REPRODUCING = "STILL_REPRODUCING"
    INSUFFICIENT_EVIDENCE = "INSUFFICIENT_EVIDENCE"
    PARTIAL_NOT_REPRODUCED = "PARTIAL_NOT_REPRODUCED"
    FULL_VERIFIED = "FULL_VERIFIED"


class FindingCheck(StrictModel):
    id: IdStr
    status: Literal["PASS", "FAIL", "UNKNOWN", "SCORED", "UNSCORED"]
    actual: Any
    expected: Any
    block: bool
    reason: str | None


class FindingOrigin(StrictModel):
    run_id: IdStr
    trial_id: IdStr
    check_id: IdStr
    case_id: IdStr
    row_id: IdStr
    rep: int = Field(ge=1, le=10)
    verdict: Verdict
    system_id: IdStr
    build_id: IdStr
    build: str = Field(min_length=1)
    build_commit: str | None
    suite_id: IdStr
    suite_version: int = Field(ge=1)
    source: Literal["live", "imported"]
    source_label: str | None
    environment_id: IdStr | None = None
    repeats: int = Field(ge=1, le=10)
    conditions: dict[str, Any]
    check: FindingCheck
    checks: list[FindingCheck]
    facts: dict[str, Any]
    row_values: dict[str, Any]
    source_id: str | None
    sources: list[str]
    evidence: list[Evidence]
    artifact_ids: list[IdStr]
    gate_decision: GateConclusion | None
    created_ms: int = Field(ge=0)


class RetestTrial(StrictModel):
    trial_id: IdStr
    rep: int = Field(ge=1, le=10)
    state: str
    verdict: Verdict | None
    reason: str | None
    checks: list[FindingCheck]
    facts: dict[str, Any]
    source_id: str | None
    sources: list[str]
    evidence: list[Evidence]
    artifact_ids: list[IdStr]


class FindingRetest(StrictModel):
    id: IdStr
    finding_id: IdStr
    run_id: IdStr
    created_ms: int = Field(ge=0)
    state: FindingState
    scope: Literal["all", "selected", "failed"]
    build_id: IdStr
    build: str = Field(min_length=1)
    build_commit: str | None
    source: Literal["live", "imported"]
    source_label: str | None
    repeats: int = Field(ge=1, le=10)
    trials: list[RetestTrial]
    gate_decision: GateConclusion | None
    gate_policy_version: str | None


class FullGate(StrictModel):
    run_id: IdStr
    decision: GateConclusion
    policy_version: str
    passed: int = Field(ge=0)
    failed: int = Field(ge=0)
    unknown: int = Field(ge=0)
    blocked: int = Field(ge=0)


class Finding(StrictModel):
    id: IdStr
    title: str = Field(min_length=1)
    review_note: str
    assignee: str | None
    state: FindingState
    origin: FindingOrigin
    retests: list[FindingRetest]
    full_gate: FullGate | None
    next_actions: list[str]
    created_ms: int = Field(ge=0)


class FindingList(StrictModel):
    items: list[Finding]
    total: int = Field(ge=0)


class FindingCreate(StrictModel):
    run_id: IdStr
    trial_id: IdStr
    check_id: IdStr
    title: str = Field(min_length=1, max_length=200)
    review_note: str = Field(default="", max_length=2000)
    assignee: str | None = Field(default=None, max_length=200)

    @field_validator("title")
    @classmethod
    def _title(cls, value: str) -> str:
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("问题标题不能为空")
        return trimmed

    @field_validator("review_note")
    @classmethod
    def _note(cls, value: str) -> str:
        return value.strip()

    @field_validator("assignee")
    @classmethod
    def _assignee(cls, value: str | None) -> str | None:
        if value is None:
            return None
        trimmed = value.strip()
        return trimmed or None


class FindingRetestCreate(StrictModel):
    run_id: IdStr
