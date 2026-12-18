"""Worker runtime: leasing, execution, recovery and run finalization."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import shutil
import signal
import sys
import tempfile
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from redis.asyncio import Redis
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens import storage
from test_lens.config import settings
from test_lens.db import async_session_factory
from test_lens.domain.canonical import canonical_json
from test_lens.domain.compiler import resolve_path
from test_lens.domain.errors import ProtocolError
from test_lens.domain.evaluation import evaluate, summarize
from test_lens.domain.registry import registry, validate_output
from test_lens.domain.reports import render_analysis, render_test
from test_lens.models import (
    ArtifactModel,
    AttemptModel,
    ReportModel,
    RunModel,
    SuiteModel,
    TrialModel,
)

logger = logging.getLogger(__name__)

HEARTBEAT_KEY = "test-lens:worker:heartbeat"
ALLOWED_MEDIA_TYPES = frozenset({"application/json", "text/plain", "image/png", "image/jpeg"})
SECRET_KEYS = frozenset(
    {
        "password",
        "passwd",
        "secret",
        "token",
        "access_token",
        "refresh_token",
        "authorization",
        "cookie",
        "api_key",
        "apikey",
    }
)


def now_ms() -> int:
    return int(time.time() * 1000)


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


def minimal_result(facts: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "facts": facts or {},
        "checks": [],
        "source_id": None,
        "blocked": False,
    }


@dataclass(frozen=True)
class Lease:
    trial_id: str
    run_id: str
    epoch: int
    worker_id: str
    lease_until_ms: int


@dataclass(frozen=True)
class ClaimCandidate:
    trial_id: str
    run_id: str
    case_id: str
    epoch: int
    pools: frozenset[str]


@dataclass(frozen=True)
class PendingArtifact:
    id: str
    step_id: str
    epoch: int
    media_type: str
    object_key: str
    sha256: str
    bytes: int
    created_ms: int


@dataclass
class TrialOutcome:
    state: str
    verdict: str
    reason: str | None
    result: dict[str, Any]
    attempt_state: str = "COMPLETED"
    error_code: str | None = None
    artifacts: list[PendingArtifact] = field(default_factory=list)


def _is_lock_error(exc: BaseException) -> bool:
    return isinstance(exc, DBAPIError) and (
        "lock timeout" in str(exc).lower() or "lock_timeout" in str(exc).lower()
    )


def _set_lock_timeout() -> Any:
    return text("SET LOCAL lock_timeout = '5000ms'")


async def claim_next(
    worker_id: str,
    now_ms_value: int,
    accept: Callable[[ClaimCandidate], bool] | None = None,
) -> Lease | None:
    """Atomically claim the oldest READY trial that the caller can accept."""
    async with async_session_factory() as session:
        rows = await session.execute(
            text(
                """
                SELECT t.id AS trial_id, t.run_id, t.case_id, t.epoch, r.manifest
                FROM trials t
                JOIN runs r ON r.id = t.run_id
                WHERE t.state = 'READY' AND t.epoch < 2
                  AND r.state IN ('QUEUED', 'RUNNING')
                ORDER BY r.created_ms, r.id, t.id
                LIMIT 200
                """
            )
        )
        candidates: list[ClaimCandidate] = []
        for row in rows:
            manifest = row.manifest if isinstance(row.manifest, dict) else {}
            pools = frozenset(manifest.get("case_pools", {}).get(row.case_id, []))
            candidates.append(
                ClaimCandidate(
                    trial_id=row.trial_id,
                    run_id=row.run_id,
                    case_id=row.case_id,
                    epoch=row.epoch,
                    pools=pools,
                )
            )

    for candidate in candidates:
        if accept is not None and not accept(candidate):
            continue
        lease = await _try_claim(candidate.trial_id, worker_id, now_ms_value)
        if lease is not None:
            return lease
    return None


async def _try_claim(trial_id: str, worker_id: str, now_ms_value: int) -> Lease | None:
    lease_until = now_ms_value + settings.lease_ms
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await session.execute(_set_lock_timeout())
                result = await session.execute(
                    text(
                        """
                        UPDATE trials
                        SET state = 'RUNNING', epoch = epoch + 1,
                            lease_until_ms = :lease_until
                        WHERE id = :trial_id AND state = 'READY' AND epoch < 2
                          AND EXISTS (
                            SELECT 1 FROM runs r
                            WHERE r.id = trials.run_id
                              AND r.state IN ('QUEUED', 'RUNNING')
                          )
                        RETURNING run_id, epoch
                        """
                    ),
                    {"trial_id": trial_id, "lease_until": lease_until},
                )
                row = result.first()
                if row is None:
                    return None
                run_id, epoch = row.run_id, int(row.epoch)
                await session.execute(
                    text(
                        """
                        INSERT INTO attempts
                            (trial_id, epoch, worker_id, state, started_ms)
                        VALUES (:trial_id, :epoch, :worker_id, 'ACTIVE', :now)
                        """
                    ),
                    {
                        "trial_id": trial_id,
                        "epoch": epoch,
                        "worker_id": worker_id,
                        "now": now_ms_value,
                    },
                )
                await session.execute(
                    text(
                        """
                        UPDATE runs SET state = 'RUNNING'
                        WHERE id = :run_id AND state = 'QUEUED'
                        """
                    ),
                    {"run_id": run_id},
                )
                return Lease(
                    trial_id=trial_id,
                    run_id=run_id,
                    epoch=epoch,
                    worker_id=worker_id,
                    lease_until_ms=lease_until,
                )
    except (IntegrityError, DBAPIError) as exc:
        if _is_lock_error(exc):
            logger.info("claim lock busy, retry later")
        else:
            logger.warning("claim failed for %s: %s", trial_id, exc)
        return None


async def mark_dispatched(lease: Lease, now_ms_value: int) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await session.execute(_set_lock_timeout())
                result = await session.execute(
                    text(
                        """
                        UPDATE attempts a
                        SET dispatched_ms = :now
                        WHERE a.trial_id = :trial_id AND a.epoch = :epoch
                          AND a.worker_id = :worker_id AND a.state = 'ACTIVE'
                          AND a.dispatched_ms IS NULL
                          AND EXISTS (
                            SELECT 1 FROM trials t
                            JOIN runs r ON r.id = t.run_id
                            WHERE t.id = a.trial_id AND t.state = 'RUNNING'
                              AND t.epoch = :epoch AND t.lease_until_ms > :now
                              AND r.state IN ('QUEUED', 'RUNNING')
                          )
                        """
                    ),
                    {
                        "now": now_ms_value,
                        "trial_id": lease.trial_id,
                        "epoch": lease.epoch,
                        "worker_id": lease.worker_id,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("mark_dispatched failed for %s: %s", lease.trial_id, exc)
        return False


async def renew_lease(lease: Lease, now_ms_value: int) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await session.execute(_set_lock_timeout())
                result = await session.execute(
                    text(
                        """
                        UPDATE trials SET lease_until_ms = :lease_until
                        WHERE id = :trial_id AND state = 'RUNNING' AND epoch = :epoch
                          AND lease_until_ms > :now
                          AND EXISTS (
                            SELECT 1 FROM attempts a
                            WHERE a.trial_id = trials.id AND a.epoch = :epoch
                              AND a.state = 'ACTIVE' AND a.worker_id = :worker_id
                          )
                          AND EXISTS (
                            SELECT 1 FROM runs r
                            WHERE r.id = trials.run_id
                              AND r.state IN ('QUEUED', 'RUNNING', 'CANCELLING')
                          )
                        """
                    ),
                    {
                        "lease_until": now_ms_value + settings.lease_ms,
                        "trial_id": lease.trial_id,
                        "epoch": lease.epoch,
                        "now": now_ms_value,
                        "worker_id": lease.worker_id,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("renew failed for %s: %s", lease.trial_id, exc)
        return False


async def commit_trial(lease: Lease, outcome: TrialOutcome, now_ms_value: int) -> bool:
    """T4: persist judgement, attempts and artifact index in one transaction."""
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await session.execute(_set_lock_timeout())
                result = await session.execute(
                    text(
                        """
                        UPDATE trials
                        SET state = :state, verdict = :verdict, reason = :reason,
                            result = CAST(:result AS jsonb), lease_until_ms = NULL
                        WHERE id = :trial_id AND state = 'RUNNING' AND epoch = :epoch
                          AND lease_until_ms > :now
                          AND EXISTS (
                            SELECT 1 FROM attempts a
                            WHERE a.trial_id = trials.id AND a.epoch = :epoch
                              AND a.state = 'ACTIVE' AND a.worker_id = :worker_id
                          )
                          AND EXISTS (
                            SELECT 1 FROM runs r
                            WHERE r.id = trials.run_id
                              AND r.state IN ('QUEUED', 'RUNNING', 'CANCELLING')
                          )
                        """
                    ),
                    {
                        "state": outcome.state,
                        "verdict": outcome.verdict,
                        "reason": outcome.reason,
                        "result": canonical_json(outcome.result),
                        "trial_id": lease.trial_id,
                        "epoch": lease.epoch,
                        "now": now_ms_value,
                        "worker_id": lease.worker_id,
                    },
                )
                if getattr(result, "rowcount", 0) != 1:
                    return False
                attempt_result = await session.execute(
                    text(
                        """
                        UPDATE attempts
                        SET state = :state, ended_ms = :now, error_code = :error_code
                        WHERE trial_id = :trial_id AND epoch = :epoch
                          AND state = 'ACTIVE' AND worker_id = :worker_id
                        """
                    ),
                    {
                        "state": outcome.attempt_state,
                        "now": now_ms_value,
                        "error_code": outcome.error_code,
                        "trial_id": lease.trial_id,
                        "epoch": lease.epoch,
                        "worker_id": lease.worker_id,
                    },
                )
                if getattr(attempt_result, "rowcount", 0) != 1:
                    return False
                for artifact in outcome.artifacts:
                    session.add(
                        ArtifactModel(
                            id=artifact.id,
                            trial_id=lease.trial_id,
                            epoch=lease.epoch,
                            step_id=artifact.step_id,
                            media_type=artifact.media_type,
                            object_key=artifact.object_key,
                            sha256=artifact.sha256,
                            bytes=artifact.bytes,
                            created_ms=artifact.created_ms,
                        )
                    )
                await session.flush()
                return True
    except (IntegrityError, DBAPIError) as exc:
        if _is_lock_error(exc):
            logger.info("commit lock busy for %s", lease.trial_id)
        else:
            logger.warning("commit failed for %s: %s", lease.trial_id, exc)
        return False


async def release_undispatched(
    lease: Lease, now_ms_value: int, error_code: str = "START_FAILED"
) -> None:
    """End an attempt that failed before any external call was authorised."""
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await session.execute(_set_lock_timeout())
                trial_row = (
                    await session.execute(
                        text(
                            """
                            SELECT t.state, t.epoch, r.state AS run_state
                            FROM trials t JOIN runs r ON r.id = t.run_id
                            WHERE t.id = :trial_id FOR UPDATE OF t
                            """
                        ),
                        {"trial_id": lease.trial_id},
                    )
                ).first()
                if (
                    trial_row is None
                    or trial_row.state != "RUNNING"
                    or int(trial_row.epoch) != lease.epoch
                ):
                    return
                attempt_row = (
                    await session.execute(
                        text(
                            """
                            SELECT state, dispatched_ms FROM attempts
                            WHERE trial_id = :trial_id AND epoch = :epoch
                              AND worker_id = :worker_id
                            FOR UPDATE
                            """
                        ),
                        {
                            "trial_id": lease.trial_id,
                            "epoch": lease.epoch,
                            "worker_id": lease.worker_id,
                        },
                    )
                ).first()
                if (
                    attempt_row is None
                    or attempt_row.state != "ACTIVE"
                    or attempt_row.dispatched_ms is not None
                ):
                    return
                run_state = trial_row.run_state
                cancelled = run_state in ("CANCELLING", "CANCELLED")
                if cancelled:
                    attempt_state, trial_state, verdict, reason = (
                        "CANCELLED",
                        "CANCELLED",
                        "UNKNOWN",
                        "CANCELLED",
                    )
                    result = minimal_result()
                elif lease.epoch < 2:
                    attempt_state = "EXPIRED"
                    await session.execute(
                        text(
                            """
                            UPDATE attempts SET state = :state, ended_ms = :now,
                                error_code = :error_code
                            WHERE trial_id = :trial_id AND epoch = :epoch
                              AND state = 'ACTIVE'
                            """
                        ),
                        {
                            "state": attempt_state,
                            "now": now_ms_value,
                            "error_code": error_code,
                            "trial_id": lease.trial_id,
                            "epoch": lease.epoch,
                        },
                    )
                    await session.execute(
                        text(
                            """
                            UPDATE trials SET state = 'READY', lease_until_ms = NULL
                            WHERE id = :trial_id AND state = 'RUNNING'
                              AND epoch = :epoch
                            """
                        ),
                        {"trial_id": lease.trial_id, "epoch": lease.epoch},
                    )
                    return
                else:
                    attempt_state, trial_state, verdict, reason = (
                        "EXPIRED",
                        "DONE",
                        "UNKNOWN",
                        error_code,
                    )
                    result = minimal_result()
                await session.execute(
                    text(
                        """
                        UPDATE attempts SET state = :state, ended_ms = :now,
                            error_code = :error_code
                        WHERE trial_id = :trial_id AND epoch = :epoch
                          AND state = 'ACTIVE'
                        """
                    ),
                    {
                        "state": attempt_state,
                        "now": now_ms_value,
                        "error_code": error_code if attempt_state != "CANCELLED" else "CANCELLED",
                        "trial_id": lease.trial_id,
                        "epoch": lease.epoch,
                    },
                )
                await session.execute(
                    text(
                        """
                        UPDATE trials
                        SET state = :state, verdict = :verdict, reason = :reason,
                            result = CAST(:result AS jsonb), lease_until_ms = NULL
                        WHERE id = :trial_id AND state = 'RUNNING' AND epoch = :epoch
                        """
                    ),
                    {
                        "state": trial_state,
                        "verdict": verdict,
                        "reason": reason,
                        "result": canonical_json(result),
                        "trial_id": lease.trial_id,
                        "epoch": lease.epoch,
                    },
                )
    except DBAPIError as exc:
        logger.warning("release_undispatched failed for %s: %s", lease.trial_id, exc)


async def reap_expired(now_ms_value: int) -> int:
    """Expire stale leases, settle cancelled runs' leftovers, and restart safe work."""
    reaped = 0
    async with async_session_factory() as session:
        trial_ids = (
            await session.scalars(
                select(TrialModel.id).where(
                    TrialModel.state == "RUNNING",
                    TrialModel.lease_until_ms <= now_ms_value,
                )
            )
        ).all()
    for trial_id in trial_ids:
        try:
            async with async_session_factory() as session:
                async with session.begin():
                    await session.execute(_set_lock_timeout())
                    trial = (
                        await session.execute(
                            select(TrialModel).where(TrialModel.id == trial_id).with_for_update()
                        )
                    ).scalar_one_or_none()
                    if (
                        trial is None
                        or trial.state != "RUNNING"
                        or trial.lease_until_ms is None
                        or trial.lease_until_ms > now_ms_value
                    ):
                        continue
                    run = (
                        await session.execute(
                            select(RunModel).where(RunModel.id == trial.run_id).with_for_update()
                        )
                    ).scalar_one()
                    attempt = (
                        await session.execute(
                            select(AttemptModel).where(
                                AttemptModel.trial_id == trial_id,
                                AttemptModel.epoch == trial.epoch,
                            )
                        )
                    ).scalar_one_or_none()
                    dispatched = attempt is not None and attempt.dispatched_ms is not None
                    if attempt is not None and attempt.state == "ACTIVE":
                        if run.state in ("CANCELLING", "CANCELLED"):
                            reason = "EFFECT_UNKNOWN" if dispatched else "CANCELLED"
                            attempt.state = "CANCELLED"
                            attempt.ended_ms = now_ms_value
                            attempt.error_code = reason
                            trial.state = "CANCELLED"
                            trial.verdict = "UNKNOWN"
                            trial.reason = reason
                            trial.result = minimal_result()
                            trial.lease_until_ms = None
                        elif not dispatched and trial.epoch < 2:
                            attempt.state = "EXPIRED"
                            attempt.ended_ms = now_ms_value
                            attempt.error_code = "LEASE_EXPIRED"
                            trial.state = "READY"
                            trial.lease_until_ms = None
                        elif not dispatched:
                            attempt.state = "EXPIRED"
                            attempt.ended_ms = now_ms_value
                            attempt.error_code = "START_FAILED"
                            trial.state = "DONE"
                            trial.verdict = "UNKNOWN"
                            trial.reason = "START_FAILED"
                            trial.result = minimal_result()
                            trial.lease_until_ms = None
                        else:
                            attempt.state = "EXPIRED"
                            attempt.ended_ms = now_ms_value
                            attempt.error_code = "EFFECT_UNKNOWN"
                            trial.state = "DONE"
                            trial.verdict = "UNKNOWN"
                            trial.reason = "EFFECT_UNKNOWN"
                            trial.result = minimal_result()
                            trial.lease_until_ms = None
                        reaped += 1
        except DBAPIError as exc:
            if _is_lock_error(exc):
                logger.info("reap lock busy for %s", trial_id)
            else:
                logger.warning("reap failed for %s: %s", trial_id, exc)

    # Settle any READY trials still hanging under a cancelling run.
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await session.execute(_set_lock_timeout())
                await session.execute(
                    text(
                        """
                        UPDATE trials t
                        SET state = 'CANCELLED', verdict = 'UNKNOWN', reason = 'CANCELLED',
                            result = CAST(:result AS jsonb), lease_until_ms = NULL
                        WHERE t.state = 'READY'
                          AND EXISTS (
                            SELECT 1 FROM runs r
                            WHERE r.id = t.run_id AND r.state = 'CANCELLING'
                          )
                        """
                    ),
                    {"result": canonical_json(minimal_result())},
                )
    except DBAPIError as exc:
        logger.warning("cancel cleanup failed: %s", exc)
    return reaped


