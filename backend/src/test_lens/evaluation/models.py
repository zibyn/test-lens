"""Imported observations, per-trial results and sealed metric summaries."""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    ForeignKey,
    Integer,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from test_lens.shared.db import Base


class ObservationModel(Base):
    __tablename__ = "observations"
    __table_args__ = (
        UniqueConstraint("run_id", "source_id", name="observations_run_source_key"),
        CheckConstraint("rep BETWEEN 1 AND 10", name="observations_rep_check"),
        CheckConstraint("length(source_id) > 0", name="observations_source_check"),
    )

    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    case_id: Mapped[str] = mapped_column(Text, primary_key=True)
    row_id: Mapped[str] = mapped_column(Text, primary_key=True)
    rep: Mapped[int] = mapped_column(Integer, primary_key=True)
    source_id: Mapped[str] = mapped_column(Text, nullable=False)
    facts: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    evidence: Mapped[list[dict[str, Any]] | None] = mapped_column(JSONB, nullable=True)


class TrialResultModel(Base):
    __tablename__ = "trial_results"
    __table_args__ = (
        CheckConstraint("verdict IN ('PASS','FAIL','UNKNOWN')", name="trial_results_verdict_check"),
        CheckConstraint(
            "verdict = 'PASS' OR reason IS NOT NULL", name="trial_results_reason_check"
        ),
    )

    trial_id: Mapped[str] = mapped_column(ForeignKey("trials.id"), primary_key=True)
    verdict: Mapped[str] = mapped_column(Text, nullable=False)
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    checks: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    facts: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    source_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    blocked: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)


class SummaryModel(Base):
    __tablename__ = "summaries"

    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    totals: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    by_case: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    scores: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    metric_version: Mapped[str] = mapped_column(Text, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
