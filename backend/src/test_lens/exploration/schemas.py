"""Exploration record API models."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import Field, StrictInt, StringConstraints, ValidationInfo, field_validator

from test_lens.shared.evidence import Evidence
from test_lens.shared.schemas import IdStr, StrictModel


def canonical_http_url(value: str) -> str:
    trimmed = value.strip()
    parts = urlsplit(trimmed)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not parts.netloc:
        raise ValueError("探索网址必须是 http 或 https 地址")
    if parts.username is not None or parts.password is not None:
        raise ValueError("探索网址不能包含账号或密码")
    host = (parts.hostname or "").lower()
    if not host:
        raise ValueError("探索网址缺少主机")
    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError("探索网址端口无效") from exc
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        port = None
    if ":" in host:
        host = f"[{host}]"
    netloc = host + (f":{port}" if port is not None else "")
    path = parts.path or "/"
    query = f"?{parts.query}" if parts.query else ""
    fragment = f"#{parts.fragment}" if parts.fragment else ""
    return f"{scheme}://{netloc}{path}{query}{fragment}"


def http_url_origin(value: str) -> str:
    parts = urlsplit(canonical_http_url(value))
    return f"{parts.scheme}://{parts.netloc}"


def http_origin(value: str) -> str:
    trimmed = value.strip()
    parts = urlsplit(trimmed)
    scheme = parts.scheme.lower()
    if scheme not in ("http", "https") or not parts.netloc:
        raise ValueError("授权来源必须是 http 或 https 来源")
    if parts.username is not None or parts.password is not None:
        raise ValueError("授权来源不能包含账号或密码")
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        raise ValueError("授权来源只能是协议与主机")
    host = (parts.hostname or "").lower()
    if not host:
        raise ValueError("授权来源缺少主机")
    try:
        port = parts.port
    except ValueError as exc:
        raise ValueError("授权来源端口无效") from exc
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        port = None
    if ":" in host:
        host = f"[{host}]"
    return f"{scheme}://{host}" + (f":{port}" if port is not None else "")


class ExplorationListItem(StrictModel):
    id: IdStr
    url: str
    goal: str
    stop_reason: str
    exploration_request_id: IdStr | None = None
    sources: list[str]
    steps_count: int = Field(ge=0)
    missing_evidence_count: int = Field(ge=0)
    latest_review: ExplorationReview | None = None
    created_ms: int = Field(ge=0)


class ExplorationList(StrictModel):
    items: list[ExplorationListItem]
    total: int = Field(ge=0)


class ExplorationArtifact(StrictModel):
    id: IdStr
    step_id: str = Field(min_length=1, max_length=200)
    epoch: int = Field(ge=1, le=2)
    media_type: str = Field(min_length=1)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    bytes: int = Field(ge=0, le=10_485_760)


class SafeLocator(StrictModel):
    role: (
        Literal[
            "button",
            "link",
            "summary",
            "checkbox",
            "radio",
            "tab",
            "menuitem",
            "textbox",
        ]
        | None
    ) = None
    name: str | None = Field(default=None, max_length=120)
    testid: str | None = Field(default=None, max_length=128)
    label: str | None = Field(default=None, max_length=120, exclude_if=lambda value: value is None)
    placeholder: str | None = Field(
        default=None, max_length=120, exclude_if=lambda value: value is None
    )
    nth: int | None = Field(default=None, ge=0, le=9999, exclude_if=lambda value: value is None)


class SafeAction(StrictModel):
    step: int = Field(ge=1)
    action: Literal["open", "click", "read", "fill", "press", "select", "check", "hover", "wait"]
    path: str | None = Field(default=None, min_length=1, max_length=2048)
    locator: SafeLocator | None = None
    value: str | None = Field(default=None, max_length=1000, exclude_if=lambda value: value is None)
    label: str | None = Field(default=None, max_length=200, exclude_if=lambda value: value is None)
    checked: bool | None = Field(default=None, exclude_if=lambda value: value is None)
    key: str | None = Field(default=None, max_length=32, exclude_if=lambda value: value is None)


class ReviewDecision(StrEnum):
    REJECTED = "REJECTED"
    NEEDS_EVIDENCE = "NEEDS_EVIDENCE"
    CONFIRMED = "CONFIRMED"


class ExplorationReviewStatus(StrEnum):
    PENDING = "PENDING"
    REJECTED = "REJECTED"
    NEEDS_EVIDENCE = "NEEDS_EVIDENCE"
    CONFIRMED = "CONFIRMED"


class ExplorationConclusionStatus(StrEnum):
    VERIFIED = "VERIFIED"
    UNVERIFIED = "UNVERIFIED"
    NOT_REACHED = "NOT_REACHED"
    NOT_RECORDED = "NOT_RECORDED"


class ExplorationAttachmentStatus(StrEnum):
    AVAILABLE = "AVAILABLE"
    MISSING = "MISSING"
    EXPIRED = "EXPIRED"
    UNAVAILABLE = "UNAVAILABLE"
    NONE = "NONE"


class ExplorationCleanupStatus(StrEnum):
    SUCCEEDED = "SUCCEEDED"
    FAILED = "FAILED"
    NOT_CONFIGURED = "NOT_CONFIGURED"


class ExplorationExecutionSummary(StrictModel):
    state: ExplorationExecutionState | None = None
    stop_reason: str = Field(min_length=1)
    stop_detail: str | None = None


class ExplorationConclusion(StrictModel):
    status: ExplorationConclusionStatus
    goal_reached: bool | None = None
    text: str | None = None
    basis: str | None = None
    reason: str | None = None


class ExplorationEvidenceRef(StrictModel):
    step: int = Field(ge=1)
    object: str
    source: str
    attachment_ref: str | None = None
    attachment_status: ExplorationAttachmentStatus
    missing_reason: str | None = None
    read_value: str | None = Field(default=None, max_length=500)
    result_material: bool = False


class ExplorationFinding(StrictModel):
    text: str = Field(min_length=1, max_length=500)
    steps: list[int] = Field(min_length=1)
    evidence: list[ExplorationEvidenceRef]
    action_only: bool = False


class ExplorationEvidenceGap(StrictModel):
    step: int | None = Field(default=None, ge=1)
    reason: str = Field(min_length=1, max_length=500)


class ExplorationManualInterval(StrictModel):
    step: int = Field(ge=1)
    started_ms: int = Field(ge=0)
    ended_ms: int = Field(ge=0)
    duration_ms: int = Field(ge=0)
    result: str
    control_used: bool = False
    direction: str | None = None


class ExplorationReplayGap(StrictModel):
    step: int = Field(ge=1)
    reason: str = Field(min_length=1, max_length=500)
    result: str


class ExplorationCleanup(StrictModel):
    status: ExplorationCleanupStatus
    detail: str | None = None


class ExplorationReport(StrictModel):
    execution: ExplorationExecutionSummary
    conclusion: ExplorationConclusion
    review_status: ExplorationReviewStatus = ExplorationReviewStatus.PENDING
    confirmation_block_reason: str | None = None
    latest_review_id: IdStr | None = None
    findings: list[ExplorationFinding] = Field(default_factory=list)
    unverified: list[str] = Field(default_factory=list)
    evidence_gaps: list[ExplorationEvidenceGap] = Field(default_factory=list)
    manual_interventions: list[ExplorationManualInterval] = Field(default_factory=list)
    replay_gaps: list[ExplorationReplayGap] = Field(default_factory=list)
    cleanup: ExplorationCleanup


class Exploration(StrictModel):
    id: IdStr
    url: str
    goal: str
    stop_reason: str
    exploration_request_id: IdStr | None = None
    sources: list[str]
    steps: list[Evidence]
    missing_evidence: list[str]
    artifacts: list[ExplorationArtifact] = Field(default_factory=list)
    safe_actions: list[SafeAction] = Field(default_factory=list)
    reviews: list[ExplorationReview] = Field(default_factory=list)
    report: ExplorationReport
    created_ms: int = Field(ge=0)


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


class ExplorationBudget(StrictModel):
    max_steps: StrictInt = Field(ge=1, le=100)
    max_model_calls: StrictInt = Field(ge=0, le=100)
    max_duration_ms: StrictInt = Field(ge=1, le=3_600_000)
    # 新增的可选自动执行预算；缺省时沿用旧的总时长语义，人工上限为总时长与自动预算的差值。
    max_auto_duration_ms: StrictInt | None = Field(
        default=None, ge=1, le=3_600_000, exclude_if=lambda value: value is None
    )

    @field_validator("max_auto_duration_ms")
    @classmethod
    def _auto_within_total(cls, value: int | None, info: ValidationInfo) -> int | None:
        total = info.data.get("max_duration_ms")
        if value is not None and isinstance(total, int) and value > total:
            raise ValueError("自动执行时长不能超过总时长")
        return value


OriginText = Annotated[str, StringConstraints(min_length=1, max_length=512)]


class SaveExplorationRequest(StrictModel):
    url: str = Field(min_length=1, max_length=2048)
    goal: str = Field(min_length=1, max_length=4000)
    authorized_origins: list[OriginText] = Field(min_length=1, max_length=20)
    budget: ExplorationBudget | None = None
    target_id: IdStr | None = None
    retry_of_request_id: IdStr | None = None

    @field_validator("url")
    @classmethod
    def _validated_url(cls, value: str) -> str:
        canonical_http_url(value)
        return value.strip()

    @field_validator("goal")
    @classmethod
    def _goal(cls, value: str) -> str:
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("探索目标不能为空")
        return trimmed

    @field_validator("authorized_origins")
    @classmethod
    def _origins(cls, values: list[str]) -> list[str]:
        normalized = [http_origin(value) for value in values]
        return list(dict.fromkeys(normalized))


class ExplorationExecutionState(StrEnum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    PAUSING = "PAUSING"
    CANCELLING = "CANCELLING"
    FINISHED = "FINISHED"
    CANCELLED = "CANCELLED"


class ExplorationRequestStatus(StrEnum):
    SAVED = "SAVED"
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    STOPPED = "STOPPED"
    RESULT = "RESULT"


class ExplorationTimelineEntry(StrictModel):
    seq: int = Field(ge=1)
    kind: Literal["action", "notice", "stop"]
    action: str = Field(min_length=1, max_length=80)
    target: str = Field(default="", max_length=240)
    detail: str = Field(default="", max_length=600)
    evidence_step: int | None = Field(default=None, ge=1)


class ExplorationProgress(StrictModel):
    steps: int = Field(ge=0, le=1000)
    model_calls: int = Field(ge=0, le=1000)
    last_action: str | None = Field(default=None, max_length=200)
    timeline: list[ExplorationTimelineEntry] = Field(
        default_factory=list, exclude_if=lambda value: not value
    )


class ExplorationStage(StrEnum):
    SAVED = "SAVED"
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    PAUSING = "PAUSING"
    WAITING_LOGIN = "WAITING_LOGIN"
    WAITING_INFO = "WAITING_INFO"
    STOPPING = "STOPPING"
    STOPPED = "STOPPED"
    FINISHED = "FINISHED"


class ExplorationAttentionKind(StrEnum):
    LOGIN = "login"
    QUESTION = "question"
    MANUAL = "manual"


class ExplorationAttentionAction(StrEnum):
    TAKEOVER_LOGIN = "takeover_login"
    RECONNECT_LOGIN = "reconnect_login"
    ANSWER_QUESTION = "answer_question"
    TAKEOVER_PAGE = "takeover_page"


class ExplorationAttention(StrictModel):
    kind: ExplorationAttentionKind
    expires_ms: int = Field(ge=0)
    remaining_ms: int = Field(ge=0)
    action: ExplorationAttentionAction
    state: Literal["waiting", "controlling", "frozen", "verifying"] | None = None
    interaction_id: IdStr | None = Field(default=None, exclude_if=lambda value: value is None)
    question: str | None = Field(default=None, exclude_if=lambda value: value is None)
    reason: str | None = Field(default=None, exclude_if=lambda value: value is None)
    options: list[str] | None = Field(default=None, exclude_if=lambda value: value is None)


class ExplorationInteractionIntent(StrEnum):
    ANSWER = "answer"
    END = "end"


class ExplorationInteractionReply(StrictModel):
    intent: ExplorationInteractionIntent = ExplorationInteractionIntent.ANSWER
    text: str | None = Field(default=None, max_length=1000)


class ExplorationExecution(StrictModel):
    request_id: IdStr
    state: ExplorationExecutionState
    epoch: int = Field(ge=0, le=2)
    lease_until_ms: int | None
    dispatched_ms: int | None
    progress: ExplorationProgress
    model_version: str | None = None
    executor_version: str | None = None
    stop_reason: str | None = None
    stop_detail: str | None = None
    created_ms: int = Field(ge=0)
    started_ms: int | None
    ended_ms: int | None


class ExplorationRequestResult(StrictModel):
    id: IdStr
    stop_reason: str
    latest_review: ExplorationReview | None = None
    created_ms: int = Field(ge=0)


class ExplorationRequest(StrictModel):
    id: IdStr
    url: str
    goal: str
    authorized_origins: list[str]
    budget: ExplorationBudget
    target_id: IdStr | None = None
    retry_of_request_id: IdStr | None = None
    status: ExplorationRequestStatus
    stage: ExplorationStage
    attention: ExplorationAttention | None = None
    execution: ExplorationExecution | None = None
    result: ExplorationRequestResult | None = None
    created_ms: int = Field(ge=0)


class ExplorationRequestList(StrictModel):
    items: list[ExplorationRequest]
    total: int = Field(ge=0)