def _artifact_detail_ids(artifacts: list[ArtifactModel]) -> list[str]:
    ordered = sorted(artifacts, key=lambda a: (a.epoch, a.created_ms, a.id))
    return [a.id for a in ordered]


def _row_values_map(suite_spec: dict[str, Any]) -> dict[tuple[str, str], dict[str, Any]]:
    rows: dict[tuple[str, str], dict[str, Any]] = {}
    for case in suite_spec["cases"]:
        for row in case["rows"]:
            rows[(case["id"], row["id"])] = row
    return rows


def _details_trial(
    trial: TrialModel, row: dict[str, Any] | None, artifacts: list[ArtifactModel]
) -> dict[str, Any]:
    return {
        "id": trial.id,
        "case_id": trial.case_id,
        "row_id": trial.row_id,
        "rep": trial.rep,
        "state": trial.state,
        "epoch": trial.epoch,
        "verdict": trial.verdict,
        "reason": trial.reason,
        "row": row or {"id": trial.row_id, "values": {}},
        "result": trial.result,
        "artifact_ids": _artifact_detail_ids(artifacts),
    }


async def _load_snapshot(run_id: str, cancelled_override: bool | None) -> dict[str, Any] | None:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None or run.state in ("FINISHED", "CANCELLED"):
            return None
        trials = list(
            (
                await session.scalars(
                    select(TrialModel)
                    .where(TrialModel.run_id == run_id)
                    .order_by(TrialModel.case_id, TrialModel.row_id, TrialModel.rep)
                )
            ).all()
        )
        if len(trials) != run.expected:
            logger.error(
                "finalize aborted: trial count %s != expected %s for %s",
                len(trials),
                run.expected,
                run_id,
            )
            return None
        planned = {
            (item["case_id"], item["row_id"], rep)
            for item in run.manifest.get("selection", [])
            for rep in range(1, run.repeats + 1)
        }
        actual = {(t.case_id, t.row_id, t.rep) for t in trials}
        if planned != actual:
            logger.error("finalize aborted: trial plan mismatch for %s", run_id)
            return None
        if any(t.state not in ("DONE", "CANCELLED") for t in trials):
            return None
        active = await session.scalar(
            text(
                """
                SELECT count(*) FROM attempts a
                JOIN trials t ON t.id = a.trial_id
                WHERE t.run_id = :run_id AND a.state = 'ACTIVE'
                """
            ),
            {"run_id": run_id},
        )
        if active:
            logger.warning("finalize deferred: %s active attempts for %s", active, run_id)
            return None
        suite = await session.get(SuiteModel, (run.suite_id, run.suite_rev))
        if suite is None:
            logger.error("finalize aborted: suite revision missing for %s", run_id)
            return None
        suite_spec = suite.spec
        row_map = _row_values_map(suite_spec)
        trial_ids = [t.id for t in trials]
        artifacts = list(
            (
                await session.scalars(
                    select(ArtifactModel).where(ArtifactModel.trial_id.in_(trial_ids))
                )
            ).all()
        )
        artifacts_by_trial: dict[str, list[ArtifactModel]] = {}
        for artifact in artifacts:
            artifacts_by_trial.setdefault(artifact.trial_id, []).append(artifact)
        items = [
            {
                "case_id": t.case_id,
                "row_id": t.row_id,
                "rep": t.rep,
                "verdict": t.verdict,
                "result": t.result,
            }
            for t in trials
        ]
        baseline_items: list[dict[str, Any]] | None = None
        baseline_info: dict[str, Any] | None = None
        if run.basis_id:
            basis_run = await session.get(RunModel, run.basis_id)
            if basis_run is None or basis_run.state != "FINISHED":
                logger.error("finalize aborted: basis missing for %s", run_id)
                return None
            basis_trials = list(
                (
                    await session.scalars(
                        select(TrialModel)
                        .where(
                            TrialModel.run_id == run.basis_id,
                            TrialModel.state.in_(("DONE", "CANCELLED")),
                        )
                        .order_by(TrialModel.case_id, TrialModel.row_id, TrialModel.rep)
                    )
                ).all()
            )
            if len(basis_trials) != basis_run.expected or any(
                t.verdict is None or t.result is None for t in basis_trials
            ):
                logger.error("finalize aborted: basis trials incomplete for %s", run_id)
                return None
            baseline_items = [
                {
                    "case_id": t.case_id,
                    "row_id": t.row_id,
                    "rep": t.rep,
                    "verdict": t.verdict,
                    "result": t.result,
                }
                for t in basis_trials
            ]
            report = await session.get(ReportModel, basis_run.id)
            baseline_info = {
                "id": basis_run.id,
                "state": basis_run.state,
                "scope": basis_run.scope,
                "mode": basis_run.mode,
                "repeats": basis_run.repeats,
                "planned": basis_run.expected,
                "decision": report.summary.get("decision") if report else None,
            }

        cancelled = (
            cancelled_override if cancelled_override is not None else run.state == "CANCELLING"
        )
        try:
            summary = summarize(
                run.id,
                items,
                suite_spec["cases"],
                basis_id=run.basis_id,
                baseline=baseline_items if run.basis_id else None,
                cancelled=cancelled,
            )
        except ValueError as exc:
            logger.error("finalize aborted for %s: %s", run_id, exc)
            return None
        run_meta = {
            "id": run.id,
            "state": "CANCELLING" if cancelled else run.state,
            "scope": run.scope,
            "mode": run.mode,
            "repeats": run.repeats,
            "basis_id": run.basis_id,
            "parent_id": run.parent_id,
            "created_ms": run.created_ms,
            "ended_ms": run.ended_ms,
            "target": {
                "id": run.target_id,
                "rev": run.target_rev,
                "spec": run.manifest.get("target", {}).get("spec", {}),
            },
            "suite": {
                "id": run.suite_id,
                "rev": run.suite_rev,
                "name": suite_spec.get("name", ""),
            },
        }
        details = {
            "run": run_meta,
            "trials": [
                _details_trial(
                    t,
                    row_map.get((t.case_id, t.row_id)),
                    artifacts_by_trial.get(t.id, []),
                )
                for t in trials
            ],
            "baseline": baseline_info,
        }
        test_md = render_test(summary, details)
        analysis_md = render_analysis(summary, details, baseline_info)
        return {
            "cancelled": cancelled,
            "summary": summary,
            "test_md": test_md,
            "analysis_md": analysis_md,
        }


