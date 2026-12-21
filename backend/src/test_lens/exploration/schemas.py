"""Exploration record API models."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated
from urllib.parse import urlsplit

from pydantic import Field, StringConstraints, field_validator

from test_lens.shared.evidence import Evidence
from test_lens.shared.schemas import IdStr, StrictModel

MissingNote = Annotated[str, StringConstraints(min_length=1, max_length=500)]


class SaveExploration(StrictModel):
    url: str = Field(min_length=1, max_length=2048)
    goal: str = Field(min_length=1, max_length=4000)
    stop_reason: str = Field(min_length=1, max_length=200)
    steps: list[Evidence] = Field(default_factory=list, max_length=200)
    missing_evidence: list[MissingNote] = Field(default_factory=list, max_length=100)

    @field_validator("url")
    @classmethod
    def _http_url(cls, value: str) -> str:
        parts = urlsplit(value)
        if parts.scheme not in ("http", "https") or not parts.netloc:
            raise ValueError("探索网址必须是 http 或 https 地址")
        return value


class ExplorationListItem(StrictModel):
    id: IdStr
    url: str
    goal: str
    stop_reason: str
    sources: list[str]
    steps_count: int = Field(ge=0)
    missing_evidence_count: int = Field(ge=0)
    latest_review: ExplorationReview | None = None
    created_ms: int = Field(ge=0)


class ExplorationList(StrictModel):
    items: list[ExplorationListItem]
    total: int = Field(ge=0)


class Exploration(StrictModel):
    id: IdStr
    url: str
    goal: str
    stop_reason: str
    sources: list[str]
    steps: list[Evidence]
    missing_evidence: list[str]
    reviews: list[ExplorationReview] = Field(default_factory=list)
    created_ms: int = Field(ge=0)


class ReviewDecision(StrEnum):
    REJECTED = "REJECTED"
    NEEDS_EVIDENCE = "NEEDS_EVIDENCE"
    CONFIRMED = "CONFIRMED"


class SaveExplorationReview(StrictModel):
    decision: ReviewDecision
    reason: str = Field(min_length=1, max_length=1000)

    @field_validator("reason")
    @classmethod
    def _reason(cls, value: str) -> str:
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("复核理由不能为空")
        return trimmed


class ExplorationReview(StrictModel):
    id: IdStr
    exploration_id: IdStr
    decision: ReviewDecision
    reason: str
    created_ms: int = Field(ge=0)
