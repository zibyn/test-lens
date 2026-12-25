"""API and model-output shapes for AI candidate case suggestions."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated

from pydantic import Field, StrictInt, StringConstraints, field_validator, model_validator

from test_lens.shared.schemas import IdStr, StrictModel

MAX_SUGGESTION_GOAL_LENGTH = 4000
MAX_SUGGESTION_CANDIDATES = 5
MAX_SUGGESTION_INPUTS = 8
MAX_SUGGESTION_GAPS = 8
MAX_SCENARIO_LENGTH = 200
MAX_INPUT_NAME_LENGTH = 80
MAX_INPUT_VALUE_LENGTH = 500
MAX_EXPECTED_LENGTH = 1000
MAX_EVIDENCE_LENGTH = 1000
MAX_GAP_LENGTH = 300

GapText = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=MAX_GAP_LENGTH)]


class CreateSuiteSuggestion(StrictModel):
    goal: str = Field(min_length=1, max_length=MAX_SUGGESTION_GOAL_LENGTH)
    draft_id: IdStr | None = None
    draft_revision: StrictInt | None = Field(default=None, ge=1)

    @field_validator("goal")
    @classmethod
    def _goal(cls, value: str) -> str:
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("业务目标不能为空")
        return trimmed

    @model_validator(mode="after")
    def _draft_reference(self) -> CreateSuiteSuggestion:
        if self.draft_revision is not None and self.draft_id is None:
            raise ValueError("指定草稿修订时必须同时提供草稿编号")
        return self


class SuiteSuggestionStatus(StrEnum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    COMPLETED = "COMPLETED"
    FAILED = "FAILED"


class SuiteSuggestionInput(StrictModel):
    name: str = Field(min_length=1, max_length=MAX_INPUT_NAME_LENGTH)
    value: str = Field(min_length=1, max_length=MAX_INPUT_VALUE_LENGTH)


class SuiteSuggestionCandidate(StrictModel):
    id: IdStr
    scenario: str = Field(min_length=1, max_length=MAX_SCENARIO_LENGTH)
    inputs: list[SuiteSuggestionInput] = Field(
        default_factory=list, max_length=MAX_SUGGESTION_INPUTS
    )
    expected: str = Field(min_length=1, max_length=MAX_EXPECTED_LENGTH)
    evidence: str = Field(min_length=1, max_length=MAX_EVIDENCE_LENGTH)
    gaps: list[GapText] = Field(default_factory=list, max_length=MAX_SUGGESTION_GAPS)


class SuiteSuggestionFailure(StrictModel):
    code: str = Field(min_length=1, max_length=80)
    message: str = Field(min_length=1, max_length=300)


class SuiteSuggestionRequest(StrictModel):
    id: IdStr
    goal: str
    draft_id: IdStr | None = None
    draft_revision: int | None = None
    status: SuiteSuggestionStatus
    candidates: list[SuiteSuggestionCandidate] = Field(default_factory=list)
    error: SuiteSuggestionFailure | None = None
    model_version: str | None = None
    created_ms: int = Field(ge=0)
    started_ms: int | None = None
    ended_ms: int | None = None
