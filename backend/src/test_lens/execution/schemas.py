"""Run, trial, attempt and artifact API models."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import Field

from test_lens.evaluation.results import Verdict
from test_lens.reporting.gate import GateConclusion
from test_lens.shared.evidence import Evidence
from test_lens.shared.schemas import IdStr, StrictModel
from test_lens.suites.schemas import Row


class RunState(StrEnum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    CANCELLING = "CANCELLING"
    FINISHED = "FINISHED"
    CANCELLED = "CANCELLED"


class TrialState(StrEnum):
    READY = "READY"
    RUNNING = "RUNNING"
    DONE = "DONE"
    CANCELLED = "CANCELLED"


class AttemptState(StrEnum):
    ACTIVE = "ACTIVE"
    COMPLETED = "COMPLETED"
    EXPIRED = "EXPIRED"
    CANCELLED = "CANCELLED"


TERMINAL_RUN_STATES = frozenset({RunState.FINISHED, RunState.CANCELLED})
TERMINAL_TRIAL_STATES = frozenset({TrialState.DONE, TrialState.CANCELLED})
ACTIVE_RUN_STATES = frozenset({RunState.QUEUED, RunState.RUNNING})


class SuiteRef(StrictModel):
    id: IdStr
    version: int = Field(ge=1)


class SelectionPair(StrictModel):
    case_id: IdStr
    row_id: IdStr


class SelectionAll(StrictModel):
    kind: Literal["all"]


class SelectionSelected(StrictModel):
    kind: Literal["selected"]
    pairs: list[SelectionPair] = Field(min_length=1, max_length=1000)


class SelectionFailed(StrictModel):
    kind: Literal["failed"]
    parent_run_id: IdStr


RunSelection = Annotated[
    SelectionAll | SelectionSelected | SelectionFailed,
    Field(discriminator="kind"),
]


class SourceLive(StrictModel):
    kind: Literal["live"]


class SourceImported(StrictModel):
    kind: Literal["imported"]
    source_label: str = Field(min_length=1)


RunSource = Annotated[SourceLive | SourceImported, Field(discriminator="kind")]


class LiveRunRequest(StrictModel):
    system_id: IdStr
    build_id: IdStr
    environment_id: IdStr
    suite: SuiteRef
    repeats: int = Field(ge=1, le=10)
    selection: RunSelection
    target_id: IdStr | None = None
    device: str | None = Field(default=None, min_length=1, max_length=64)
    data_seed: int | str | None = None


class SystemRef(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)


class BuildRef(StrictModel):
    id: IdStr
    build: str = Field(min_length=1)
    commit: str | None


class EnvironmentRef(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    adapter: IdStr


class SuiteSnapshot(StrictModel):
    id: IdStr
    version: int = Field(ge=1)
    name: str = Field(min_length=1)


class TargetRef(StrictModel):
    id: IdStr
    name: str | None = None
    entry_url: str | None = None
    policy_version: str | None = None


class Run(StrictModel):
    id: IdStr
    state: RunState
    system: SystemRef
    build: BuildRef
    environment: EnvironmentRef | None
    target: TargetRef | None = None
    suite: SuiteSnapshot
    selection: RunSelection
    source: RunSource
    repeats: int = Field(ge=1, le=10)
    expected: int = Field(ge=1, le=1000)
    settled: int = Field(ge=0)
    created_ms: int = Field(ge=0)
    ended_ms: int | None


class RunOutcome(StrictModel):
    decision: GateConclusion
    passed: int = Field(ge=0)
    failed: int = Field(ge=0)
    unknown: int = Field(ge=0)
    unknown_checks: int | None = Field(default=None, ge=0)


class RunListItem(Run):
    outcome: RunOutcome | None
    mismatches: list[str]


class RunList(StrictModel):
    items: list[RunListItem]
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
    row: Row | None = None
    result: Result | None = None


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


class TrialDetail(StrictModel):
    trial: Trial
    row: Row
    result: Result | None
    evidence: list[Evidence] = Field(default_factory=list)
    attempts: list[Attempt]
    artifacts: list[Artifact]
    unknown_checks: int | None = Field(default=None, ge=0)
