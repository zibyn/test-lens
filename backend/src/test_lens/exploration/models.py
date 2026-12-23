"""Exploration records: temporary, build-less evidence snapshots."""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from test_lens.shared.db import Base


class ExplorationModel(Base):
    __tablename__ = "explorations"
    __table_args__ = (
        CheckConstraint("length(url) > 0", name="explorations_url_check"),
        CheckConstraint("length(goal) > 0", name="explorations_goal_check"),
        CheckConstraint("length(stop_reason) > 0", name="explorations_stop_check"),
        CheckConstraint("jsonb_typeof(steps) = 'array'", name="explorations_steps_check"),
        CheckConstraint(
            "jsonb_typeof(missing_evidence) = 'array'",
            name="explorations_missing_evidence_check",
        ),
        CheckConstraint(
            "request_sha IS NULL OR length(request_sha) = 64",
            name="explorations_request_sha_check",
        ),
        UniqueConstraint("exploration_request_id", name="explorations_exploration_request_id_key"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    goal: Mapped[str] = mapped_column(Text, nullable=False)
    stop_reason: Mapped[str] = mapped_column(Text, nullable=False)
    steps: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    missing_evidence: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    exploration_request_id: Mapped[str | None] = mapped_column(
        ForeignKey(
            "exploration_requests.id",
            name="explorations_exploration_request_id_fkey",
        ),
        nullable=True,
    )
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="explorations_owner_user_id_fkey"), nullable=True
    )
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class ExplorationRequestModel(Base):
    __tablename__ = "exploration_requests"
    __table_args__ = (
        CheckConstraint("length(url) > 0", name="exploration_requests_url_check"),
        CheckConstraint("length(goal) > 0", name="exploration_requests_goal_check"),
        CheckConstraint(
            "jsonb_typeof(authorized_origins) = 'array'",
            name="exploration_requests_origins_check",
        ),
        CheckConstraint(
            "jsonb_typeof(budget) = 'object'",
            name="exploration_requests_budget_check",
        ),
        CheckConstraint(
            "request_sha IS NULL OR length(request_sha) = 64",
            name="exploration_requests_request_sha_check",
        ),
        CheckConstraint(
            "retry_of_request_id IS NULL OR retry_of_request_id <> id",
            name="exploration_requests_retry_self_check",
        ),
        Index("exploration_requests_created", "created_ms", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    goal: Mapped[str] = mapped_column(Text, nullable=False)
    authorized_origins: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    budget: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    target_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="exploration_requests_owner_user_id_fkey"), nullable=True
    )
    retry_of_request_id: Mapped[str | None] = mapped_column(
        ForeignKey(
            "exploration_requests.id",
            name="exploration_requests_retry_of_request_id_fkey",
        ),
        nullable=True,
    )
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class ExplorationExecutionModel(Base):
    __tablename__ = "exploration_executions"
    __table_args__ = (
        CheckConstraint(
            "state IN ('QUEUED','RUNNING','PAUSING','CANCELLING','FINISHED','CANCELLED')",
            name="exploration_executions_state_check",
        ),
        CheckConstraint("epoch BETWEEN 0 AND 2", name="exploration_executions_epoch_check"),
        CheckConstraint(
            "(state IN ('FINISHED','CANCELLED')) = (ended_ms IS NOT NULL)",
            name="exploration_executions_ended_check",
        ),
        CheckConstraint(
            "(state IN ('RUNNING','PAUSING','CANCELLING')) = (lease_until_ms IS NOT NULL)",
            name="exploration_executions_lease_check",
        ),
        CheckConstraint(
            "state <> 'RUNNING' OR epoch > 0", name="exploration_executions_running_epoch_check"
        ),
        CheckConstraint(
            "jsonb_typeof(progress) = 'object'", name="exploration_executions_progress_check"
        ),
        CheckConstraint("model_calls >= 0", name="exploration_executions_model_calls_check"),
        Index("exploration_executions_state", "state", "created_ms", "request_id"),
    )

    request_id: Mapped[str] = mapped_column(
        ForeignKey(
            "exploration_requests.id",
            name="exploration_executions_request_id_fkey",
        ),
        primary_key=True,
    )
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="exploration_executions_owner_user_id_fkey"), nullable=True
    )
    target_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    state: Mapped[str] = mapped_column(Text, nullable=False, default="QUEUED")
    epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    worker_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    lease_until_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    dispatched_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    progress: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    model_version: Mapped[str | None] = mapped_column(Text, nullable=True)
    executor_version: Mapped[str | None] = mapped_column(Text, nullable=True)
    model_calls: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    stop_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    stop_detail: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    started_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    ended_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class ExplorationArtifactModel(Base):
    """Redacted screenshot owned directly by an exploration request (no trial FK)."""

    __tablename__ = "exploration_artifacts"
    __table_args__ = (
        CheckConstraint("epoch BETWEEN 1 AND 2", name="exploration_artifacts_epoch_check"),
        CheckConstraint("length(step_id) > 0", name="exploration_artifacts_step_check"),
        CheckConstraint("length(sha256) = 64", name="exploration_artifacts_sha_check"),
        CheckConstraint("bytes BETWEEN 0 AND 10485760", name="exploration_artifacts_bytes_check"),
        Index("exploration_artifacts_request_epoch", "request_id", "epoch"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    request_id: Mapped[str] = mapped_column(
        ForeignKey(
            "exploration_requests.id",
            name="exploration_artifacts_request_id_fkey",
        ),
        nullable=False,
    )
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="exploration_artifacts_owner_user_id_fkey"), nullable=True
    )
    epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    step_id: Mapped[str] = mapped_column(Text, nullable=False)
    media_type: Mapped[str] = mapped_column(Text, nullable=False)
    object_key: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    sha256: Mapped[str] = mapped_column(Text, nullable=False)
    bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class ExplorationBrowserSessionModel(Base):
    """Active hosted browser session bound to one exploration execution."""

    __tablename__ = "exploration_browser_sessions"
    __table_args__ = (
        CheckConstraint("epoch BETWEEN 1 AND 2", name="exploration_browser_sessions_epoch_check"),
        Index("exploration_browser_sessions_request_epoch", "request_id", "epoch"),
    )

    session_id: Mapped[str] = mapped_column(Text, primary_key=True)
    task_id: Mapped[str] = mapped_column(Text, nullable=False)
    request_id: Mapped[str] = mapped_column(
        ForeignKey(
            "exploration_requests.id",
            name="exploration_browser_sessions_request_id_fkey",
        ),
        nullable=False,
    )
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey(
            "users.id",
            name="exploration_browser_sessions_owner_user_id_fkey",
        ),
        nullable=True,
    )
    epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    deadline_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    lease_until_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    ended_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    end_reason: Mapped[str | None] = mapped_column(Text, nullable=True)