async def _commit_report(run_id: str, built: dict[str, Any], now_ms_value: int) -> str:
    """T5 transaction. Returns DONE, FALSE, or RETRY (cancel changed mid-render)."""
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await session.execute(_set_lock_timeout())
                run_row = (
                    await session.execute(
                        text(
                            """
                            SELECT state, expected FROM runs
                            WHERE id = :run_id FOR UPDATE
                            """
                        ),
                        {"run_id": run_id},
                    )
                ).first()
                if run_row is None or run_row.state in ("FINISHED", "CANCELLED"):
                    return "FALSE"
                actual_cancelled = run_row.state == "CANCELLING"
                if actual_cancelled != built["cancelled"]:
                    return "RETRY"
                exists = await session.scalar(
                    text("SELECT 1 FROM reports WHERE run_id = :run_id"),
                    {"run_id": run_id},
                )
                if exists:
                    return "FALSE"
                terminal = await session.scalar(
                    text(
                        """
                        SELECT count(*) FROM trials
                        WHERE run_id = :run_id AND state IN ('DONE', 'CANCELLED')
                        """
                    ),
                    {"run_id": run_id},
                )
                open_trials = await session.scalar(
                    text(
                        """
                        SELECT count(*) FROM trials
                        WHERE run_id = :run_id AND state IN ('READY', 'RUNNING')
                        """
                    ),
                    {"run_id": run_id},
                )
                active = await session.scalar(
                    text(
                        """
                        SELECT count(*) FROM attempts a
                        JOIN trials t ON t.id = a.trial_id
                        WHERE t.run_id = :run_id AND a.state = 'ACTIVE'
                        """
                    ),
                    {"run_id": run_id},
                )
                if terminal != run_row.expected or open_trials or active:
                    logger.error(
                        "finalize transaction refused for %s: "
                        "terminal=%s expected=%s open=%s active=%s",
                        run_id,
                        terminal,
                        run_row.expected,
                        open_trials,
                        active,
                    )
                    return "FALSE"
                session.add(
                    ReportModel(
                        run_id=run_id,
                        summary=built["summary"],
                        test_md=built["test_md"],
                        analysis_md=built["analysis_md"],
                        created_ms=now_ms_value,
                    )
                )
                await session.flush()
                final_state = "CANCELLED" if built["cancelled"] else "FINISHED"
                await session.execute(
                    text(
                        """
                        UPDATE runs SET state = :state, ended_ms = :now
                        WHERE id = :run_id AND state IN ('RUNNING', 'CANCELLING')
                        """
                    ),
                    {"state": final_state, "now": now_ms_value, "run_id": run_id},
                )
                return "DONE"
    except (IntegrityError, DBAPIError) as exc:
        if _is_lock_error(exc):
            logger.info("finalize lock busy for %s", run_id)
        else:
            logger.error("finalize transaction failed for %s: %s", run_id, exc)
        return "FALSE"


