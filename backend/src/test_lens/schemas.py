"""Pydantic request/response models for the frozen /api/v1 contract."""

from __future__ import annotations

from typing import Annotated, Any, Literal

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    StringConstraints,
    model_validator,
)

from test_lens.domain.states import AttemptState, RunState, TrialState, Verdict

ID_PATTERN = r"^[A-Za-z][A-Za-z0-9_-]{0,63}$"
PATH_PATTERN = r"^(row|facts)(\.[A-Za-z][A-Za-z0-9_-]*)+$"
USES_PATTERN = r"^[a-z][a-z0-9_.-]*@[1-9][0-9]*$"

IdStr = Annotated[str, StringConstraints(pattern=ID_PATTERN)]
PathStr = Annotated[str, StringConstraints(pattern=PATH_PATTERN)]
UsesStr = Annotated[str, StringConstraints(pattern=USES_PATTERN)]


def _check_scalar(value: Any) -> Any:
    if value is None or type(value) in (bool, int, str):
        return value
    raise ValueError("值必须是整数、字符串、布尔或 null")


JsonScalar = Annotated[
    StrictBool | StrictInt | StrictStr | None,
    BeforeValidator(_check_scalar),
]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Target(StrictModel):
    name: str = Field(min_length=1)
    profile: IdStr
    build: str = Field(min_length=1)


class Row(StrictModel):
    id: IdStr
    values: dict[str, JsonScalar]


class When(StrictModel):
    path: PathStr
    equals: JsonScalar


class VarRef(StrictModel):
    ref: PathStr = Field(alias="$")

    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class Step(StrictModel):
    id: IdStr
    uses: UsesStr
    role: IdStr
    args: dict[str, VarRef | JsonScalar]
    timeout_ms: int = Field(ge=100, le=120_000)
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
    steps: list[Step] = Field(min_length=1, max_length=30)
    checks: list[Check] = Field(min_length=1, max_length=50)


class Suite(StrictModel):
    name: str = Field(min_length=1)
    cases: list[Case] = Field(min_length=1, max_length=1000)


class SaveTarget(StrictModel):
    id: IdStr
    expected_rev: int = Field(ge=0)
    spec: Target


class SaveSuite(StrictModel):
    id: IdStr
    expected_rev: int = Field(ge=0)
    spec: Suite


class Ref(StrictModel):
    id: IdStr
    rev: int = Field(ge=1)


class Selection(StrictModel):
    case_id: IdStr
    row_id: IdStr


class Observation(StrictModel):
    case_id: IdStr
    row_id: IdStr
    rep: int = Field(ge=1, le=10)
    source_id: str = Field(min_length=1)
    facts: dict[str, Any]


class StartRun(StrictModel):
    target: Ref
    suite: Ref
    repeats: int = Field(ge=1, le=10)
    mode: Literal["live", "import"]
    scope: Literal["all", "selected", "failed"]
    selection: list[Selection] | None = Field(default=None, min_length=1, max_length=1000)
    basis_id: IdStr | None = None
    parent_id: IdStr | None = None
    observations: list[Observation] | None = Field(default=None, min_length=1, max_length=1000)

    @model_validator(mode="before")
    @classmethod
    def _reject_explicit_nulls(cls, data: Any) -> Any:
        if isinstance(data, dict):
            for key in ("selection", "basis_id", "parent_id", "observations"):
                if key in data and data[key] is None:
                    raise ValueError(f"{key} 不能为 null")
        return data


class TargetRevision(StrictModel):
    id: IdStr
    rev: int = Field(ge=1)
    spec: Target
    created_ms: int = Field(ge=0)


class SuiteRevision(StrictModel):
    id: IdStr
    rev: int = Field(ge=1)
    spec: Suite
    created_ms: int = Field(ge=0)


class TargetList(StrictModel):
    items: list[TargetRevision]
    total: int = Field(ge=0)


class SuiteList(StrictModel):
    items: list[SuiteRevision]
    total: int = Field(ge=0)


class Run(StrictModel):
    id: IdStr
    state: RunState
    target: Ref
    suite: Ref
    mode: Literal["live", "import"]
    scope: Literal["all", "selected", "failed"]
    repeats: int = Field(ge=1, le=10)
    expected: int = Field(ge=1, le=1000)
    settled: int = Field(ge=0)
    basis_id: IdStr | None
    parent_id: IdStr | None
    created_ms: int = Field(ge=0)
    ended_ms: int | None


class RunList(StrictModel):
    items: list[Run]
    total: int = Field(ge=0)


class Trial(StrictModel):
    id: IdStr
    run_id: IdStr
    case_id: IdStr
    row_id: IdStr
    rep: int = Field(ge=1, le=10)
    epoch: int = Field(ge=0, le=2)
    state: TrialState
    verdict: Verdict | None
    reason: str | None


class TrialList(StrictModel):
    items: list[Trial]
    total: int = Field(ge=0)


class Attempt(StrictModel):
    epoch: int = Field(ge=1, le=2)
    state: AttemptState
    worker_id: str = Field(min_length=1)
    started_ms: int = Field(ge=0)
    dispatched_ms: int | None
    ended_ms: int | None
    error_code: str | None


class Artifact(StrictModel):
    id: IdStr
    step_id: IdStr
    epoch: int = Field(ge=1, le=2)
    media_type: str = Field(min_length=1)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    bytes: int = Field(ge=0, le=10_485_760)


class CheckResult(StrictModel):
    id: IdStr
    status: Literal["PASS", "FAIL", "UNKNOWN", "SCORED", "UNSCORED"]
    actual: Any
    expected: Any
    block: bool
    reason: str | None


class Result(StrictModel):
    facts: dict[str, Any]
    checks: list[CheckResult]
    source_id: str | None
    blocked: bool


class Detail(StrictModel):
    trial: Trial
    row: Row
    result: Result | None
    attempts: list[Attempt]
    artifacts: list[Artifact]


class Counts(StrictModel):
    planned: int = Field(ge=0)
    passed: int = Field(ge=0)
    failed: int = Field(ge=0)
    unknown: int = Field(ge=0)
    blocked: int = Field(ge=0)
    stable: int = Field(ge=0)
    rows: int = Field(ge=0)


class Delta(StrictModel):
    case_id: IdStr
    row_id: IdStr
    before: Literal["STABLE", "UNSTABLE", "INCOMPLETE"]
    after: Literal["STABLE", "UNSTABLE", "INCOMPLETE"]


class Score(StrictModel):
    case_id: IdStr
    check_id: IdStr
    mean: float | None
    count: int = Field(ge=0)
    missing: int = Field(ge=0)


class Summary(StrictModel):
    run_id: IdStr
    basis_id: IdStr | None
    totals: Counts
    by_case: dict[str, Counts]
    changes: list[Delta]
    scores: list[Score]
    decision: Literal["BLOCKED", "INCOMPLETE", "REGRESSION", "FAILED", "CLEAR"]
    metric_version: Literal["v1"]


class Error(StrictModel):
    code: str = Field(min_length=1)
    message: str = Field(min_length=1)
    field: str | None
    retryable: bool


class HealthCheck(BaseModel):
    ok: bool
    detail: str | None = None


class HealthResponse(BaseModel):
    status: Literal["ok", "degraded"]
    checks: dict[str, HealthCheck]