class ExplorationInteractionModel(Base):
    """Pending or resolved human interaction bound to one execution epoch."""

    __tablename__ = "exploration_interactions"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('question','manual')",
            name="exploration_interactions_kind_check",
        ),
        CheckConstraint(
            "state IN ('PENDING','ANSWERED','ENDED','EXPIRED','CANCELLED')",
            name="exploration_interactions_state_check",
        ),
        CheckConstraint(
            "epoch BETWEEN 1 AND 2",
            name="exploration_interactions_epoch_check",
        ),
        CheckConstraint(
            "length(question) > 0",
            name="exploration_interactions_question_check",
        ),
        CheckConstraint(
            "length(reason) > 0",
            name="exploration_interactions_reason_check",
        ),
        CheckConstraint(
            "jsonb_typeof(options) = 'array'",
            name="exploration_interactions_options_check",
        ),
        CheckConstraint(
            "intent IS NULL OR intent IN ('answer','end')",
            name="exploration_interactions_intent_check",
        ),
        CheckConstraint(
            "reply_sha IS NULL OR length(reply_sha) = 64",
            name="exploration_interactions_reply_sha_check",
        ),
        CheckConstraint(
            "(state = 'PENDING') = (resolved_ms IS NULL)",
            name="exploration_interactions_resolved_check",
        ),
        CheckConstraint(
            "expires_ms > created_ms",
            name="exploration_interactions_expiry_check",
        ),
        Index("exploration_interactions_request_created", "request_id", "created_ms", "id"),
        Index(
            "exploration_interactions_pending_key",
            "request_id",
            unique=True,
            postgresql_where=text("state = 'PENDING'"),
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    request_id: Mapped[str] = mapped_column(
        ForeignKey(
            "exploration_requests.id",
            name="exploration_interactions_request_id_fkey",
        ),
        nullable=False,
    )
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey(
            "users.id",
            name="exploration_interactions_owner_user_id_fkey",
        ),
        nullable=True,
    )
    epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    kind: Mapped[str] = mapped_column(Text, nullable=False)
    state: Mapped[str] = mapped_column(Text, nullable=False)
    question: Mapped[str] = mapped_column(Text, nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    options: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    intent: Mapped[str | None] = mapped_column(Text, nullable=True)
    reply_text: Mapped[str | None] = mapped_column(Text, nullable=True)
    reply_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    expires_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    resolved_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class ExplorationReviewModel(Base):
    __tablename__ = "exploration_reviews"
    __table_args__ = (
        CheckConstraint(
            "decision IN ('REJECTED', 'NEEDS_EVIDENCE', 'CONFIRMED')",
            name="exploration_reviews_decision_check",
        ),
        CheckConstraint("length(reason) > 0", name="exploration_reviews_reason_check"),
        CheckConstraint(
            "request_sha IS NULL OR length(request_sha) = 64",
            name="exploration_reviews_request_sha_check",
        ),
        Index("exploration_reviews_history", "exploration_id", "created_ms", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    exploration_id: Mapped[str] = mapped_column(ForeignKey("explorations.id"), nullable=False)
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="exploration_reviews_owner_user_id_fkey"), nullable=True
    )
    decision: Mapped[str] = mapped_column(Text, nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