async def finalize_run(run_id: str, now_ms_value: int) -> bool:
    """T5: build reports outside the transaction, then seal atomically."""
    cancelled_override: bool | None = None
    for _ in range(3):
        built = await _load_snapshot(run_id, cancelled_override)
        if built is None:
            return False
        outcome = await _commit_report(run_id, built, now_ms_value)
        if outcome == "DONE":
            return True
        if outcome == "RETRY":
            cancelled_override = True
            continue
        return False
    return False


async def finalize_pending(now_ms_value: int) -> int:
    async with async_session_factory() as session:
        run_ids = (
            await session.scalars(
                select(RunModel.id).where(RunModel.state.in_(("RUNNING", "CANCELLING")))
            )
        ).all()
    finalized = 0
    for run_id in run_ids:
        if await finalize_run(run_id, now_ms_value):
            finalized += 1
    return finalized


def _redact_value(value: Any) -> Any:
    if isinstance(value, dict):
        redacted: dict[str, Any] = {}
        for key, item in value.items():
            if key.lower() in SECRET_KEYS:
                redacted[key] = "***"
            else:
                redacted[key] = _redact_value(item)
        return redacted
    if isinstance(value, list):
        return [_redact_value(item) for item in value]
    return value


def _sanitize_artifact_bytes(data: bytes, media_type: str) -> bytes:
    if media_type == "application/json":
        try:
            parsed = json.loads(data.decode("utf-8"))
        except UnicodeDecodeError, json.JSONDecodeError:
            return data
        return canonical_json(_redact_value(parsed)).encode("utf-8")
    return data


def _materialize_artifact(data: bytes, media_type: str) -> tuple[bytes, str, str, int]:
    if media_type not in ALLOWED_MEDIA_TYPES:
        raise ProtocolError("ARTIFACT_INVALID", f"不允许的附件类型: {media_type}")
    sanitized = _sanitize_artifact_bytes(data, media_type)
    if len(sanitized) > 10 * 1024 * 1024:
        raise ProtocolError("ARTIFACT_INVALID", "附件超过 10 MiB 上限")
    digest = hashlib.sha256(sanitized).hexdigest()
    artifact_id = new_id("art")
    return sanitized, digest, artifact_id, len(sanitized)


def _stage_child_file(
    work_dir: Path,
    file_entry: Any,
    *,
    run_id: str,
    trial_id: str,
    epoch: int,
    step_id: str,
) -> tuple[PendingArtifact, bytes, dict[str, Any]]:
    if not isinstance(file_entry, dict):
        raise ProtocolError("ARTIFACT_INVALID", "附件描述必须是对象")
    name = file_entry.get("name")
    media_type = file_entry.get("media_type")
    if not isinstance(name, str) or not name or "\\" in name or name.startswith("/"):
        raise ProtocolError("ARTIFACT_INVALID", "附件路径必须是相对路径")
    relative = Path(name)
    if relative.is_absolute() or any(part in ("..", "") for part in relative.parts):
        raise ProtocolError("ARTIFACT_INVALID", "附件路径越界")
    if not isinstance(media_type, str):
        raise ProtocolError("ARTIFACT_INVALID", "附件缺少 media_type")
    files_root = (work_dir / "files").resolve()
    unresolved = files_root
    for part in relative.parts:
        unresolved = unresolved / part
        if unresolved.is_symlink():
            raise ProtocolError("ARTIFACT_INVALID", "附件不能是符号链接")
    candidate = unresolved.resolve()
    if files_root not in candidate.parents:
        raise ProtocolError("ARTIFACT_INVALID", "附件路径越界")
    if not candidate.is_file():
        raise ProtocolError("ARTIFACT_INVALID", "附件不存在")
    if candidate.stat().st_size > 10 * 1024 * 1024:
        raise ProtocolError("ARTIFACT_INVALID", "附件超过 10 MiB 上限")
    raw = candidate.read_bytes()
    sanitized, digest, artifact_id, size = _materialize_artifact(raw, media_type)
    object_key = f"artifacts/{run_id}/{trial_id}/{epoch}/{artifact_id}"
    artifact = PendingArtifact(
        id=artifact_id,
        step_id=step_id,
        epoch=epoch,
        media_type=media_type,
        object_key=object_key,
        sha256=digest,
        bytes=size,
        created_ms=now_ms(),
    )
    return artifact, sanitized, {"name": name, "artifact_id": artifact_id, "sha256": digest}


