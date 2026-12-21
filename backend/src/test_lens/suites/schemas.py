"""Suite definition and API models."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import Field, StrictInt, model_validator

from test_lens.shared.schemas import IdStr, JsonScalar, PathStr, StrictModel, UsesStr


class Row(StrictModel):
    id: IdStr
    values: dict[str, JsonScalar]


class When(StrictModel):
    path: PathStr
    equals: JsonScalar


class VarRef(StrictModel):
    ref: PathStr = Field(alias="$")

    model_config = StrictModel.model_config | {"populate_by_name": True}


class Step(StrictModel):
    id: IdStr
    uses: UsesStr
    role: IdStr
    args: dict[str, VarRef | JsonScalar]
    timeout_ms: StrictInt = Field(ge=100, le=120_000)
    when: When | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="before")
    @classmethod
    def _reject_null_when(cls, data: Any) -> Any:
        if isinstance(data, dict) and "when" in data and data["when"] is None:
            raise ValueError("when 不能为 null")
        return data


class ValueCheck(StrictModel):
    id: IdStr
    actual: PathStr
    op: Literal["eq", "gte", "lte"]
    expected: VarRef | JsonScalar
    block: bool


class ScoreCheck(StrictModel):
    id: IdStr
    actual: PathStr
    op: Literal["score"]


Check = Annotated[ValueCheck | ScoreCheck, Field(discriminator="op")]


class Case(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    rows: list[Row] = Field(min_length=1, max_length=1000)
    steps: list[Step] = Field(
        default_factory=list, max_length=30, exclude_if=lambda value: not value
    )
    sources: dict[str, dict[str, str]] = Field(
        default_factory=dict, exclude_if=lambda value: not value
    )
    checks: list[Check] = Field(min_length=1, max_length=50)


class ExecutionBinding(StrEnum):
    STEPS = "steps"
    EXTERNAL_SOURCES = "external_sources"


class VersionSource(StrictModel):
    exploration_id: IdStr
    review_id: IdStr


class SuiteDefinition(StrictModel):
    name: str = Field(min_length=1)
    goal: str | None = Field(
        default=None,
        min_length=1,
        max_length=4000,
        exclude_if=lambda value: value is None,
    )
    execution_binding: ExecutionBinding | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    cases: list[Case] = Field(min_length=1, max_length=1000)


class SaveSuiteVersion(StrictModel):
    expected_version: int = Field(ge=0)
    spec: SuiteDefinition
    source: VersionSource | None = None


class SuiteVersionRef(StrictModel):
    id: IdStr
    version: int = Field(ge=1)


class SuiteListItem(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    latest_version: int = Field(ge=1)
    created_ms: int = Field(ge=0)


class SuiteList(StrictModel):
    items: list[SuiteListItem]
    total: int = Field(ge=0)


class SuiteVersionSummary(StrictModel):
    version: int = Field(ge=1)
    name: str = Field(min_length=1)
    created_ms: int = Field(ge=0)
    case_count: int = Field(ge=0)
    source: VersionSource | None = None


class SuiteDetail(StrictModel):
    id: IdStr
    created_ms: int = Field(ge=0)
    name: str = Field(min_length=1)
    latest_version: int = Field(ge=1)
    versions: list[SuiteVersionSummary]


class SuiteVersion(StrictModel):
    id: IdStr
    version: int = Field(ge=1)
    spec: SuiteDefinition
    source: VersionSource | None = None
    created_ms: int = Field(ge=0)
