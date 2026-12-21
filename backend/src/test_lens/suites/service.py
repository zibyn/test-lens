"""Suite version storage and queries."""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.exploration.models import ExplorationModel, ExplorationReviewModel
from test_lens.shared.canonical import canonical_sha
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError, CompileError
from test_lens.suites.compiler import validate_suite
from test_lens.suites.models import SuiteModel, SuiteVersionModel
from test_lens.suites.schemas import (
    ExecutionBinding,
    SaveSuiteVersion,
    SuiteDefinition,
    SuiteDetail,
    SuiteList,
    SuiteListItem,
    SuiteVersion,
    SuiteVersionRef,
    SuiteVersionSummary,
    VersionSource,
)


def _translate_compile_error(exc: CompileError) -> ApiError:
    return ApiError(422, exc.code, exc.message, exc.field)


def _source_of(row: SuiteVersionModel) -> VersionSource | None:
    if row.source_exploration_id is None or row.source_review_id is None:
        return None
    return VersionSource(
        exploration_id=row.source_exploration_id,
        review_id=row.source_review_id,
    )


async def _validate_discovery_source(
    session, payload: SaveSuiteVersion, spec: dict[str, Any]
) -> None:
    source = payload.source
    if source is None:
        return
    exploration = await session.get(ExplorationModel, source.exploration_id)
    if exploration is None:
        raise ApiError(422, "INVALID_REFERENCE", "探索记录不存在", "source.exploration_id")
    review = await session.get(ExplorationReviewModel, source.review_id)
    if review is None or review.exploration_id != source.exploration_id:
        raise ApiError(422, "INVALID_REFERENCE", "复核记录不存在", "source.review_id")
    latest_id = await session.scalar(
        select(ExplorationReviewModel.id)
        .where(ExplorationReviewModel.exploration_id == source.exploration_id)
        .order_by(ExplorationReviewModel.created_ms.desc(), ExplorationReviewModel.id.desc())
        .limit(1)
    )
    if review.decision != "CONFIRMED" or latest_id != review.id:
        raise ApiError(
            409,
            "REVIEW_NOT_CONFIRMED",
            "只有最新的确认复核才能生成任务版本",
            "source.review_id",
        )
    goal = spec.get("goal")
    if not isinstance(goal, str) or not goal.strip():
        raise ApiError(422, "VALIDATION_ERROR", "从发现发布时必须明确任务目标", "spec.goal")
    if payload.spec.execution_binding is None:
        raise ApiError(
            422, "VALIDATION_ERROR", "从发现发布时必须选择受信任执行绑定", "spec.execution_binding"
        )


def _validate_execution_binding(spec: SuiteDefinition) -> None:
    binding = spec.execution_binding
    if binding is None:
        return
    for case in spec.cases:
        has_steps = len(case.steps) > 0
        has_sources = len(case.sources) > 0
        if binding is ExecutionBinding.EXTERNAL_SOURCES and (has_steps or not has_sources):
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                "用例必须声明外部事实来源以匹配执行绑定",
                "spec.execution_binding",
            )
        if binding is ExecutionBinding.STEPS and not has_steps:
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                "用例必须声明已注册执行步骤以匹配执行绑定",
                "spec.execution_binding",
            )


async def _replay_version(session, key: str, request_sha: str) -> SuiteVersionRef | None:
    row = (
        await session.execute(select(SuiteVersionModel).where(SuiteVersionModel.request_key == key))
    ).scalar_one_or_none()
    if row is None:
        return None
    if row.request_sha != request_sha:
        raise ApiError(
            409,
            "IDEMPOTENCY_CONFLICT",
            "幂等键已被不同请求使用",
            "Idempotency-Key",
        )
    return SuiteVersionRef(id=row.suite_id, version=row.version)