async def _publish_artifact(artifact: PendingArtifact, body: bytes) -> None:
    await storage.put_bytes(artifact.object_key, body, artifact.media_type)


def _uncovered_errors(
    case: dict[str, Any], step_errors: list[tuple[str, str]], extra: list[str]
) -> tuple[str, ...]:
    referenced: set[str] = set()
    for check in case["checks"]:
        actual_parts = check["actual"].split(".")
        if actual_parts[0] == "facts" and len(actual_parts) >= 2:
            referenced.add(actual_parts[1])
        expected = check.get("expected")
        if isinstance(expected, dict):
            ref = expected.get("$", "")
            ref_parts = ref.split(".")
            if ref_parts[0] == "facts" and len(ref_parts) >= 2:
                referenced.add(ref_parts[1])
    errors = [code for step_id, code in step_errors if step_id not in referenced]
    errors.extend(extra)
    return tuple(errors)


class _StepTimeout(Exception):
    pass


class _TrialCancelled(Exception):
    pass


class _LeaseLost(Exception):
    pass


class _ProcessExited(Exception):
    pass


class _InitFailed(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class _LiveRunner:
    def __init__(
        self,
        lease: Lease,
        run: RunModel,
        trial: TrialModel,
        suite_spec: dict[str, Any],
        work_dir: Path,
    ) -> None:
        self.lease = lease
        self.run_record = run
        self.trial = trial
        self.suite_spec = suite_spec
        snapshot = run.manifest
        self.target_spec = snapshot["target"]["spec"]
        self.case = next(c for c in suite_spec["cases"] if c["id"] == trial.case_id)
        row = next(r for r in self.case["rows"] if r["id"] == trial.row_id)
        self.row = row
        self.work_dir = work_dir
        self.facts: dict[str, Any] = {}
        self.trace_steps: list[dict[str, Any]] = []
        self.step_errors: list[tuple[str, str]] = []
        self.artifacts: list[PendingArtifact] = []
        self.staged_keys: list[str] = []
        self.write_blocked = False
        self.out_seq = 0
        self.last_in_seq = 0
        self.proc: asyncio.subprocess.Process | None = None
        self.cancel_event = asyncio.Event()
        self.lost_event = asyncio.Event()
        self.done_event = asyncio.Event()
        self.monitor_task: asyncio.Task[None] | None = None
        self.trial_deadline = time.monotonic() + settings.trial_timeout_ms / 1000

    def _send(self, msg_type: str, payload: dict[str, Any]) -> None:
        assert self.proc is not None and self.proc.stdin is not None
        self.out_seq += 1
        message = {
            "trial_id": self.lease.trial_id,
            "epoch": self.lease.epoch,
            "seq": self.out_seq,
            "type": msg_type,
            "payload": payload,
        }
        self.proc.stdin.write(
            json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
        )

    async def _send_and_drain(self, msg_type: str, payload: dict[str, Any]) -> None:
        self._send(msg_type, payload)
        assert self.proc is not None and self.proc.stdin is not None
        try:
            await self.proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError) as exc:
            raise _ProcessExited() from exc

    async def _monitor(self) -> None:
        next_heartbeat = time.monotonic() + settings.heartbeat_ms / 1000
        while not self.done_event.is_set():
            await asyncio.sleep(0.2)
            now_wall = now_ms()
            now_mono = time.monotonic()
            if now_mono >= next_heartbeat:
                if not await renew_lease(self.lease, now_wall):
                    self.lost_event.set()
                    return
                next_heartbeat = time.monotonic() + settings.heartbeat_ms / 1000
            if not self.cancel_event.is_set():
                async with async_session_factory() as session:
                    state = await session.scalar(
                        text("SELECT state FROM runs WHERE id = :run_id"),
                        {"run_id": self.lease.run_id},
                    )
                if state in ("CANCELLING", "CANCELLED"):
                    self.cancel_event.set()

    def start_monitor(self) -> None:
        self.monitor_task = asyncio.create_task(self._monitor())

    async def stop_monitor(self) -> None:
        self.done_event.set()
        if self.monitor_task is not None:
            self.monitor_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.monitor_task

    async def _read_line(self, timeout_s: float, *, allow_cancel_grace: bool) -> bytes:
        assert self.proc is not None and self.proc.stdout is not None
        read_task = asyncio.create_task(self.proc.stdout.readline())
        loop = asyncio.get_running_loop()
        overall_deadline = loop.time() + timeout_s
        cancel_deadline: float | None = None
        try:
            while True:
                if read_task.done():
                    return read_task.result()
                if self.lost_event.is_set():
                    raise _LeaseLost()
                if self.cancel_event.is_set():
                    if not allow_cancel_grace:
                        raise _TrialCancelled()
                    if cancel_deadline is None:
                        cancel_deadline = loop.time() + settings.cancel_grace_ms / 1000
                    if loop.time() >= cancel_deadline:
                        raise _TrialCancelled()
                deadline = overall_deadline
                if cancel_deadline is not None:
                    deadline = min(deadline, cancel_deadline)
                remaining = deadline - loop.time()
                if remaining <= 0:
                    if cancel_deadline is not None and loop.time() >= cancel_deadline:
                        raise _TrialCancelled()
                    raise _StepTimeout()
                done, _ = await asyncio.wait({read_task}, timeout=min(remaining, 0.05))
                if read_task in done:
                    return read_task.result()
        finally:
            if not read_task.done():
                read_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await read_task

    async def _read_message(
        self, expected_type: str, timeout_s: float, *, cancel_grace: bool
    ) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise _StepTimeout()
            raw = await self._read_line(remaining, allow_cancel_grace=cancel_grace)
            if raw == b"":
                raise _ProcessExited()
            try:
                message = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ProtocolError("PROTOCOL_ERROR", "无效的 JSON Lines 消息") from exc
            if not isinstance(message, dict):
                raise ProtocolError("PROTOCOL_ERROR", "消息必须是对象")
            if (
                message.get("trial_id") != self.lease.trial_id
                or message.get("epoch") != self.lease.epoch
            ):
                raise ProtocolError("PROTOCOL_ERROR", "消息的试验或尝试号不匹配")
            seq = message.get("seq")
            msg_type = message.get("type")
            payload = message.get("payload")
            if (
                not isinstance(seq, int)
                or not isinstance(msg_type, str)
                or not isinstance(payload, dict)
            ):
                raise ProtocolError("PROTOCOL_ERROR", "消息结构无效")
            if seq == self.last_in_seq:
                continue
            if seq != self.last_in_seq + 1:
                raise ProtocolError("PROTOCOL_ERROR", f"消息序号跳号: {seq}")
            self.last_in_seq = seq
            if msg_type == "INIT_ERROR":
                raise _InitFailed(str(payload.get("error_code") or "START_FAILED"))
            if msg_type != expected_type:
                raise ProtocolError("PROTOCOL_ERROR", f"期望 {expected_type} 收到 {msg_type}")
            return payload

    async def _terminate(self) -> None:
        proc = self.proc
        if proc is None or proc.returncode is not None:
            return
        with contextlib.suppress(Exception):
            if proc.stdin is not None:
                proc.stdin.close()
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), timeout=1.0)
            return
        except TimeoutError:
            pass
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=1.0)

    async def _stop_gracefully(self) -> None:
        proc = self.proc
        if proc is None or proc.returncode is not None:
            return
        with contextlib.suppress(Exception):
            await self._send_and_drain("STOP", {})
        try:
            await asyncio.wait_for(proc.wait(), timeout=1.0)
        except TimeoutError:
            await self._terminate()

    async def _spawn(self, context_path: Path) -> asyncio.subprocess.Process:
        env = {
            "PATH": os.environ.get("PATH", ""),
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
        }
        return await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            "-m",
            "test_lens.executor",
            str(context_path),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(self.work_dir),
            env=env,
            start_new_session=True,
        )

    async def run(self) -> tuple[TrialOutcome | None, bool]:
        """Run one live trial. Returns (outcome, dispatched)."""
        context_path = self.work_dir / "context.json"
        context = {
            "run_id": self.lease.run_id,
            "trial_id": self.lease.trial_id,
            "epoch": self.lease.epoch,
            "target": {
                "id": self.run_record.target_id,
                "rev": self.run_record.target_rev,
                "profile": self.target_spec.get("profile"),
                "build": self.target_spec.get("build"),
                "name": self.target_spec.get("name"),
            },
            "row": {"id": self.row["id"], "values": self.row["values"]},
            "logical_identity": {
                "case_id": self.trial.case_id,
                "row_id": self.trial.row_id,
                "rep": self.trial.rep,
            },
            "work_dir": str(self.work_dir),
            "deadline_ms": now_ms() + settings.trial_timeout_ms,
            "allowed_connections": [self.target_spec.get("profile")],
        }
        context_path.write_text(canonical_json(context), encoding="utf-8")
        os.chmod(context_path, 0o600)

        self.proc = await self._spawn(context_path)
        self.start_monitor()
        try:
            # Initialisation phase: local preparation only, no external calls yet.
            init_timeout = min(10.0, settings.trial_timeout_ms / 1000)
            try:
                await self._read_message("READY", init_timeout, cancel_grace=False)
            except _StepTimeout:
                await self._terminate()
                return _outcome_before_dispatch("START_FAILED"), False
            except (_ProcessExited, ProtocolError, _InitFailed) as exc:
                await self._terminate()
                code = exc.code if isinstance(exc, _InitFailed) else "START_FAILED"
                return _outcome_before_dispatch(code), False
            except _TrialCancelled:
                await self._terminate()
                return None, False

            if not await mark_dispatched(self.lease, now_ms()):
                await self._terminate()
                return None, False
            try:
                await self._send_and_drain("START", {})
            except _ProcessExited:
                return _outcome_after_dispatch_unknown(self.case, self.row), True

            cancelled_mid = False
            protocol_failed = False
            killed_in_write = False
            extra_errors: list[str] = []
            for step in self.case["steps"]:
                if self.cancel_event.is_set():
                    cancelled_mid = True
                    break
                op = registry.get(step["uses"])
                assert op is not None
                started_wall = now_ms()
                if "when" in step and step["when"] is not None:
                    when = step["when"]
                    found, value = resolve_path(
                        {"row": self.row["values"], "facts": self.facts}, when["path"]
                    )
                    if not found:
                        self._trace_step(step, "MISSING_INPUT", started_wall, "MISSING_INPUT")
                        self.step_errors.append((step["id"], "MISSING_INPUT"))
                        self.write_blocked = True
                        continue
                    if type(value) is not type(when["equals"]) or value != when["equals"]:
                        self._trace_step(step, "SKIPPED", started_wall, None)
                        continue
                args: dict[str, Any] = {}
                missing_ref: str | None = None
                for key, value in step["args"].items():
                    if isinstance(value, dict) and set(value.keys()) == {"$"}:
                        found, resolved = resolve_path(
                            {"row": self.row["values"], "facts": self.facts}, value["$"]
                        )
                        if not found:
                            missing_ref = value["$"]
                            break
                        args[key] = resolved
                    else:
                        args[key] = value
                if missing_ref is not None:
                    self._trace_step(step, "MISSING_INPUT", started_wall, "MISSING_INPUT")
                    self.step_errors.append((step["id"], "MISSING_INPUT"))
                    self.write_blocked = True
                    continue
                if self.write_blocked and not op.read_only:
                    self._trace_step(step, "SKIPPED", started_wall, "BLOCKED_BY_PREVIOUS_ERROR")
                    self.step_errors.append((step["id"], "BLOCKED_BY_PREVIOUS_ERROR"))
                    continue
                payload = {
                    "step_id": step["id"],
                    "uses": step["uses"],
                    "role": step["role"],
                    "args": args,
                    "timeout_ms": step["timeout_ms"],
                    "business_key": f"{self.lease.run_id}/{self.lease.trial_id}/{step['id']}",
                }
                remaining = self.trial_deadline - time.monotonic()
                timeout_ms = max(1, min(step["timeout_ms"], int(remaining * 1000)))
                try:
                    await self._send_and_drain("STEP", payload)
                    result_payload = await self._read_message(
                        "STEP_RESULT", timeout_ms / 1000, cancel_grace=True
                    )
                except _StepTimeout:
                    self._trace_step(step, "ERROR", started_wall, "TIMEOUT")
                    self.step_errors.append((step["id"], "TIMEOUT"))
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                except _TrialCancelled:
                    cancelled_mid = True
                    killed_in_write = not op.read_only
                    self.write_blocked = True
                    await self._terminate()
                    break
                except _LeaseLost:
                    await self._terminate()
                    return None, True
                except ProtocolError as exc:
                    self._trace_step(step, "ERROR", started_wall, exc.code)
                    self.step_errors.append((step["id"], exc.code))
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                except _ProcessExited:
                    self._trace_step(step, "ERROR", started_wall, "EFFECT_UNKNOWN")
                    extra_errors.append("EFFECT_UNKNOWN")
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                ended_wall = now_ms()
                if result_payload.get("step_id") != step["id"]:
                    self._trace_step(step, "ERROR", started_wall, "PROTOCOL_ERROR")
                    self.step_errors.append((step["id"], "PROTOCOL_ERROR"))
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                status = result_payload.get("status")
                if status not in ("OK", "ERROR"):
                    self._trace_step(step, "ERROR", started_wall, "PROTOCOL_ERROR")
                    self.step_errors.append((step["id"], "PROTOCOL_ERROR"))
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                if status == "OK":
                    valid, out_facts = validate_output(op, result_payload.get("facts"))
                    if not valid:
                        self._trace_step(step, "ERROR", started_wall, "OUTPUT_INVALID")
                        self.step_errors.append((step["id"], "OUTPUT_INVALID"))
                        self.write_blocked = True
                        protocol_failed = True
                        await self._terminate()
                        break
                    files = result_payload.get("files") or []
                    file_traces: list[dict[str, Any]] = []
                    try:
                        for file_entry in files:
                            artifact, body, file_trace = _stage_child_file(
                                self.work_dir,
                                file_entry,
                                run_id=self.lease.run_id,
                                trial_id=self.lease.trial_id,
                                epoch=self.lease.epoch,
                                step_id=step["id"],
                            )
                            await _publish_artifact(artifact, body)
                            self.artifacts.append(artifact)
                            self.staged_keys.append(artifact.object_key)
                            file_traces.append(file_trace)
                    except (ProtocolError, OSError) as exc:
                        code = exc.code if isinstance(exc, ProtocolError) else "ARTIFACT_INVALID"
                        self._trace_step(step, "ERROR", started_wall, code)
                        self.step_errors.append((step["id"], code))
                        self.write_blocked = True
                        continue
                    self.facts[step["id"]] = out_facts
                    self._trace_step(
                        step, "OK", started_wall, None, files=file_traces, ended=ended_wall
                    )
                else:
                    code = str(result_payload.get("error_code") or "STEP_ERROR")
                    self._trace_step(step, "ERROR", started_wall, code)
                    self.step_errors.append((step["id"], code))
                    self.write_blocked = True

            if not protocol_failed and not cancelled_mid and not self.lost_event.is_set():
                await self._stop_gracefully()
            else:
                await self._terminate()

            if self.lost_event.is_set():
                return None, True

            trace_artifact = await self._upload_trace()
            if trace_artifact is not None:
                self.artifacts.append(trace_artifact)
                self.staged_keys.append(trace_artifact.object_key)

            if cancelled_mid:
                required = _uncovered_errors(self.case, self.step_errors, extra_errors)
                verdict, _, result = evaluate(
                    self.case, self.row, self.facts, source_id=None, required_errors=required
                )
                if verdict == "FAIL":
                    return (
                        TrialOutcome(
                            state="DONE",
                            verdict="FAIL",
                            reason="ASSERTION_FAILED",
                            result=result,
                            artifacts=self.artifacts,
                        ),
                        True,
                    )
                reason = "EFFECT_UNKNOWN" if killed_in_write else "CANCELLED"
                return (
                    TrialOutcome(
                        state="CANCELLED",
                        verdict="UNKNOWN",
                        reason=reason,
                        result=minimal_result(self.facts),
                        attempt_state="CANCELLED",
                        error_code=reason,
                        artifacts=self.artifacts,
                    ),
                    True,
                )
            if protocol_failed or extra_errors:
                required = _uncovered_errors(self.case, self.step_errors, extra_errors)
                if not required and protocol_failed:
                    required = ("PROTOCOL_ERROR",)
                verdict, _, result = evaluate(
                    self.case, self.row, self.facts, source_id=None, required_errors=required
                )
                if verdict == "FAIL":
                    return (
                        TrialOutcome(
                            state="DONE",
                            verdict="FAIL",
                            reason="ASSERTION_FAILED",
                            result=result,
                            artifacts=self.artifacts,
                        ),
                        True,
                    )
                if verdict == "PASS":
                    # A failed protocol/process step must never pass silently.
                    result = dict(result)
                    result["checks"] = [
                        *result["checks"],
                        {
                            "id": "sys_1",
                            "status": "UNKNOWN",
                            "reason": required[0] if required else "PROTOCOL_ERROR",
                            "actual": None,
                            "expected": None,
                            "block": False,
                        },
                    ]
                    verdict = "UNKNOWN"
                    reason = str(result["checks"][-1]["reason"] or "PROTOCOL_ERROR")
                    return (
                        TrialOutcome(
                            state="DONE",
                            verdict="UNKNOWN",
                            reason=reason,
                            result=result,
                            artifacts=self.artifacts,
                        ),
                        True,
                    )
                first_unknown = next(
                    (c["reason"] for c in result["checks"] if c["status"] == "UNKNOWN"), None
                )
                if (
                    verdict == "UNKNOWN"
                    and extra_errors
                    and not any(c["id"].startswith("sys_") for c in result["checks"])
                ):
                    reason = extra_errors[0]
                else:
                    reason = str(first_unknown or "PROTOCOL_ERROR")
                return (
                    TrialOutcome(
                        state="DONE",
                        verdict="UNKNOWN",
                        reason=reason,
                        result=result,
                        artifacts=self.artifacts,
                    ),
                    True,
                )

            required = _uncovered_errors(self.case, self.step_errors, extra_errors)
            verdict, reason, result = evaluate(
                self.case, self.row, self.facts, source_id=None, required_errors=required
            )
            return (
                TrialOutcome(
                    state="DONE",
                    verdict=verdict,
                    reason=reason,
                    result=result,
                    artifacts=self.artifacts,
                ),
                True,
            )
        finally:
            await self.stop_monitor()
            await self._terminate()

    def _trace_step(
        self,
        step: dict[str, Any],
        status: str,
        started_ms: int,
        error_code: str | None,
        *,
        files: list[dict[str, Any]] | None = None,
        ended: int | None = None,
    ) -> None:
        self.trace_steps.append(
            {
                "step_id": step["id"],
                "uses": step["uses"],
                "role": step["role"],
                "status": status,
                "started_ms": started_ms,
                "ended_ms": ended if ended is not None else now_ms(),
                "error_code": error_code,
                "files": files or [],
            }
        )

    async def _upload_trace(self) -> PendingArtifact | None:
        trace = {
            "trial_id": self.lease.trial_id,
            "epoch": self.lease.epoch,
            "run_id": self.lease.run_id,
            "steps": self.trace_steps,
        }
        body = canonical_json(trace).encode("utf-8")
        digest = hashlib.sha256(body).hexdigest()
        artifact_id = new_id("art")
        artifact = PendingArtifact(
            id=artifact_id,
            step_id="trace",
            epoch=self.lease.epoch,
            media_type="application/json",
            object_key=f"artifacts/{self.lease.run_id}/{self.lease.trial_id}/{self.lease.epoch}/{artifact_id}",
            sha256=digest,
            bytes=len(body),
            created_ms=now_ms(),
        )
        try:
            await _publish_artifact(artifact, body)
            return artifact
        except Exception as exc:  # noqa: BLE001
            logger.warning("trace upload failed for %s: %s", self.lease.trial_id, exc)
            return None


