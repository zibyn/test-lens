"""Evaluation API models: imported observations and metric summary."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import Field, StrictBool, model_validator

from test_lens.execution.schemas import RunSelection, SuiteRef
from test_lens.shared.evidence import Evidence
from test_lens.shared.schemas import IdStr, StrictModel


class Observation(StrictModel):
    case_id: IdStr
    row_id: IdStr
    rep: int = Field(ge=1, le=10)
    source_id: str | None = Field(default=None, min_length=1)
    facts: dict[str, Any] = Field(default_factory=dict)
    evidence: list[Evidence] | None = Field(default=None, max_length=100)
    execution_failed: StrictBool = Field(default_factory=bool)

    @model_validator(mode="after")
    def _source_shape(self) -> Observation:
        if self.evidence is None:
            if self.source_id is None:
                raise ValueError("观测必须提供 source_id 或 evidence")
        elif self.facts:
            raise ValueError("evidence 与 facts 不能同时提供")
        return self


class ImportRunRequest(StrictModel):
    system_id: IdStr
    build_id: IdStr
    suite: SuiteRef
    repeats: int = Field(ge=1, le=10)
    selection: RunSelection
    source_label: str = Field(min_length=1)
    observations: list[Observation] = Field(min_length=1, max_length=1000)
    device: str | None = Field(default=None, min_length=1, max_length=64)
    data_seed: int | str | None = None


class Counts(StrictModel):
    planned: int = Field(ge=0)
    passed: int = Field(ge=0)
    failed: int = Field(ge=0)
    unknown: int = Field(ge=0)
    blocked: int = Field(ge=0)
    stable: int = Field(ge=0)
    rows: int = Field(ge=0)


class Score(StrictModel):
    case_id: IdStr
    check_id: IdStr
    mean: float | None
    count: int = Field(ge=0)
    missing: int = Field(ge=0)


class Summary(StrictModel):
    run_id: IdStr
    totals: Counts
    by_case: dict[str, Counts]
    scores: list[Score]
    unknown_checks: int | None = Field(default=None, ge=0)
    metric_version: Literal["v1"]
