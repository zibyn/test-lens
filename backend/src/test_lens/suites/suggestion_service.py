"""Suite suggestion requests: API persistence, leases, worker execution and recovery."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

from pydantic import ValidationError
from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.config import settings
from test_lens.exploration.service import require_confirmed_source, require_replay_source
from test_lens.identity.principal import Principal
from test_lens.shared.canonical import canonical_json, canonical_sha
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError
from test_lens.shared.ids import new_id
from test_lens.shared.model_transport import ModelFailure
from test_lens.suites.models import SuiteDraftModel, SuiteSuggestionRequestModel
from test_lens.suites.suggestion_model import (
    SuggestionOutputError,
    generate_candidate_cases,
    generate_check_suggestions,
    guide_from_context,
    redact_goal,
)
from test_lens.suites.suggestion_schemas import (
    CreateSuiteSuggestion,
    SuggestionMode,
    SuiteCheckSuggestion,
    SuiteSuggestionCandidate,
    SuiteSuggestionFailure,
    SuiteSuggestionRequest,
    SuiteSuggestionStatus,
)
from test_lens.suites.validation import (
    MAX_CONTEXT_BYTES,
    SuggestionSemanticError,
    build_suggestion_context,
)

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class SuiteSuggestionLease:
    request_id: str
    owner_user_id: str | None
    draft_id: str | None
    draft_revision: int | None
    goal: str
    epoch: int
    worker_id: str
    lease_until_ms: int
    mode: str = SuggestionMode.CASES.value
    context: dict[str, Any] | None = None


class _LeaseLost(Exception):
    pass


def _invalid(field: str | None, message: str, code: str = "VALIDATION_ERROR") -> ApiError:
    return ApiError(422, code, message, field)


def _response(row: SuiteSuggestionRequestModel) -> SuiteSuggestionRequest:
    mode = SuggestionMode(row.mode) if row.mode else SuggestionMode.CASES
    candidates: list[SuiteSuggestionCandidate] = []
    check_suggestions: list[SuiteCheckSuggestion] = []
    guidance: list[str] = []
    if row.state == SuiteSuggestionStatus.COMPLETED.value and row.candidates is not None:
        try:
            if mode is SuggestionMode.CHECKS:
                check_suggestions = [
                    SuiteCheckSuggestion.model_validate(item) for item in row.candidates
                ]
                guidance = list(row.guidance or [])
            else:
                candidates = [
                    SuiteSuggestionCandidate.model_validate(item) for item in row.candidates
                ]
        except ValidationError as exc:
            raise ApiError(500, "INVALID_STORED_RESULT", "已保存的候选内容无效") from exc
    error = None
    if row.state == SuiteSuggestionStatus.FAILED.value and row.error_code:
        error = SuiteSuggestionFailure(
            code=row.error_code,
            message=row.error_message or "生成失败，请重试",
        )
    try:
        return SuiteSuggestionRequest(
            id=row.id,
            goal=row.goal,
            draft_id=row.draft_id,
            draft_revision=row.draft_revision,
            mode=mode,
            status=SuiteSuggestionStatus(row.state),
            candidates=candidates,
            check_suggestions=check_suggestions,
            guidance=guidance,
            error=error,
            model_version=row.model_version,
            created_ms=row.created_ms,
            started_ms=row.started_ms,
            ended_ms=row.ended_ms,
        )
    except ValidationError as exc:
        raise ApiError(500, "INVALID_STORED_RESULT", "已保存的候选内容无效") from exc


def _replay_conflict() -> ApiError:
    return ApiError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "幂等键已被不同请求使用",
        "Idempotency-Key",
    )


async def _replay(key: str, request_sha: str) -> SuiteSuggestionRequest | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(SuiteSuggestionRequestModel).where(
                    SuiteSuggestionRequestModel.request_key == key
                )
            )
        ).scalar_one_or_none()
    if row is None:
        return None
    if row.request_sha != request_sha:
        raise _replay_conflict()
    return _response(row)


async def create_suggestion(
    payload: CreateSuiteSuggestion,
    idempotency_key: str | None,
    principal: Principal,
) -> SuiteSuggestionRequest:
    wire = payload.model_dump(mode="json")
    request_sha = canonical_sha(wire)
    if idempotency_key is not None:
        replayed = await _replay(idempotency_key, request_sha)
        if replayed is not None:
            return replayed
    draft_revision: int | None = None
    context: dict[str, Any] | None = None
    if payload.draft_id is not None:
        async with async_session_factory() as session:
            draft = await session.get(SuiteDraftModel, payload.draft_id)
            if draft is None:
                raise ApiError(404, "NOT_FOUND", "草稿不存在", "draft_id")
            if draft.published_version is not None:
                raise ApiError(409, "DRAFT_PUBLISHED", "已发布的草稿不可用于生成", "draft_id")
            if payload.draft_revision is not None and draft.revision != payload.draft_revision:
                raise ApiError(
                    409,
                    "REVISION_CONFLICT",
                    "草稿已被更新，请重新核对",
                    "draft_revision",
                )
            draft_revision = (
                payload.draft_revision if payload.draft_revision is not None else draft.revision
            )
            if payload.mode is SuggestionMode.CHECKS:
                if draft.kind == "checklist":
                    raise _invalid("draft_id", "中文清单草稿不支持检查建议")
                if draft.kind == "discovery":
                    if draft.source_exploration_id is None or draft.source_review_id is None:
                        raise ApiError(
                            422, "VALIDATION_ERROR", "发现草稿必须关联确认来源", "draft_id"
                        )
                    binding = (
                        draft.content.get("binding") if isinstance(draft.content, dict) else None
                    )
                    if binding == "steps":
                        await require_replay_source(
                            session, draft.source_exploration_id, draft.source_review_id
                        )
                    else:
                        await require_confirmed_source(
                            session, draft.source_exploration_id, draft.source_review_id
                        )
                try:
                    context = build_suggestion_context(draft.kind, draft.content)
                except SuggestionSemanticError as exc:
                    raise _invalid("draft_id", str(exc)) from exc
                if len(canonical_json(context).encode("utf-8")) > MAX_CONTEXT_BYTES:
                    raise _invalid("draft_id", "草稿元数据过大，无法请求检查建议")
    goal = redact_goal(payload.goal)
    if not goal:
        raise _invalid("goal", "业务目标脱敏后为空，请补充可公开描述的业务目标")
    created = now_ms()
    row = SuiteSuggestionRequestModel(
        id=new_id("sug"),
        goal=goal,
        draft_id=payload.draft_id,
        draft_revision=draft_revision,
        mode=payload.mode.value,
        context=context,
        owner_user_id=principal.user_id,
        request_key=idempotency_key,
        request_sha=request_sha if idempotency_key is not None else None,
        state=SuiteSuggestionStatus.QUEUED.value,
        epoch=0,
        worker_id=None,
        lease_until_ms=None,
        dispatched_ms=None,
        candidates=None,
        guidance=None,
        model_version=None,
        error_code=None,
        error_message=None,
        created_ms=created,
        started_ms=None,
        ended_ms=None,
    )
    try:
        async with async_session_factory() as session:
            async with session.begin():
                session.add(row)
    except IntegrityError:
        if idempotency_key is None:
            raise
        replayed = await _replay(idempotency_key, request_sha)
        if replayed is not None:
            return replayed
        raise
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    try:
        from test_lens.tasks import execute_suite_suggestion

        await execute_suite_suggestion.kiq(row.id)
    except Exception as exc:  # noqa: BLE001 - DB polling is the source of truth
        logger.warning("enqueue hint failed for suite suggestion %s: %s", row.id, exc)
    return _response(row)


async def get_suggestion(suggestion_id: str) -> SuiteSuggestionRequest:
    async with async_session_factory() as session:
        row = await session.get(SuiteSuggestionRequestModel, suggestion_id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "生成请求不存在")
    return _response(row)


async def claim_next_suite_suggestion(
    worker_id: str,
    now_ms_value: int,
    accept: Callable[[str], bool] | None = None,
) -> SuiteSuggestionLease | None:
    async with async_session_factory() as session:
        rows = (
            await session.execute(
                text(
                    """
                    SELECT id FROM suite_suggestion_requests
                    WHERE state = 'QUEUED' AND epoch < 2
                    ORDER BY created_ms, id
                    LIMIT 200
                    """
                )
            )
        ).all()
    for row in rows:
        if accept is not None and not accept(row.id):
            continue
        lease = await _try_claim_suggestion(row.id, worker_id, now_ms_value)
        if lease is not None:
            return lease
    return None


async def _try_claim_suggestion(
    request_id: str, worker_id: str, now_ms_value: int
) -> SuiteSuggestionLease | None:
    lease_until = now_ms_value + settings.lease_ms
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE suite_suggestion_requests
                        SET state = 'RUNNING', epoch = epoch + 1,
                            lease_until_ms = :lease_until, worker_id = :worker_id,
                            started_ms = COALESCE(started_ms, :now)
                        WHERE id = :request_id AND state = 'QUEUED' AND epoch < 2
                        RETURNING owner_user_id, draft_id, draft_revision, goal, epoch,
                                  mode, context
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
                return SuiteSuggestionLease(
                    request_id=request_id,
                    owner_user_id=row.owner_user_id,
                    draft_id=row.draft_id,
                    draft_revision=row.draft_revision,
                    goal=row.goal,
                    epoch=int(row.epoch),
                    worker_id=worker_id,
                    lease_until_ms=lease_until,
                    mode=row.mode or SuggestionMode.CASES.value,
                    context=row.context,
                )
    except (IntegrityError, DBAPIError) as exc:
        if is_lock_error(exc):
            logger.info("suite suggestion claim lock busy, retry later")
        else:
            logger.warning("suite suggestion claim failed for %s: %s", request_id, exc)
        return None


async def renew_suite_suggestion_lease(lease: SuiteSuggestionLease, now_ms_value: int) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE suite_suggestion_requests
                        SET lease_until_ms = :lease_until
                        WHERE id = :request_id AND state = 'RUNNING'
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
        logger.warning("suite suggestion renew failed for %s: %s", lease.request_id, exc)
        return False


async def mark_suite_suggestion_dispatched(lease: SuiteSuggestionLease, now_ms_value: int) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE suite_suggestion_requests
                        SET dispatched_ms = :now
                        WHERE id = :request_id AND state = 'RUNNING'
                          AND epoch = :epoch AND worker_id = :worker_id
                          AND lease_until_ms > :now AND dispatched_ms IS NULL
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
        logger.warning("suite suggestion dispatch mark failed for %s: %s", lease.request_id, exc)
        return False


async def _commit_suite_suggestion_result(
    lease: SuiteSuggestionLease,
    wire: list[dict[str, object]],
    guidance: list[str] | None,
    model_version: str | None,
    now_ms_value: int,
) -> bool:
    guidance_sql = "CAST(:guidance AS jsonb)" if guidance is not None else "NULL"
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        f"""
                        UPDATE suite_suggestion_requests
                        SET state = 'COMPLETED', candidates = CAST(:candidates AS jsonb),
                            guidance = {guidance_sql},
                            model_version = :model_version, ended_ms = :now,
                            lease_until_ms = NULL, error_code = NULL, error_message = NULL
                        WHERE id = :request_id AND state = 'RUNNING'
                          AND epoch = :epoch AND worker_id = :worker_id
                          AND lease_until_ms > :now
                        """
                    ),
                    {
                        "candidates": canonical_json(wire),
                        "guidance": canonical_json(guidance or []),
                        "model_version": model_version[:200] if model_version else None,
                        "now": now_ms_value,
                        "request_id": lease.request_id,
                        "epoch": lease.epoch,
                        "worker_id": lease.worker_id,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("suite suggestion commit failed for %s: %s", lease.request_id, exc)
        return False


async def commit_suite_suggestion_candidates(
    lease: SuiteSuggestionLease,
    candidates: list[SuiteSuggestionCandidate],
    model_version: str,
    now_ms_value: int,
) -> bool:
    wire = [candidate.model_dump(mode="json") for candidate in candidates]
    return await _commit_suite_suggestion_result(lease, wire, None, model_version, now_ms_value)


async def commit_suite_suggestion_checks(
    lease: SuiteSuggestionLease,
    suggestions: list[SuiteCheckSuggestion],
    guidance: list[str],
    model_version: str | None,
    now_ms_value: int,
) -> bool:
    wire = [suggestion.model_dump(mode="json") for suggestion in suggestions]
    return await _commit_suite_suggestion_result(lease, wire, guidance, model_version, now_ms_value)


async def commit_suite_suggestion_failure(
    lease: SuiteSuggestionLease,
    code: str,
    message: str,
    now_ms_value: int,
) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE suite_suggestion_requests
                        SET state = 'FAILED', ended_ms = :now, lease_until_ms = NULL,
                            error_code = :code, error_message = :message
                        WHERE id = :request_id AND state = 'RUNNING'
                          AND epoch = :epoch AND worker_id = :worker_id
                          AND lease_until_ms > :now
                        """
                    ),
                    {
                        "now": now_ms_value,
                        "code": code[:80],
                        "message": message[:300],
                        "request_id": lease.request_id,
                        "epoch": lease.epoch,
                        "worker_id": lease.worker_id,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("suite suggestion failure commit failed for %s: %s", lease.request_id, exc)
        return False


async def _generate_with_lease(
    lease: SuiteSuggestionLease,
) -> tuple[list[SuiteSuggestionCandidate], str]:
    task = asyncio.create_task(generate_candidate_cases(lease.goal))
    try:
        next_renew = time.monotonic() + settings.heartbeat_ms / 1000
        while not task.done():
            await asyncio.wait({task}, timeout=0.2)
            if task.done():
                break
            if time.monotonic() >= next_renew:
                if not await renew_suite_suggestion_lease(lease, now_ms()):
                    raise _LeaseLost()
                next_renew = time.monotonic() + settings.heartbeat_ms / 1000
        return task.result()
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task


def _safe_failure_message(message: str, fallback: str) -> str:
    cleaned = "".join(
        ch for ch in message if ch in "\n\t" or (ord(ch) >= 0x20 and ord(ch) != 0x7F)
    ).strip()
    return cleaned[:300] or fallback


async def _generate_check_with_lease(
    lease: SuiteSuggestionLease,
) -> tuple[list[SuiteCheckSuggestion], list[str], str]:
    context = lease.context or {}
    task = asyncio.create_task(generate_check_suggestions(lease.goal, context))
    try:
        next_renew = time.monotonic() + settings.heartbeat_ms / 1000
        while not task.done():
            await asyncio.wait({task}, timeout=0.2)
            if task.done():
                break
            if time.monotonic() >= next_renew:
                if not await renew_suite_suggestion_lease(lease, now_ms()):
                    raise _LeaseLost()
                next_renew = time.monotonic() + settings.heartbeat_ms / 1000
        return task.result()
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task


async def process_suite_suggestion_lease(lease: SuiteSuggestionLease) -> None:
    if not await mark_suite_suggestion_dispatched(lease, now_ms()):
        return
    try:
        if lease.mode == SuggestionMode.CHECKS.value:
            context = lease.context or {}
            has_evidence = any(case.get("evidence") for case in context.get("cases", []))
            if not has_evidence:
                await commit_suite_suggestion_checks(
                    lease, [], guide_from_context(context), None, now_ms()
                )
                return
            suggestions, guidance, model_version = await _generate_check_with_lease(lease)
        else:
            candidates, model_version = await _generate_with_lease(lease)
    except _LeaseLost:
        return
    except ModelFailure as exc:
        await commit_suite_suggestion_failure(
            lease,
            exc.code,
            _safe_failure_message(exc.message, "模型调用失败，请重试"),
            now_ms(),
        )
        return
    except SuggestionOutputError as exc:
        await commit_suite_suggestion_failure(
            lease,
            "MODEL_INVALID_FORMAT",
            _safe_failure_message(str(exc), "模型返回格式不符合要求"),
            now_ms(),
        )
        return
    except asyncio.CancelledError:
        raise
    except Exception:  # noqa: BLE001 - isolate suggestion failures from other scheduling
        logger.exception("suite suggestion execution crashed for %s", lease.request_id)
        await commit_suite_suggestion_failure(
            lease, "EXECUTION_ERROR", "生成任务执行异常，请重试", now_ms()
        )
        return
    if lease.mode == SuggestionMode.CHECKS.value:
        await commit_suite_suggestion_checks(lease, suggestions, guidance, model_version, now_ms())
    else:
        await commit_suite_suggestion_candidates(lease, candidates, model_version, now_ms())


async def reap_expired_suite_suggestions(now_ms_value: int) -> int:
    async with async_session_factory() as session:
        request_ids = (
            await session.scalars(
                select(SuiteSuggestionRequestModel.id).where(
                    SuiteSuggestionRequestModel.state == SuiteSuggestionStatus.RUNNING.value,
                    SuiteSuggestionRequestModel.lease_until_ms <= now_ms_value,
                )
            )
        ).all()
    reaped = 0
    for request_id in request_ids:
        try:
            async with async_session_factory() as session:
                async with session.begin():
                    await set_lock_timeout(session)
                    row = (
                        await session.execute(
                            select(SuiteSuggestionRequestModel)
                            .where(SuiteSuggestionRequestModel.id == request_id)
                            .with_for_update()
                        )
                    ).scalar_one_or_none()
                    if (
                        row is None
                        or row.state != SuiteSuggestionStatus.RUNNING.value
                        or row.lease_until_ms is None
                        or row.lease_until_ms > now_ms_value
                    ):
                        continue
                    if row.dispatched_ms is None and row.epoch < 2:
                        row.state = SuiteSuggestionStatus.QUEUED.value
                        row.lease_until_ms = None
                        row.worker_id = None
                    else:
                        row.state = SuiteSuggestionStatus.FAILED.value
                        row.ended_ms = now_ms_value
                        row.lease_until_ms = None
                        row.error_code = "EXECUTION_ERROR"
                        row.error_message = "生成任务异常中断，请重试"
                    await session.flush()
                    reaped += 1
        except DBAPIError as exc:
            if is_lock_error(exc):
                logger.info("suite suggestion reap lock busy for %s", request_id)
            else:
                logger.warning("suite suggestion reap failed for %s: %s", request_id, exc)
    return reaped


async def drain_suite_suggestions(
    request_id: str | None = None,
    worker_id: str | None = None,
    max_attempts: int = 4,
) -> None:
    """Synchronously process one suggestion request (used by task receiver/tests)."""
    worker = worker_id or f"worker-{os.getpid()}"
    accept = (lambda item: item == request_id) if request_id is not None else None
    for _ in range(max_attempts):
        lease = await claim_next_suite_suggestion(worker, now_ms(), accept=accept)
        if lease is None:
            break
        await process_suite_suggestion_lease(lease)
