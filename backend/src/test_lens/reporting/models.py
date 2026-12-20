"""Comparison snapshots and sealed run reports."""

from __future__ import annotations

from typing import Any

from sqlalchemy import BigInteger, CheckConstraint, ForeignKey, Text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from test_lens.shared.db import Base


class ComparisonModel(Base):
    __tablename__ = "comparisons"
    __table_args__ = (
        CheckConstraint("length(comparison_sha) = 64", name="comparisons_sha_check"),
        CheckConstraint("run_id <> basis_run_id", name="comparisons_self_ref_check"),
    )

    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    basis_run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    comparison_sha: Mapped[str] = mapped_column(Text, nullable=False)
    changes: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class ReportModel(Base):
    __tablename__ = "reports"

    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    gate_decision: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    test_md: Mapped[str] = mapped_column(Text, nullable=False)
    analysis_md: Mapped[str] = mapped_column(Text, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
