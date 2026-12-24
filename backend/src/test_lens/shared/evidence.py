"""Shared evidence summary model.

An evidence entry states what a source observed at a step for an object at a
given time.  It carries bounded structured facts and an optional opaque
attachment reference; it never carries local paths or download instructions.
"""

from __future__ import annotations

import math
from typing import Annotated, Any, Literal

from pydantic import Field, StringConstraints, field_validator

from test_lens.shared.schemas import StrictModel

SOURCE_PATTERN = r"^[A-Za-z][A-Za-z0-9_-]{0,63}$"
ATTACHMENT_REF_PATTERN = r"^[A-Za-z][A-Za-z0-9_.-]{0,127}$"
MAX_FACT_DEPTH = 3
MAX_FACT_ITEMS = 50
MAX_FACT_STRING = 1000


def _validate_fact_value(value: Any, depth: int) -> None:
    if depth > MAX_FACT_DEPTH:
        raise ValueError("事实摘要嵌套过深")
    if value is None or type(value) in (bool, int):
        return
    if type(value) is float:
        if not math.isfinite(value):
            raise ValueError("事实摘要包含非有限数值")
        return
    if type(value) is str:
        if len(value) > MAX_FACT_STRING:
            raise ValueError("事实摘要文本过长")
        return
    if type(value) is list:
        if len(value) > MAX_FACT_ITEMS:
            raise ValueError("事实摘要列表过长")
        for item in value:
            _validate_fact_value(item, depth + 1)
        return
    if type(value) is dict:
        if len(value) > MAX_FACT_ITEMS:
            raise ValueError("事实摘要字段过多")
        for key, item in value.items():
            if type(key) is not str or not key or len(key) > 64:
                raise ValueError("事实摘要字段名无效")
            _validate_fact_value(item, depth + 1)
        return
    raise ValueError("事实摘要仅接受有限结构化的 JSON 值")


class Evidence(StrictModel):
    source: Annotated[str, StringConstraints(pattern=SOURCE_PATTERN)]
    step: int = Field(ge=0, le=100_000)
    object: str = Field(min_length=1, max_length=256)
    observed_at_ms: int = Field(ge=0)
    facts: dict[str, Any] = Field(default_factory=dict)
    attachment_ref: str | None = Field(default=None, pattern=ATTACHMENT_REF_PATTERN)
    missing_reason: str | None = Field(default=None, min_length=1, max_length=500)
    missing_target: Literal["fact", "attachment"] | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    missing_fact_fields: list[str] | None = Field(
        default=None,
        min_length=1,
        max_length=MAX_FACT_ITEMS,
        exclude_if=lambda value: value is None,
    )
    window_completeness: Literal["complete", "incomplete", "unknown"] | None = Field(
        default=None,
        exclude_if=lambda value: value is None,
    )

    @field_validator("missing_fact_fields")
    @classmethod
    def _bounded_missing_fields(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        seen: set[str] = set()
        for field in value:
            if not field or len(field) > 64:
                raise ValueError("缺失事实字段名无效")
            if field in seen:
                raise ValueError("缺失事实字段重复")
            seen.add(field)
        return value

    @field_validator("facts")
    @classmethod
    def _bounded_facts(cls, value: dict[str, Any]) -> dict[str, Any]:
        if len(value) > MAX_FACT_ITEMS:
            raise ValueError("事实摘要字段过多")
        for key, item in value.items():
            if type(key) is not str or not key or len(key) > 64:
                raise ValueError("事实摘要字段名无效")
            _validate_fact_value(item, 1)
        return value