def _outcome_before_dispatch(error_code: str) -> TrialOutcome:
    return TrialOutcome(
        state="DONE",
        verdict="UNKNOWN",
        reason=error_code,
        result=minimal_result(),
        attempt_state="EXPIRED",
        error_code=error_code,
    )


def _outcome_after_dispatch_unknown(case: dict[str, Any], row: dict[str, Any]) -> TrialOutcome:
    verdict, reason, result = evaluate(
        case, row, {}, source_id=None, required_errors=("EFFECT_UNKNOWN",)
    )
    if verdict == "FAIL":
        return TrialOutcome(state="DONE", verdict="FAIL", reason="ASSERTION_FAILED", result=result)
    return TrialOutcome(state="DONE", verdict="UNKNOWN", reason="EFFECT_UNKNOWN", result=result)


async def _cleanup_artifacts(keys: list[str]) -> None:
    for key in keys:
        try:
            await storage.delete_object(key)
        except Exception:  # noqa: BLE001
            logger.warning("failed to delete staged artifact %s", key)


async def _execute_import_trial(lease: Lease) -> None:
    async with async_session_factory() as session:
        run = await session.get(RunModel, lease.run_id)
        trial = await session.get(TrialModel, lease.trial_id)
        if run is None or trial is None:
            return
        suite = await session.get(SuiteModel, (run.suite_id, run.suite_rev))
        if suite is None:
            await release_undispatched(lease, now_ms(), "START_FAILED")
            return
        if run.state in ("CANCELLING", "CANCELLED"):
            await release_undispatched(lease, now_ms(), "CANCELLED")
            return
        case = next(c for c in suite.spec["cases"] if c["id"] == trial.case_id)
        row = next(r for r in case["rows"] if r["id"] == trial.row_id)
        observation = next(
            (
                obs
                for obs in run.manifest.get("observations", [])
                if obs["case_id"] == trial.case_id
                and obs["row_id"] == trial.row_id
                and obs["rep"] == trial.rep
            ),
            None,
        )
    if observation is None:
        outcome = TrialOutcome(
            state="DONE",
            verdict="UNKNOWN",
            reason="MISSING_RECORD",
            result=minimal_result(),
        )
    else:
        verdict, reason, result = evaluate(
            case, row, observation["facts"], source_id=observation["source_id"]
        )
        outcome = TrialOutcome(
            state="DONE",
            verdict=verdict,
            reason=reason,
            result=result,
        )
    committed = await commit_trial(lease, outcome, now_ms())
    if committed:
        await finalize_run(lease.run_id, now_ms())
    else:
        logger.info("import commit lost race for %s", lease.trial_id)


