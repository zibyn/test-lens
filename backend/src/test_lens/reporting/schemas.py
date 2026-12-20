"""Comparison and gate decision API models."""

from __future__ import annotations

from test_lens.evaluation.results import Stability
from test_lens.reporting.gate import GateConclusion
from test_lens.shared.schemas import IdStr, StrictModel


class Delta(StrictModel):
    case_id: IdStr
    row_id: IdStr
    before: Stability
    after: Stability


class Comparison(StrictModel):
    run_id: IdStr
    basis_run_id: IdStr
    comparison_sha: str
    changes: list[Delta]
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
    gate_decision: GateDecision
