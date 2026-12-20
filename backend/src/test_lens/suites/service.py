"""Suite version storage and queries."""

from __future__ import annotations

from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError, CompileError
from test_lens.suites.compiler import validate_suite
from test_lens.suites.models import SuiteModel, SuiteVersionModel
from test_lens.suites.schemas import (
    SaveSuiteVersion,
    SuiteDetail,
    SuiteList,
    SuiteListItem,
    SuiteVersion,
    SuiteVersionRef,
    SuiteVersionSummary,
)


def _translate_compile_error(exc: CompileError) -> ApiError:
    return ApiError(422, exc.code, exc.message, exc.field)


async def save_suite_version(suite_id: str, payload: SaveSuiteVersion) -> SuiteVersionRef:
    spec = payload.spec.model_dump(mode="json", by_alias=True, exclude_unset=True)
    try:
        validate_suite(spec)
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await session.execute(
                    text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
                    {"key": f"suite:{suite_id}"},
                )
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
                        created_ms=created,
                    )
                )
                await session.flush()
    except IntegrityError as exc:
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
        created_ms=row.created_ms,
    )
