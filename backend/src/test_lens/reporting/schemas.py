"""Comparison and gate decision API models."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field

from test_lens.evaluation.results import Stability, Verdict
from test_lens.reporting.gate import GateConclusion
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
