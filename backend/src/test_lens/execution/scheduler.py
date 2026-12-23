"""Lease claiming, renewal, reaping and sealing scans."""

from __future__ import annotations

import logging
from collections.abc import Callable, Collection
from dataclasses import dataclass, field
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.config import settings
from test_lens.evaluation.models import ObservationModel
from test_lens.evaluation.results import minimal_result
from test_lens.evaluation.service import store_trial_result, store_trial_results
from test_lens.execution.models import ArtifactModel, AttemptModel, RunModel, TrialModel
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout

logger = logging.getLogger(__name__)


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
    evidence: list[dict[str, Any]] = field(default_factory=list)


async def claim_next(
    worker_id: str,
    now_ms_value: int,
    accept: Callable[[ClaimCandidate], bool] | None = None,
    *,
    browser_allowed: bool = True,
    blocked_browser_runs: Collection[str] = (),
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
                  AND (
                    CAST(:browser_allowed AS boolean)
                    OR NOT (
                      COALESCE(r.manifest -> 'case_pools' -> t.case_id, '[]'::jsonb)
                      @> '["browser"]'::jsonb
                    )
                  )
                  AND NOT (
                    COALESCE(r.manifest -> 'case_pools' -> t.case_id, '[]'::jsonb)
                    @> '["browser"]'::jsonb
                    AND t.run_id = ANY(CAST(:blocked_browser_runs AS text[]))
                  )
                ORDER BY r.created_ms, r.id, t.id
                LIMIT 200
                """
            ),
            {
                "browser_allowed": browser_allowed,
                "blocked_browser_runs": list(blocked_browser_runs),
            },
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
                await set_lock_timeout(session)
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
        if is_lock_error(exc):
            logger.info("claim lock busy, retry later")
        else:
            logger.warning("claim failed for %s: %s", trial_id, exc)
        return None


async def mark_dispatched(lease: Lease, now_ms_value: int) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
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
                await set_lock_timeout(session)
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
    """Persist the execution terminal state, attempt and artifacts in one transaction."""
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        text(
                            """
                            SELECT t.state AS trial_state, t.epoch, t.lease_until_ms,
                                   t.case_id, t.row_id, t.rep,
                                   r.state AS run_state
                            FROM trials t JOIN runs r ON r.id = t.run_id
                            WHERE t.id = :trial_id
                            FOR UPDATE OF t
                            """
                        ),
                        {"trial_id": lease.trial_id},
                    )
                ).first()
                if (
                    row is None
                    or row.trial_state != "RUNNING"
                    or int(row.epoch) != lease.epoch
                    or row.lease_until_ms is None
                    or row.lease_until_ms <= now_ms_value
                    or row.run_state not in ("QUEUED", "RUNNING", "CANCELLING")
                    or (row.run_state == "CANCELLING" and outcome.attempt_state != "CANCELLED")
                ):
                    return False
                if any(artifact.epoch != lease.epoch for artifact in outcome.artifacts):
                    return False
                attempt_row = (
                    await session.execute(
                        text(
                            """
                            SELECT state, worker_id FROM attempts
                            WHERE trial_id = :trial_id AND epoch = :epoch
                            FOR UPDATE
                            """
                        ),
                        {"trial_id": lease.trial_id, "epoch": lease.epoch},
                    )
                ).first()
                if (
                    attempt_row is None
                    or attempt_row.state != "ACTIVE"
                    or attempt_row.worker_id != lease.worker_id
                ):
                    return False
                await store_trial_result(
                    session,
                    lease.trial_id,
                    outcome.verdict,
                    outcome.reason,
                    outcome.result,
                )
                result = await session.execute(
                    text(
                        """
                        UPDATE trials
                        SET state = :state, lease_until_ms = NULL
                        WHERE id = :trial_id AND state = 'RUNNING' AND epoch = :epoch
                        """
                    ),
                    {
                        "state": outcome.state,
                        "trial_id": lease.trial_id,
                        "epoch": lease.epoch,
                    },
                )
                if getattr(result, "rowcount", 0) != 1:
                    raise RuntimeError("trial state changed during commit")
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
                    raise RuntimeError("attempt state changed during commit")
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
                if outcome.evidence:
                    result_facts = outcome.result.get("facts")
                    session.add(
                        ObservationModel(
                            run_id=lease.run_id,
                            case_id=row.case_id,
                            row_id=row.row_id,
                            rep=int(row.rep),
                            source_id=lease.trial_id,
                            facts=result_facts if isinstance(result_facts, dict) else {},
                            evidence=outcome.evidence,
                        )
                    )
                await session.flush()
                return True
    except (IntegrityError, DBAPIError, RuntimeError) as exc:
        if isinstance(exc, (IntegrityError, DBAPIError)) and is_lock_error(exc):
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
                await set_lock_timeout(session)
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
                if run_state in ("CANCELLING", "CANCELLED"):
                    await store_trial_result(
                        session,
                        lease.trial_id,
                        "UNKNOWN",
                        "CANCELLED",
                        minimal_result(),
                    )
                    await session.execute(
                        text(
                            """
                            UPDATE attempts SET state = 'CANCELLED', ended_ms = :now,
                                error_code = 'CANCELLED'
                            WHERE trial_id = :trial_id AND epoch = :epoch
                              AND state = 'ACTIVE'
                            """
                        ),
                        {
                            "now": now_ms_value,
                            "trial_id": lease.trial_id,
                            "epoch": lease.epoch,
                        },
                    )
                    await session.execute(
                        text(
                            """
                            UPDATE trials
                            SET state = 'CANCELLED', lease_until_ms = NULL
                            WHERE id = :trial_id AND state = 'RUNNING' AND epoch = :epoch
                            """
                        ),
                        {"trial_id": lease.trial_id, "epoch": lease.epoch},
                    )
                    return
                if lease.epoch < 2:
                    await session.execute(
                        text(
                            """
                            UPDATE attempts SET state = 'EXPIRED', ended_ms = :now,
                                error_code = :error_code
                            WHERE trial_id = :trial_id AND epoch = :epoch
                              AND state = 'ACTIVE'
                            """
                        ),
                        {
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
                await store_trial_result(
                    session,
                    lease.trial_id,
                    "UNKNOWN",
                    error_code,
                    minimal_result(),
                )
                await session.execute(
                    text(
                        """
                        UPDATE attempts SET state = 'EXPIRED', ended_ms = :now,
                            error_code = :error_code
                        WHERE trial_id = :trial_id AND epoch = :epoch
                          AND state = 'ACTIVE'
                        """
                    ),
                    {
                        "now": now_ms_value,
                        "error_code": error_code,
                        "trial_id": lease.trial_id,
                        "epoch": lease.epoch,
                    },
                )
                await session.execute(
                    text(
                        """
                        UPDATE trials
                        SET state = 'DONE', lease_until_ms = NULL
                        WHERE id = :trial_id AND state = 'RUNNING' AND epoch = :epoch
                        """
                    ),
                    {"trial_id": lease.trial_id, "epoch": lease.epoch},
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
                    await set_lock_timeout(session)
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
                            await store_trial_result(
                                session, trial_id, "UNKNOWN", reason, minimal_result()
                            )
                            attempt.state = "CANCELLED"
                            attempt.ended_ms = now_ms_value
                            attempt.error_code = reason
                            trial.state = "CANCELLED"
                            trial.lease_until_ms = None
                        elif not dispatched and trial.epoch < 2:
                            attempt.state = "EXPIRED"
                            attempt.ended_ms = now_ms_value
                            attempt.error_code = "LEASE_EXPIRED"
                            trial.state = "READY"
                            trial.lease_until_ms = None
                        else:
                            reason = "START_FAILED" if not dispatched else "EFFECT_UNKNOWN"
                            await store_trial_result(
                                session, trial_id, "UNKNOWN", reason, minimal_result()
                            )
                            attempt.state = "EXPIRED"
                            attempt.ended_ms = now_ms_value
                            attempt.error_code = reason
                            trial.state = "DONE"
                            trial.lease_until_ms = None
                        await session.flush()
                        await session.execute(
                            text(
                                """
                                UPDATE browser_sessions
                                SET ended_ms = :now, end_reason = 'reaped'
                                WHERE trial_id = :trial_id AND epoch = :epoch
                                  AND ended_ms IS NULL
                                """
                            ),
                            {
                                "now": now_ms_value,
                                "trial_id": trial_id,
                                "epoch": trial.epoch,
                            },
                        )
                        reaped += 1
        except DBAPIError as exc:
            if is_lock_error(exc):
                logger.info("reap lock busy for %s", trial_id)
            else:
                logger.warning("reap failed for %s: %s", trial_id, exc)

    # Settle any READY trials still hanging under a cancelling run.
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                ready_ids = list(
                    (
                        await session.scalars(
                            select(TrialModel.id)
                            .join(RunModel, RunModel.id == TrialModel.run_id)
                            .where(
                                TrialModel.state == "READY",
                                RunModel.state == "CANCELLING",
                            )
                            .with_for_update(of=TrialModel)
                        )
                    ).all()
                )
                if ready_ids:
                    result = minimal_result()
                    await store_trial_results(
                        session,
                        [(trial_id, "UNKNOWN", "CANCELLED", result) for trial_id in ready_ids],
                    )
                    await session.execute(
                        text(
                            """
                            UPDATE trials
                            SET state = 'CANCELLED', lease_until_ms = NULL
                            WHERE id = ANY(:ids)
                            """
                        ),
                        {"ids": ready_ids},
                    )
    except DBAPIError as exc:
        logger.warning("cancel cleanup failed: %s", exc)
    return reaped


async def finalize_pending(now_ms_value: int) -> int:
    from test_lens.reporting import service as reporting_service

    async with async_session_factory() as session:
        run_ids = (
            await session.scalars(
                select(RunModel.id).where(RunModel.state.in_(("RUNNING", "CANCELLING")))
            )
        ).all()
    finalized = 0
    for run_id in run_ids:
        if await reporting_service.finalize_run(run_id, now_ms_value):
            finalized += 1
    return finalized
