"""Execution models: runs, trials, attempts and artifacts."""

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
from sqlalchemy.orm import Mapped, mapped_column

from test_lens.shared.db import Base


class RunModel(Base):
    __tablename__ = "runs"
    __table_args__ = (
        ForeignKeyConstraint(
            ["suite_id", "suite_version"], ["suite_versions.suite_id", "suite_versions.version"]
        ),
        CheckConstraint(
            "selection_kind IN ('all','selected','failed')", name="runs_selection_kind_check"
        ),
        CheckConstraint("source_kind IN ('live','imported')", name="runs_source_kind_check"),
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
            "(source_kind = 'imported') = (source_label IS NOT NULL)",
            name="runs_source_label_check",
        ),
        CheckConstraint(
            "(source_kind = 'live') = (environment_id IS NOT NULL)",
            name="runs_environment_check",
        ),
        CheckConstraint(
            "(selection_kind = 'failed') = (parent_run_id IS NOT NULL)",
            name="runs_parent_check",
        ),
        CheckConstraint(
            "(selection_kind = 'selected') = (selection_pairs IS NOT NULL)",
            name="runs_pairs_check",
        ),
        CheckConstraint(
            "selection_pairs IS NULL OR jsonb_array_length(selection_pairs) >= 1",
            name="runs_pairs_nonempty_check",
        ),
        CheckConstraint("id IS DISTINCT FROM parent_run_id", name="runs_self_ref_check"),
        Index("runs_history", "suite_id", text("created_ms DESC"), "id"),
        Index("runs_active", "state", "created_ms", "id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    request_key: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    request_sha: Mapped[str] = mapped_column(Text, nullable=False)
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="runs_owner_user_id_fkey"), nullable=True
    )
    system_id: Mapped[str] = mapped_column(ForeignKey("systems.id"), nullable=False)
    build_id: Mapped[str] = mapped_column(ForeignKey("builds.id"), nullable=False)
    environment_id: Mapped[str | None] = mapped_column(ForeignKey("environments.id"), nullable=True)
    suite_id: Mapped[str] = mapped_column(Text, nullable=False)
    suite_version: Mapped[int] = mapped_column(Integer, nullable=False)
    selection_kind: Mapped[str] = mapped_column(Text, nullable=False)
    selection_pairs: Mapped[list[dict[str, Any]] | None] = mapped_column(
        JSONB(none_as_null=True), nullable=True
    )
    parent_run_id: Mapped[str | None] = mapped_column(ForeignKey("runs.id"), nullable=True)
    source_kind: Mapped[str] = mapped_column(Text, nullable=False)
    source_label: Mapped[str | None] = mapped_column(Text, nullable=True)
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
            "(state = 'RUNNING') = (lease_until_ms IS NOT NULL)",
            name="trials_lease_check",
        ),
        CheckConstraint("state <> 'RUNNING' OR epoch > 0", name="trials_running_epoch_check"),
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


class BrowserSessionModel(Base):
    """Active hosted browser session bound to one trial attempt."""

    __tablename__ = "browser_sessions"
    __table_args__ = (
        CheckConstraint("epoch BETWEEN 1 AND 2", name="browser_sessions_epoch_check"),
        Index("browser_sessions_trial_epoch", "trial_id", "epoch"),
    )

    session_id: Mapped[str] = mapped_column(Text, primary_key=True)
    task_id: Mapped[str] = mapped_column(Text, nullable=False)
    run_id: Mapped[str] = mapped_column(
        ForeignKey("runs.id", name="browser_sessions_run_id_fkey"), nullable=False
    )
    trial_id: Mapped[str] = mapped_column(
        ForeignKey("trials.id", name="browser_sessions_trial_id_fkey"), nullable=False
    )
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="browser_sessions_owner_user_id_fkey"), nullable=True
    )
    epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    deadline_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    lease_until_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    ended_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    end_reason: Mapped[str | None] = mapped_column(Text, nullable=True)


class BrowserLoginSessionModel(Base):
    """Manual login handoff state bound to one active browser session."""

    __tablename__ = "browser_login_sessions"
    __table_args__ = (
        CheckConstraint("kind IN ('run','exploration')", name="browser_login_sessions_kind_check"),
        CheckConstraint("mode IN ('login','manual')", name="browser_login_sessions_mode_check"),
        CheckConstraint(
            "state IN ('waiting','controlling','frozen','verifying','verified',"
            "'expired','cancelled')",
            name="browser_login_sessions_state_check",
        ),
        CheckConstraint("generation >= 0", name="browser_login_sessions_generation_check"),
        CheckConstraint("input_seq >= 0", name="browser_login_sessions_input_seq_check"),
        Index("browser_login_sessions_state", "state", "wait_expires_ms"),
    )

    session_id: Mapped[str] = mapped_column(Text, primary_key=True)
    task_id: Mapped[str] = mapped_column(Text, nullable=False)
    kind: Mapped[str] = mapped_column(Text, nullable=False)
    mode: Mapped[str] = mapped_column(Text, nullable=False, default="login", server_default="login")
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="browser_login_sessions_owner_user_id_fkey"), nullable=True
    )
    epoch: Mapped[int] = mapped_column(Integer, nullable=False)
    state: Mapped[str] = mapped_column(Text, nullable=False, default="waiting")
    generation: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    controller_connection: Mapped[str | None] = mapped_column(Text, nullable=True)
    input_seq: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    wait_started_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    wait_expires_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    total_deadline_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    control_expires_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    reconnect_until_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    updated_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    ended_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)
