"""Exploration records: temporary, build-less evidence snapshots."""

from __future__ import annotations

from typing import Any

from sqlalchemy import BigInteger, CheckConstraint, ForeignKey, Index, Text, UniqueConstraint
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
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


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