async def _execute_live_trial(lease: Lease) -> None:
    async with async_session_factory() as session:
        run = await session.get(RunModel, lease.run_id)
        trial = await session.get(TrialModel, lease.trial_id)
        if run is None or trial is None:
            return
        suite = await session.get(SuiteModel, (run.suite_id, run.suite_rev))
        if suite is None:
            await release_undispatched(lease, now_ms(), "START_FAILED")
            return
        if run.state in ("CANCELLING", "CANCELLED"):
            await release_undispatched(lease, now_ms(), "CANCELLED")
            return
    base_tmp = Path(settings.data_dir)
    tmp_root = base_tmp if base_tmp.is_dir() and os.access(base_tmp, os.W_OK) else None
    work_dir = Path(
        tempfile.mkdtemp(
            prefix=f"tl-{lease.run_id[-8:]}-{lease.trial_id[-8:]}-{lease.epoch}-",
            dir=tmp_root,
        )
    )
    (work_dir / "files").mkdir(parents=True, exist_ok=True)
    runner = _LiveRunner(lease, run, trial, suite.spec, work_dir)
    outcome: TrialOutcome | None = None
    dispatched = False
    try:
        outcome, dispatched = await runner.run()
        if not dispatched:
            code = outcome.reason if outcome is not None else "CANCELLED"
            await release_undispatched(lease, now_ms(), code or "START_FAILED")
            outcome = None
        if outcome is not None:
            committed = await commit_trial(lease, outcome, now_ms())
            if committed:
                await finalize_run(lease.run_id, now_ms())
                runner.staged_keys.clear()
            else:
                await _cleanup_artifacts(runner.staged_keys)
        elif dispatched:
            await _cleanup_artifacts(runner.staged_keys)
    except Exception:  # noqa: BLE001
        logger.exception("live trial execution crashed for %s", lease.trial_id)
        await _cleanup_artifacts(runner.staged_keys)
        await runner._terminate()  # noqa: SLF001
    finally:
        with contextlib.suppress(Exception):
            shutil.rmtree(work_dir, ignore_errors=True)


