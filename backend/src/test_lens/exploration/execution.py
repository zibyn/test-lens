"""Hosted exploration scheduling, leases, sealed results and worker execution."""

from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

from pydantic import ValidationError
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.config import settings
from test_lens.exploration.models import (
    ExplorationArtifactModel,
    ExplorationBrowserSessionModel,
    ExplorationExecutionModel,
    ExplorationInteractionModel,
    ExplorationModel,
    ExplorationRequestModel,
)
from test_lens.shared.canonical import canonical_json
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.evidence import Evidence
from test_lens.shared.ids import new_id

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class ExplorationLease:
    request_id: str
    owner_user_id: str | None
    target_id: str | None
    epoch: int
    worker_id: str
    lease_until_ms: int


@dataclass(frozen=True)
class PendingExplorationArtifact:
    id: str
    epoch: int
    step_id: str
    media_type: str
    object_key: str
    sha256: str
    bytes: int
    created_ms: int


@dataclass
class ExplorationOutcome:
    stop_reason: str
    stop_detail: str | None
    steps: list[dict[str, Any]] = field(default_factory=list)
    missing_evidence: list[str] = field(default_factory=list)
    state: str = "FINISHED"
    model_version: str | None = None
    executor_version: str | None = None
    model_calls: int | None = None
    progress: dict[str, Any] | None = None
    artifacts: list[PendingExplorationArtifact] = field(default_factory=list)


async def claim_next_exploration(
    worker_id: str,
    now_ms_value: int,
    accept: Callable[[str], bool] | None = None,
) -> ExplorationLease | None:
    async with async_session_factory() as session:
        rows = (
            await session.execute(
                text(
                    """
                    SELECT request_id FROM exploration_executions
                    WHERE state = 'QUEUED' AND epoch < 2
                    ORDER BY created_ms, request_id
                    LIMIT 200
                    """
                )
            )
        ).all()
    for row in rows:
        if accept is not None and not accept(row.request_id):
            continue
        lease = await _try_claim_exploration(row.request_id, worker_id, now_ms_value)
        if lease is not None:
            return lease
    return None


