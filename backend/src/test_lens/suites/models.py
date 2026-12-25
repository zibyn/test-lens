"""Suite identity and immutable suite versions."""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    Text,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from test_lens.shared.db import Base


class SuiteModel(Base):
    __tablename__ = "suites"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class SuiteVersionModel(Base):
    __tablename__ = "suite_versions"
    __table_args__ = (
        CheckConstraint("version >= 1", name="suite_versions_version_check"),
        CheckConstraint(
            "(source_exploration_id IS NULL) = (source_review_id IS NULL)",
            name="suite_versions_source_check",
        ),
        CheckConstraint(
            "request_sha IS NULL OR length(request_sha) = 64",
            name="suite_versions_request_sha_check",
        ),
        Index("suite_versions_history", "suite_id", text("version DESC")),
    )

    suite_id: Mapped[str] = mapped_column(ForeignKey("suites.id"), primary_key=True)
    version: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    spec: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    source_exploration_id: Mapped[str | None] = mapped_column(
        ForeignKey("explorations.id"), nullable=True
    )
    source_review_id: Mapped[str | None] = mapped_column(
        ForeignKey("exploration_reviews.id"), nullable=True
    )
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class SuiteDraftModel(Base):
    __tablename__ = "suite_drafts"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('checklist', 'discovery', 'manual')", name="suite_drafts_kind_check"
        ),
        CheckConstraint("revision >= 1", name="suite_drafts_revision_check"),
        CheckConstraint("base_version >= 0", name="suite_drafts_base_version_check"),
        CheckConstraint(
            "published_version IS NULL OR published_version >= 1",
            name="suite_drafts_published_version_check",
        ),
        CheckConstraint(
            "(source_exploration_id IS NULL) = (source_review_id IS NULL)",
            name="suite_drafts_source_check",
        ),
        Index("suite_drafts_updated", "updated_ms", "id"),
        Index("suite_drafts_source", "source_exploration_id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    kind: Mapped[str] = mapped_column(Text, nullable=False)
    content: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    target_suite_id: Mapped[str] = mapped_column(Text, nullable=False)
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="suite_drafts_owner_user_id_fkey"), nullable=True
    )
    base_version: Mapped[int] = mapped_column(Integer, nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False)
    source_exploration_id: Mapped[str | None] = mapped_column(
        ForeignKey("explorations.id"), nullable=True
    )
    source_review_id: Mapped[str | None] = mapped_column(
        ForeignKey("exploration_reviews.id"), nullable=True
    )
    published_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    updated_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class SuiteSuggestionRequestModel(Base):
    __tablename__ = "suite_suggestion_requests"
    __table_args__ = (
        CheckConstraint("length(goal) > 0", name="suite_suggestion_requests_goal_check"),
        CheckConstraint(
            "state IN ('QUEUED','RUNNING','COMPLETED','FAILED')",
            name="suite_suggestion_requests_state_check",
        ),
        CheckConstraint("epoch BETWEEN 0 AND 2", name="suite_suggestion_requests_epoch_check"),
        CheckConstraint(
            "(state IN ('COMPLETED','FAILED')) = (ended_ms IS NOT NULL)",
            name="suite_suggestion_requests_ended_check",
        ),
        CheckConstraint(
            "(state = 'RUNNING') = (lease_until_ms IS NOT NULL)",
            name="suite_suggestion_requests_lease_check",
        ),
        CheckConstraint(
            "state <> 'RUNNING' OR epoch > 0",
            name="suite_suggestion_requests_running_epoch_check",
        ),
        CheckConstraint(
            "(state = 'FAILED') = (error_code IS NOT NULL)",
            name="suite_suggestion_requests_error_check",
        ),
        CheckConstraint(
            "(state = 'COMPLETED') = (candidates IS NOT NULL)",
            name="suite_suggestion_requests_candidates_check",
        ),
        CheckConstraint(
            "candidates IS NULL OR jsonb_typeof(candidates) = 'array'",
            name="suite_suggestion_requests_candidates_type_check",
        ),
        CheckConstraint(
            "mode IN ('cases','checks')",
            name="suite_suggestion_requests_mode_check",
        ),
        CheckConstraint(
            "guidance IS NULL OR jsonb_typeof(guidance) = 'array'",
            name="suite_suggestion_requests_guidance_type_check",
        ),
        CheckConstraint(
            "(draft_id IS NULL) = (draft_revision IS NULL)",
            name="suite_suggestion_requests_draft_check",
        ),
        CheckConstraint(
            "request_sha IS NULL OR length(request_sha) = 64",
            name="suite_suggestion_requests_request_sha_check",
        ),
        Index("suite_suggestion_requests_state", "state", "created_ms", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    goal: Mapped[str] = mapped_column(Text, nullable=False)
    draft_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    draft_revision: Mapped[int | None] = mapped_column(Integer, nullable=True)
    mode: Mapped[str] = mapped_column(Text, nullable=False, default="cases", server_default="cases")
    context: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), nullable=True)
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="suite_suggestion_requests_owner_user_id_fkey"),
        nullable=True,
    )
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    state: Mapped[str] = mapped_column(Text, nullable=False, default="QUEUED")
    epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    worker_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    lease_until_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    dispatched_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    candidates: Mapped[list[dict[str, Any]] | None] = mapped_column(
        JSONB(none_as_null=True), nullable=True
    )
    guidance: Mapped[list[str] | None] = mapped_column(JSONB(none_as_null=True), nullable=True)
    model_version: Mapped[str | None] = mapped_column(Text, nullable=True)
    error_code: Mapped[str | None] = mapped_column(Text, nullable=True)
    error_message: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    started_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    ended_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
