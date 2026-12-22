"""Comparison snapshots and sealed run reports."""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Index,
    Text,
    UniqueConstraint,
)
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


class FindingModel(Base):
    __tablename__ = "findings"
    __table_args__ = (
        UniqueConstraint(
            "origin_run_id",
            "origin_trial_id",
            "origin_check_id",
            name="findings_origin_key",
        ),
        CheckConstraint("length(title) > 0", name="findings_title_check"),
        CheckConstraint(
            "request_sha IS NULL OR length(request_sha) = 64",
            name="findings_request_sha_check",
        ),
        Index("findings_origin_run", "origin_run_id", "created_ms", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="findings_owner_user_id_fkey"), nullable=True
    )
    origin_run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), nullable=False)
    origin_trial_id: Mapped[str] = mapped_column(ForeignKey("trials.id"), nullable=False)
    origin_check_id: Mapped[str] = mapped_column(Text, nullable=False)
    case_id: Mapped[str] = mapped_column(Text, nullable=False)
    row_id: Mapped[str] = mapped_column(Text, nullable=False)
    title: Mapped[str] = mapped_column(Text, nullable=False)
    review_note: Mapped[str] = mapped_column(Text, nullable=False)
    assignee: Mapped[str | None] = mapped_column(Text, nullable=True)
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class FindingRetestModel(Base):
    __tablename__ = "finding_retests"
    __table_args__ = (
        UniqueConstraint("finding_id", "run_id", name="finding_retests_run_key"),
        CheckConstraint(
            "request_sha IS NULL OR length(request_sha) = 64",
            name="finding_retests_request_sha_check",
        ),
        Index("finding_retests_run", "run_id", "created_ms", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    finding_id: Mapped[str] = mapped_column(ForeignKey("findings.id"), nullable=False)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), nullable=False)
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
