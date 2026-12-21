"""Exploration records: temporary, build-less evidence snapshots."""

from __future__ import annotations

from typing import Any

from sqlalchemy import BigInteger, CheckConstraint, ForeignKey, Index, Text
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
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    url: Mapped[str] = mapped_column(Text, nullable=False)
    goal: Mapped[str] = mapped_column(Text, nullable=False)
    stop_reason: Mapped[str] = mapped_column(Text, nullable=False)
    steps: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    missing_evidence: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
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
    decision: Mapped[str] = mapped_column(Text, nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