async def save_suite_version(
    suite_id: str, payload: SaveSuiteVersion, idempotency_key: str | None = None
) -> SuiteVersionRef:
    spec = payload.spec.model_dump(mode="json", by_alias=True, exclude_unset=True)
    request_sha = canonical_sha(
        {"suite_id": suite_id, **payload.model_dump(mode="json", by_alias=True)}
    )
    if idempotency_key is not None:
        async with async_session_factory() as session:
            replayed = await _replay_version(session, idempotency_key, request_sha)
        if replayed is not None:
            return replayed
    try:
        validate_suite(spec)
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc
    _validate_execution_binding(payload.spec)
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await session.execute(
                    text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
                    {"key": f"suite:{suite_id}"},
                )
                if idempotency_key is not None:
                    replayed = await _replay_version(session, idempotency_key, request_sha)
                    if replayed is not None:
                        return replayed
                await _validate_discovery_source(session, payload, spec)
                current = await session.scalar(
                    text(
                        "SELECT COALESCE(MAX(version), 0) FROM suite_versions WHERE suite_id = :id"
                    ),
                    {"id": suite_id},
                )
                if int(current or 0) != payload.expected_version:
                    raise ApiError(409, "VERSION_CONFLICT", "测试集已被更新", "expected_version")
                version = payload.expected_version + 1
                if version == 1:
                    exists = await session.get(SuiteModel, suite_id)
                    if exists is None:
                        session.add(SuiteModel(id=suite_id, created_ms=created))
                        await session.flush()
                session.add(
                    SuiteVersionModel(
                        suite_id=suite_id,
                        version=version,
                        name=spec["name"],
                        spec=spec,
                        source_exploration_id=(
                            payload.source.exploration_id if payload.source else None
                        ),
                        source_review_id=payload.source.review_id if payload.source else None,
                        request_key=idempotency_key,
                        request_sha=request_sha if idempotency_key is not None else None,
                        created_ms=created,
                    )
                )
                await session.flush()
    except IntegrityError as exc:
        if idempotency_key is not None:
            async with async_session_factory() as session:
                replayed = await _replay_version(session, idempotency_key, request_sha)
            if replayed is not None:
                return replayed
        raise ApiError(409, "VERSION_CONFLICT", "测试集已被更新", "expected_version") from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return SuiteVersionRef(id=suite_id, version=version)


async def list_suites(offset: int, limit: int) -> SuiteList:
    async with async_session_factory() as session:
        total = await session.scalar(select(func.count()).select_from(SuiteModel))
        rows = (
            await session.execute(
                text(
                    """
                    SELECT s.id, v.name, v.version, v.created_ms
                    FROM suites s
                    JOIN suite_versions v
                      ON v.suite_id = s.id
                     AND v.version = (
                       SELECT MAX(version) FROM suite_versions WHERE suite_id = s.id
                     )
                    ORDER BY v.created_ms DESC, s.id ASC
                    OFFSET :offset LIMIT :limit
                    """
                ),
                {"offset": offset, "limit": limit},
            )
        ).all()
    items = [
        SuiteListItem(
            id=row.id,
            name=row.name,
            latest_version=int(row.version),
            created_ms=row.created_ms,
        )
        for row in rows
    ]
    return SuiteList(items=items, total=int(total or 0))


async def get_suite(suite_id: str) -> SuiteDetail:
    async with async_session_factory() as session:
        suite = await session.get(SuiteModel, suite_id)
        if suite is None:
            raise ApiError(404, "NOT_FOUND", "测试集不存在")
        versions = list(
            (
                await session.scalars(
                    select(SuiteVersionModel)
                    .where(SuiteVersionModel.suite_id == suite_id)
                    .order_by(SuiteVersionModel.version.desc())
                )
            ).all()
        )
    if not versions:
        raise ApiError(404, "NOT_FOUND", "测试集不存在")
    latest = versions[0]
    return SuiteDetail(
        id=suite.id,
        created_ms=suite.created_ms,
        name=latest.name,
        latest_version=latest.version,
        versions=[
            SuiteVersionSummary(
                version=row.version,
                name=row.name,
                created_ms=row.created_ms,
                case_count=len(row.spec.get("cases", [])),
                source=_source_of(row),
            )
            for row in versions
        ],
    )


async def get_suite_version(suite_id: str, version: int) -> SuiteVersion:
    async with async_session_factory() as session:
        row = await session.get(SuiteVersionModel, (suite_id, version))
    if row is None:
        raise ApiError(404, "NOT_FOUND", "测试集版本不存在")
    return SuiteVersion(
        id=row.suite_id,
        version=row.version,
        spec=row.spec,
        source=_source_of(row),
        created_ms=row.created_ms,
    )