async def _try_claim_exploration(
    request_id: str, worker_id: str, now_ms_value: int
) -> ExplorationLease | None:
    lease_until = now_ms_value + settings.lease_ms
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE exploration_executions
                        SET state = 'RUNNING', epoch = epoch + 1,
                            lease_until_ms = :lease_until, worker_id = :worker_id,
                            started_ms = COALESCE(started_ms, :now)
                        WHERE request_id = :request_id AND state = 'QUEUED' AND epoch < 2
                        RETURNING owner_user_id, target_id, epoch
                        """
                    ),
                    {
                        "request_id": request_id,
                        "worker_id": worker_id,
                        "now": now_ms_value,
                        "lease_until": lease_until,
                    },
                )
                row = result.first()
                if row is None:
                    return None
                return ExplorationLease(
                    request_id=request_id,
                    owner_user_id=row.owner_user_id,
                    target_id=row.target_id,
                    epoch=int(row.epoch),
                    worker_id=worker_id,
                    lease_until_ms=lease_until,
                )
    except (IntegrityError, DBAPIError) as exc:
        if is_lock_error(exc):
            logger.info("exploration claim lock busy, retry later")
        else:
            logger.warning("exploration claim failed for %s: %s", request_id, exc)
        return None


async def renew_exploration_lease(lease: ExplorationLease, now_ms_value: int) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE exploration_executions
                        SET lease_until_ms = :lease_until
                        WHERE request_id = :request_id
                          AND state IN ('RUNNING', 'PAUSING', 'CANCELLING')
                          AND epoch = :epoch AND worker_id = :worker_id
                          AND lease_until_ms > :now
                        """
                    ),
                    {
                        "lease_until": now_ms_value + settings.lease_ms,
                        "request_id": lease.request_id,
                        "epoch": lease.epoch,
                        "worker_id": lease.worker_id,
                        "now": now_ms_value,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("exploration renew failed for %s: %s", lease.request_id, exc)
        return False


async def resume_exploration_execution(lease: ExplorationLease, now_ms_value: int) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE exploration_executions
                        SET state = 'RUNNING'
                        WHERE request_id = :request_id
                          AND state = 'PAUSING' AND epoch = :epoch
                          AND worker_id = :worker_id AND lease_until_ms > :now
                        """
                    ),
                    {
                        "request_id": lease.request_id,
                        "epoch": lease.epoch,
                        "worker_id": lease.worker_id,
                        "now": now_ms_value,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("exploration resume failed for %s: %s", lease.request_id, exc)
        return False


async def mark_exploration_dispatched(lease: ExplorationLease, now_ms_value: int) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE exploration_executions
                        SET dispatched_ms = :now
                        WHERE request_id = :request_id
                          AND state IN ('RUNNING', 'PAUSING') AND epoch = :epoch
                          AND worker_id = :worker_id AND lease_until_ms > :now
                          AND dispatched_ms IS NULL
                        """
                    ),
                    {
                        "now": now_ms_value,
                        "request_id": lease.request_id,
                        "epoch": lease.epoch,
                        "worker_id": lease.worker_id,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("exploration dispatch mark failed for %s: %s", lease.request_id, exc)
        return False


async def update_exploration_progress(
    lease: ExplorationLease,
    progress: dict[str, Any],
    *,
    model_version: str | None = None,
    executor_version: str | None = None,
    now_ms_value: int | None = None,
) -> bool:
    now = now_ms_value if now_ms_value is not None else now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE exploration_executions
                        SET progress = CAST(:progress AS jsonb),
                            model_calls = :model_calls,
                            model_version = COALESCE(:model_version, model_version),
                            executor_version = COALESCE(:executor_version, executor_version)
                        WHERE request_id = :request_id
                          AND state IN ('RUNNING', 'PAUSING') AND epoch = :epoch
                          AND worker_id = :worker_id AND lease_until_ms > :now
                        """
                    ),
                    {
                        "progress": canonical_json(progress),
                        "model_calls": int(progress.get("model_calls", 0)),
                        "model_version": model_version,
                        "executor_version": executor_version,
                        "request_id": lease.request_id,
                        "epoch": lease.epoch,
                        "worker_id": lease.worker_id,
                        "now": now,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("exploration progress update failed for %s: %s", lease.request_id, exc)
        return False


@dataclass(frozen=True)
class ExplorationInteractionSnapshot:
    id: str
    request_id: str
    epoch: int
    kind: str
    state: str
    question: str
    reason: str
    options: tuple[str, ...]
    intent: str | None
    reply_text: str | None
    created_ms: int
    expires_ms: int
    resolved_ms: int | None


def _interaction_snapshot(row: ExplorationInteractionModel) -> ExplorationInteractionSnapshot:
    raw_options = row.options if isinstance(row.options, list) else []
    return ExplorationInteractionSnapshot(
        id=row.id,
        request_id=row.request_id,
        epoch=row.epoch,
        kind=row.kind,
        state=row.state,
        question=row.question,
        reason=row.reason,
        options=tuple(str(item) for item in raw_options),
        intent=row.intent,
        reply_text=row.reply_text,
        created_ms=row.created_ms,
        expires_ms=row.expires_ms,
        resolved_ms=row.resolved_ms,
    )


async def create_exploration_interaction(
    lease: ExplorationLease,
    *,
    interaction_id: str,
    kind: str,
    question: str,
    reason: str,
    options: list[str],
    expires_ms: int,
    now_ms_value: int,
) -> bool:
    """Persist one pending interaction, bound to the live execution epoch and lease."""
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                execution = (
                    await session.execute(
                        select(ExplorationExecutionModel)
                        .where(ExplorationExecutionModel.request_id == lease.request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if (
                    execution is None
                    or execution.state not in ("RUNNING", "PAUSING")
                    or (kind == "question" and execution.state != "RUNNING")
                    or (kind == "manual" and execution.state != "PAUSING")
                    or execution.epoch != lease.epoch
                    or execution.worker_id != lease.worker_id
                    or execution.lease_until_ms is None
                    or execution.lease_until_ms <= now_ms_value
                    or expires_ms <= now_ms_value
                ):
                    return False
                existing = await session.scalar(
                    select(ExplorationInteractionModel.id).where(
                        ExplorationInteractionModel.request_id == lease.request_id,
                        ExplorationInteractionModel.state == "PENDING",
                    )
                )
                if existing is not None:
                    return False
                session.add(
                    ExplorationInteractionModel(
                        id=interaction_id,
                        request_id=lease.request_id,
                        owner_user_id=lease.owner_user_id,
                        epoch=lease.epoch,
                        kind=kind,
                        state="PENDING",
                        question=question,
                        reason=reason,
                        options=options,
                        intent=None,
                        reply_text=None,
                        reply_sha=None,
                        created_ms=now_ms_value,
                        expires_ms=expires_ms,
                        resolved_ms=None,
                    )
                )
                await session.flush()
                return True
    except (IntegrityError, DBAPIError) as exc:
        if is_lock_error(exc):
            logger.info("exploration interaction create lock busy for %s", lease.request_id)
        else:
            logger.warning(
                "exploration interaction create failed for %s: %s", lease.request_id, exc
            )
        return False


async def fetch_exploration_interaction(
    interaction_id: str,
) -> ExplorationInteractionSnapshot | None:
    async with async_session_factory() as session:
        row = await session.get(ExplorationInteractionModel, interaction_id)
        return _interaction_snapshot(row) if row is not None else None


async def resolve_exploration_interaction(
    interaction_id: str,
    lease: ExplorationLease,
    *,
    state: str,
    now_ms_value: int,
) -> bool:
    """Atomically expire or cancel a still-pending interaction for this epoch."""
    if state not in ("EXPIRED", "CANCELLED"):
        return False
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE exploration_interactions
                        SET state = :state, resolved_ms = :now
                        WHERE id = :interaction_id AND request_id = :request_id
                          AND epoch = :epoch AND state = 'PENDING'
                        """
                    ),
                    {
                        "state": state,
                        "now": now_ms_value,
                        "interaction_id": interaction_id,
                        "request_id": lease.request_id,
                        "epoch": lease.epoch,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning(
            "exploration interaction %s resolve failed for %s: %s",
            interaction_id,
            lease.request_id,
            exc,
        )
        return False


async def commit_exploration_result(
    lease: ExplorationLease, outcome: ExplorationOutcome, now_ms_value: int
) -> bool:
    try:
        evidence = [Evidence.model_validate(item).model_dump(mode="json") for item in outcome.steps]
        missing = [
            str(note)[:500]
            for note in outcome.missing_evidence
            if isinstance(note, str) and note.strip()
        ][:100]
    except (ValidationError, ValueError, TypeError) as exc:
        logger.warning("invalid exploration outcome for %s: %s", lease.request_id, exc)
        return False
    if outcome.state not in ("FINISHED", "CANCELLED") or not outcome.stop_reason:
        return False
    if any(artifact.epoch != lease.epoch for artifact in outcome.artifacts):
        return False
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                execution = (
                    await session.execute(
                        select(ExplorationExecutionModel)
                        .where(ExplorationExecutionModel.request_id == lease.request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if (
                    execution is None
                    or execution.state not in ("RUNNING", "PAUSING", "CANCELLING")
                    or execution.epoch != lease.epoch
                    or execution.worker_id != lease.worker_id
                    or execution.lease_until_ms is None
                    or execution.lease_until_ms <= now_ms_value
                    or execution.state == "CANCELLING"
                    and outcome.state != "CANCELLED"
                ):
                    return False
                existing = await session.scalar(
                    select(ExplorationModel).where(
                        ExplorationModel.exploration_request_id == lease.request_id
                    )
                )
                if existing is not None:
                    return False
                request = await session.get(ExplorationRequestModel, lease.request_id)
                if request is None:
                    return False
                created = now_ms_value
                exploration = ExplorationModel(
                    id=new_id("exp"),
                    url=request.url,
                    goal=request.goal,
                    stop_reason=outcome.stop_reason,
                    steps=evidence,
                    missing_evidence=missing,
                    exploration_request_id=lease.request_id,
                    owner_user_id=request.owner_user_id,
                    created_ms=created,
                )
                session.add(exploration)
                for artifact in outcome.artifacts:
                    session.add(
                        ExplorationArtifactModel(
                            id=artifact.id,
                            request_id=lease.request_id,
                            owner_user_id=request.owner_user_id,
                            epoch=artifact.epoch,
                            step_id=artifact.step_id,
                            media_type=artifact.media_type,
                            object_key=artifact.object_key,
                            sha256=artifact.sha256,
                            bytes=artifact.bytes,
                            created_ms=artifact.created_ms,
                        )
                    )
                progress = (
                    dict(outcome.progress)
                    if outcome.progress is not None
                    else dict(execution.progress or {})
                )
                model_calls = (
                    outcome.model_calls
                    if outcome.model_calls is not None
                    else int(execution.model_calls)
                )
                progress["model_calls"] = model_calls
                execution.state = outcome.state
                execution.ended_ms = created
                execution.lease_until_ms = None
                execution.stop_reason = outcome.stop_reason
                execution.stop_detail = outcome.stop_detail
                execution.model_version = outcome.model_version or execution.model_version
                execution.executor_version = outcome.executor_version or execution.executor_version
                execution.model_calls = model_calls
                execution.progress = progress
                await session.execute(
                    text(
                        """
                        UPDATE exploration_interactions
                        SET state = 'CANCELLED', resolved_ms = :now
                        WHERE request_id = :request_id AND state = 'PENDING'
                        """
                    ),
                    {"now": created, "request_id": lease.request_id},
                )
                await session.flush()
                return True
    except (IntegrityError, DBAPIError) as exc:
        if is_lock_error(exc):
            logger.info("exploration commit lock busy for %s", lease.request_id)
        else:
            logger.warning("exploration commit failed for %s: %s", lease.request_id, exc)
        return False


async def reap_expired_explorations(now_ms_value: int) -> int:
    async with async_session_factory() as session:
        request_ids = (
            await session.scalars(
                select(ExplorationExecutionModel.request_id).where(
                    ExplorationExecutionModel.state.in_(("RUNNING", "PAUSING", "CANCELLING")),
                    ExplorationExecutionModel.lease_until_ms <= now_ms_value,
                )
            )
        ).all()
    reaped = 0
    for request_id in request_ids:
        try:
            async with async_session_factory() as session:
                async with session.begin():
                    await set_lock_timeout(session)
                    execution = (
                        await session.execute(
                            select(ExplorationExecutionModel)
                            .where(ExplorationExecutionModel.request_id == request_id)
                            .with_for_update()
                        )
                    ).scalar_one_or_none()
                    if (
                        execution is None
                        or execution.state not in ("RUNNING", "PAUSING", "CANCELLING")
                        or execution.lease_until_ms is None
                        or execution.lease_until_ms > now_ms_value
                    ):
                        continue
                    if execution.state == "CANCELLING":
                        execution.state = "CANCELLED"
                        execution.ended_ms = now_ms_value
                        execution.lease_until_ms = None
                        execution.stop_reason = "CANCELLED"
                        execution.stop_detail = "LEASE_EXPIRED"
                    elif execution.dispatched_ms is None and execution.epoch < 2:
                        execution.state = "QUEUED"
                        execution.lease_until_ms = None
                        execution.worker_id = None
                    elif execution.dispatched_ms is None:
                        execution.state = "CANCELLED"
                        execution.ended_ms = now_ms_value
                        execution.lease_until_ms = None
                        execution.stop_reason = "EXECUTION_ERROR"
                        execution.stop_detail = "START_FAILED"
                    else:
                        execution.state = "CANCELLED"
                        execution.ended_ms = now_ms_value
                        execution.lease_until_ms = None
                        execution.stop_reason = "EXECUTION_ERROR"
                        execution.stop_detail = "EFFECT_UNKNOWN"
                    await session.execute(
                        text(
                            """
                            UPDATE exploration_browser_sessions
                            SET ended_ms = :now, end_reason = 'reaped'
                            WHERE request_id = :request_id AND epoch = :epoch
                              AND ended_ms IS NULL
                            """
                        ),
                        {
                            "now": now_ms_value,
                            "request_id": request_id,
                            "epoch": execution.epoch,
                        },
                    )
                    await session.execute(
                        text(
                            """
                            UPDATE exploration_interactions
                            SET state = 'CANCELLED', resolved_ms = :now
                            WHERE request_id = :request_id AND state = 'PENDING'
                            """
                        ),
                        {"now": now_ms_value, "request_id": request_id},
                    )
                    await session.flush()
                    reaped += 1
        except DBAPIError as exc:
            if is_lock_error(exc):
                logger.info("exploration reap lock busy for %s", request_id)
            else:
                logger.warning("exploration reap failed for %s: %s", request_id, exc)
    return reaped


async def find_active_execution_for_request(request_id: str) -> ExplorationExecutionModel | None:
    async with async_session_factory() as session:
        return await session.scalar(
            select(ExplorationExecutionModel).where(
                ExplorationExecutionModel.request_id == request_id
            )
        )


async def fetch_execution_state(request_id: str) -> str | None:
    async with async_session_factory() as session:
        return await session.scalar(
            select(ExplorationExecutionModel.state).where(
                ExplorationExecutionModel.request_id == request_id
            )
        )


async def open_exploration_browser_session(
    *,
    session_id: str,
    task_id: str,
    request_id: str,
    owner_user_id: str | None,
    epoch: int,
    deadline_ms: int,
    lease_until_ms: int,
    created_ms: int,
) -> None:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await session.execute(
                    text(
                        """
                        INSERT INTO exploration_browser_sessions
                            (session_id, task_id, request_id, owner_user_id,
                             epoch, deadline_ms, lease_until_ms, created_ms)
                        VALUES (:session_id, :task_id, :request_id, :owner_user_id,
                                :epoch, :deadline_ms, :lease_until_ms, :created_ms)
                        """
                    ),
                    {
                        "session_id": session_id,
                        "task_id": task_id,
                        "request_id": request_id,
                        "owner_user_id": owner_user_id,
                        "epoch": epoch,
                        "deadline_ms": deadline_ms,
                        "lease_until_ms": lease_until_ms,
                        "created_ms": created_ms,
                    },
                )
    except (IntegrityError, DBAPIError) as exc:
        logger.warning("register exploration browser session failed for %s: %s", session_id, exc)


async def touch_exploration_browser_session(
    session_id: str, epoch: int, deadline_ms: int, lease_until_ms: int, now_ms_value: int
) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE exploration_browser_sessions
                        SET deadline_ms = :deadline_ms, lease_until_ms = :lease_until_ms
                        WHERE session_id = :session_id AND epoch = :epoch
                          AND ended_ms IS NULL
                        """
                    ),
                    {
                        "deadline_ms": deadline_ms,
                        "lease_until_ms": lease_until_ms,
                        "session_id": session_id,
                        "epoch": epoch,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("touch exploration browser session failed for %s: %s", session_id, exc)
        return False


async def close_exploration_browser_session(
    session_id: str, epoch: int, now_ms_value: int, reason: str
) -> None:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await session.execute(
                    text(
                        """
                        UPDATE exploration_browser_sessions
                        SET ended_ms = :now, end_reason = :reason
                        WHERE session_id = :session_id AND epoch = :epoch
                          AND ended_ms IS NULL
                        """
                    ),
                    {
                        "now": now_ms_value,
                        "reason": reason,
                        "session_id": session_id,
                        "epoch": epoch,
                    },
                )
    except DBAPIError as exc:
        logger.warning("close exploration browser session failed for %s: %s", session_id, exc)


@dataclass(frozen=True)
class ActiveExplorationSession:
    """Owner-checked active exploration browser session for tickets 07/08."""

    session_id: str
    task_id: str
    request_id: str
    epoch: int
    deadline_ms: int
    lease_until_ms: int
    created_ms: int


async def _active_exploration_session(
    *,
    session_id: str | None = None,
    request_id: str | None = None,
    principal: Any,
) -> ActiveExplorationSession:
    from test_lens.shared.errors import ApiError

    current = now_ms()
    async with async_session_factory() as session:
        query = (
            select(ExplorationBrowserSessionModel, ExplorationExecutionModel)
            .join(
                ExplorationExecutionModel,
                ExplorationExecutionModel.request_id == ExplorationBrowserSessionModel.request_id,
            )
            .where(
                ExplorationBrowserSessionModel.ended_ms.is_(None),
                ExplorationBrowserSessionModel.lease_until_ms > current,
                ExplorationBrowserSessionModel.deadline_ms > current,
            )
        )
        if session_id is not None:
            query = query.where(ExplorationBrowserSessionModel.session_id == session_id)
        else:
            query = query.where(ExplorationBrowserSessionModel.request_id == request_id)
        query = query.order_by(ExplorationBrowserSessionModel.created_ms.desc())
        row = (await session.execute(query)).first()
    if row is None:
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    record, execution = row
    if (
        execution.state not in ("RUNNING", "PAUSING")
        or execution.epoch != record.epoch
        or record.task_id != f"{record.request_id}:explore"
    ):
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    return ActiveExplorationSession(
        session_id=record.session_id,
        task_id=record.task_id,
        request_id=record.request_id,
        epoch=record.epoch,
        deadline_ms=record.deadline_ms,
        lease_until_ms=record.lease_until_ms,
        created_ms=record.created_ms,
    )


async def get_active_exploration_session(
    session_id: str, principal: Any
) -> ActiveExplorationSession:
    return await _active_exploration_session(session_id=session_id, principal=principal)


async def get_active_exploration_session_for_request(
    request_id: str, principal: Any
) -> ActiveExplorationSession:
    return await _active_exploration_session(request_id=request_id, principal=principal)
