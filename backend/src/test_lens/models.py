"""SQLAlchemy models matching migration 002 (PostgreSQL adaptation of the contract)."""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    pass


class TargetModel(Base):
    __tablename__ = "targets"
    __table_args__ = (CheckConstraint("rev >= 1", name="targets_rev_check"),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    rev: Mapped[int] = mapped_column(Integer, primary_key=True)
    spec: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class SuiteModel(Base):
    __tablename__ = "suites"
    __table_args__ = (CheckConstraint("rev >= 1", name="suites_rev_check"),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    rev: Mapped[int] = mapped_column(Integer, primary_key=True)
    spec: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class RunModel(Base):
    __tablename__ = "runs"
    __table_args__ = (
        ForeignKeyConstraint(["target_id", "target_rev"], ["targets.id", "targets.rev"]),
        ForeignKeyConstraint(["suite_id", "suite_rev"], ["suites.id", "suites.rev"]),
        CheckConstraint("scope IN ('all','selected','failed')", name="runs_scope_check"),
        CheckConstraint("mode IN ('live','import')", name="runs_mode_check"),
        CheckConstraint("repeats BETWEEN 1 AND 10", name="runs_repeats_check"),
        CheckConstraint("expected BETWEEN 1 AND 1000", name="runs_expected_check"),
        CheckConstraint("length(request_sha) = 64", name="runs_request_sha_check"),
        CheckConstraint("length(comparison_sha) = 64", name="runs_comparison_sha_check"),
        CheckConstraint(
            "state IN ('QUEUED','RUNNING','CANCELLING','FINISHED','CANCELLED')",
            name="runs_state_check",
        ),
        CheckConstraint(
            "(state IN ('FINISHED','CANCELLED')) = (ended_ms IS NOT NULL)",
            name="runs_ended_check",
        ),
        CheckConstraint(
            "(scope = 'failed') = (parent_id IS NOT NULL)",
            name="runs_parent_check",
        ),
        CheckConstraint(
            "id IS DISTINCT FROM basis_id AND id IS DISTINCT FROM parent_id",
            name="runs_self_ref_check",
        ),
        Index("runs_history", "suite_id", text("created_ms DESC"), "id"),
        Index("runs_active", "state", "created_ms", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    request_key: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    request_sha: Mapped[str] = mapped_column(Text, nullable=False)
    target_id: Mapped[str] = mapped_column(Text, nullable=False)
    target_rev: Mapped[int] = mapped_column(Integer, nullable=False)
    suite_id: Mapped[str] = mapped_column(Text, nullable=False)
    suite_rev: Mapped[int] = mapped_column(Integer, nullable=False)
    basis_id: Mapped[str | None] = mapped_column(ForeignKey("runs.id"), nullable=True)
    parent_id: Mapped[str | None] = mapped_column(ForeignKey("runs.id"), nullable=True)
    scope: Mapped[str] = mapped_column(Text, nullable=False)
    mode: Mapped[str] = mapped_column(Text, nullable=False)
    repeats: Mapped[int] = mapped_column(Integer, nullable=False)
    expected: Mapped[int] = mapped_column(Integer, nullable=False)
    manifest: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    comparison_sha: Mapped[str] = mapped_column(Text, nullable=False)
    state: Mapped[str] = mapped_column(Text, nullable=False, default="QUEUED")
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    ended_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class TrialModel(Base):
    __tablename__ = "trials"
    __table_args__ = (
        UniqueConstraint("run_id", "case_id", "row_id", "rep", name="trials_run_case_row_rep_key"),
        CheckConstraint("rep BETWEEN 1 AND 10", name="trials_rep_check"),
        CheckConstraint(
            "state IN ('READY','RUNNING','DONE','CANCELLED')", name="trials_state_check"
        ),
        CheckConstraint("epoch BETWEEN 0 AND 2", name="trials_epoch_check"),
        CheckConstraint(
            "verdict IS NULL OR verdict IN ('PASS','FAIL','UNKNOWN')",
            name="trials_verdict_check",
        ),
        CheckConstraint(
            "(state = 'RUNNING') = (lease_until_ms IS NOT NULL)",
            name="trials_lease_check",
        ),
        CheckConstraint("state <> 'RUNNING' OR epoch > 0", name="trials_running_epoch_check"),
        CheckConstraint(
            "(state IN ('DONE','CANCELLED')) = (verdict IS NOT NULL)",
            name="trials_terminal_verdict_check",
        ),
        CheckConstraint(
            "(state IN ('DONE','CANCELLED')) = (result IS NOT NULL)",
            name="trials_terminal_result_check",
        ),
        CheckConstraint(
            "state <> 'CANCELLED' OR verdict = 'UNKNOWN'",
            name="trials_cancelled_verdict_check",
        ),
        CheckConstraint(
            "verdict IS NULL OR verdict = 'PASS' OR reason IS NOT NULL",
            name="trials_reason_check",
        ),
        Index("trials_ready", "state", "run_id", "id"),
        Index(
            "trials_due",
            "lease_until_ms",
            postgresql_where=text("state = 'RUNNING'"),
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), nullable=False)
    case_id: Mapped[str] = mapped_column(Text, nullable=False)
    row_id: Mapped[str] = mapped_column(Text, nullable=False)
    rep: Mapped[int] = mapped_column(Integer, nullable=False)
    state: Mapped[str] = mapped_column(Text, nullable=False, default="READY")
    epoch: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    lease_until_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    verdict: Mapped[str | None] = mapped_column(Text, nullable=True)
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    result: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)


class AttemptModel(Base):
    __tablename__ = "attempts"
    __table_args__ = (
        CheckConstraint("epoch IN (1,2)", name="attempts_epoch_check"),
        CheckConstraint(
            "state IN ('ACTIVE','COMPLETED','EXPIRED','CANCELLED')",
            name="attempts_state_check",
        ),
        CheckConstraint("(state = 'ACTIVE') = (ended_ms IS NULL)", name="attempts_ended_check"),
        Index(
            "one_active_attempt",
            "trial_id",
            unique=True,
            postgresql_where=text("state = 'ACTIVE'"),
        ),
    )

    trial_id: Mapped[str] = mapped_column(ForeignKey("trials.id"), primary_key=True)
    epoch: Mapped[int] = mapped_column(Integer, primary_key=True)
    worker_id: Mapped[str] = mapped_column(Text, nullable=False)
    state: Mapped[str] = mapped_column(Text, nullable=False, default="ACTIVE")
    started_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    dispatched_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    ended_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    error_code: Mapped[str | None] = mapped_column(Text, nullable=True)


class ArtifactModel(Base):
    __tablename__ = "artifacts"
    __table_args__ = (
        ForeignKeyConstraint(["trial_id", "epoch"], ["attempts.trial_id", "attempts.epoch"]),
        CheckConstraint("bytes BETWEEN 0 AND 10485760", name="artifacts_bytes_check"),
        CheckConstraint("length(sha256) = 64", name="artifacts_sha_check"),
        Index("artifact_trial", "trial_id", "epoch"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    trial_id: Mapped[str] = mapped_column(Text, nullable=False)
    epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    step_id: Mapped[str] = mapped_column(Text, nullable=False)
    media_type: Mapped[str] = mapped_column(Text, nullable=False)
    object_key: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    sha256: Mapped[str] = mapped_column(Text, nullable=False)
    bytes: Mapped[int] = mapped_column(Integer, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class ReportModel(Base):
    __tablename__ = "reports"

    run_id: Mapped[str] = mapped_column(ForeignKey("runs.id"), primary_key=True)
    summary: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    test_md: Mapped[str] = mapped_column(Text, nullable=False)
    analysis_md: Mapped[str] = mapped_column(Text, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