async def process_lease(lease: Lease) -> None:
    async with async_session_factory() as session:
        run = await session.get(RunModel, lease.run_id)
    if run is None:
        return
    if run.mode == "import":
        await _execute_import_trial(lease)
    else:
        await _execute_live_trial(lease)


async def drain_run(run_id: str, worker_id: str | None = None, max_trials: int = 1000) -> None:
    """Synchronously execute READY trials for one run (used by task receiver/tests)."""
    worker_id = worker_id or f"worker-{os.getpid()}"
    processed = 0
    while processed < max_trials:
        lease = await claim_next(
            worker_id,
            now_ms(),
            accept=lambda candidate: candidate.run_id == run_id,
        )
        if lease is None:
            break
        await process_lease(lease)
        processed += 1
    await finalize_run(run_id, now_ms())


async def _heartbeat() -> None:
    client = Redis.from_url(settings.redis_url)
    try:
        await client.set(
            HEARTBEAT_KEY,
            str(now_ms()),
            ex=max(60, settings.worker_heartbeat_timeout_ms // 1000 * 3),
        )
    finally:
        await client.aclose()


async def worker_online(now_ms_value: int | None = None) -> bool:
    current = now_ms_value if now_ms_value is not None else now_ms()
    client = Redis.from_url(settings.redis_url)
    try:
        raw = await client.get(HEARTBEAT_KEY)
    except Exception:  # noqa: BLE001
        return False
    finally:
        await client.aclose()
    if raw is None:
        return False
    try:
        stamp = int(raw)
    except TypeError, ValueError:
        return False
    return current - stamp <= settings.worker_heartbeat_timeout_ms


class Supervisor:
    """Single-host worker loop: claims trials, renews leases, recovers, finalizes."""

    def __init__(self, worker_id: str | None = None) -> None:
        self.worker_id = worker_id or f"worker-{os.getpid()}"
        self.inflight: dict[str, asyncio.Task[None]] = {}
        self.browser_inflight = 0
        self.stop_event = asyncio.Event()
        self.wake_event = asyncio.Event()
        self.task: asyncio.Task[None] | None = None
        self._last_recovery = 0.0
        self._last_heartbeat = 0.0

    def start(self) -> None:
        if settings.lease_ms < settings.heartbeat_ms * 3:
            raise RuntimeError("LEASE_MS 必须至少为 HEARTBEAT_MS 的三倍")
        self.task = asyncio.create_task(self._run(), name="test-lens-supervisor")

    async def stop(self) -> None:
        self.stop_event.set()
        self.wake_event.set()
        if self.task is not None:
            self.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.task
        for task in list(self.inflight.values()):
            task.cancel()
        for task in list(self.inflight.values()):
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

    def wake(self) -> None:
        self.wake_event.set()

    def _accept(self, candidate: ClaimCandidate) -> bool:
        if "browser" in candidate.pools and self.browser_inflight >= 1:
            return False
        return True

    def _finish(self, trial_id: str, browser: bool) -> None:
        self.inflight.pop(trial_id, None)
        if browser:
            self.browser_inflight -= 1

    async def _run_trial(self, lease: Lease, browser: bool) -> None:
        try:
            await process_lease(lease)
        finally:
            self._finish(lease.trial_id, browser)

    async def tick(self) -> None:
        now_wall = now_ms()
        mono = time.monotonic()
        if mono - self._last_heartbeat >= settings.heartbeat_ms / 1000:
            await _heartbeat()
            self._last_heartbeat = mono
        if mono - self._last_recovery >= 5.0:
            try:
                await reap_expired(now_wall)
                await finalize_pending(now_wall)
            except Exception:  # noqa: BLE001
                logger.exception("recovery tick failed")
            self._last_recovery = mono
        while len(self.inflight) < settings.worker_slots:
            lease = await claim_next(self.worker_id, now_ms(), accept=self._accept)
            if lease is None:
                break
            # Determine browser pool from the trial's case pools for accounting.
            browser = await self._needs_browser(lease)
            try:
                task = asyncio.create_task(self._run_trial(lease, browser))
                self.inflight[lease.trial_id] = task
                if browser:
                    self.browser_inflight += 1
            except Exception:  # noqa: BLE001
                logger.exception("failed to schedule trial %s", lease.trial_id)
                break

    async def _needs_browser(self, lease: Lease) -> bool:
        async with async_session_factory() as session:
            row = (
                await session.execute(
                    text(
                        """
                        SELECT r.manifest, t.case_id FROM trials t
                        JOIN runs r ON r.id = t.run_id WHERE t.id = :trial_id
                        """
                    ),
                    {"trial_id": lease.trial_id},
                )
            ).first()
        if row is None:
            return False
        manifest = row.manifest if isinstance(row.manifest, dict) else {}
        return "browser" in manifest.get("case_pools", {}).get(row.case_id, [])

    async def _run(self) -> None:
        while not self.stop_event.is_set():
            self.wake_event.clear()
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.exception("supervisor tick crashed")
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self.wake_event.wait(), timeout=settings.poll_ms / 1000)


_supervisor: Supervisor | None = None


def start_supervisor() -> Supervisor:
    global _supervisor
    if _supervisor is None:
        _supervisor = Supervisor()
        _supervisor.start()
    return _supervisor


async def stop_supervisor() -> None:
    global _supervisor
    if _supervisor is not None:
        await _supervisor.stop()
        _supervisor = None


def supervisor_running() -> bool:
    return _supervisor is not None


def wake_supervisor() -> None:
    if _supervisor is not None:
        _supervisor.wake()
