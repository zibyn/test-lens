"""Database-backed build history catalog target storage."""

from __future__ import annotations

import re
from typing import TYPE_CHECKING, Any

from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.catalog.models import CatalogTargetModel
from test_lens.catalog.targets import CatalogTargetConfig
from test_lens.config import settings
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError
from test_lens.shared.schemas import ID_PATTERN, StrictModel

if TYPE_CHECKING:
    from test_lens.execution.adapters.catalog import CatalogTarget


class CatalogTargetRecord(StrictModel):
    build_id: str
    base_url: str
    systems: list[str]
    created_ms: int
    updated_ms: int


def _validation_error_summary(exc: ValidationError) -> tuple[str, str | None]:
    first = exc.errors()[0]
    field = ".".join(str(part) for part in first.get("loc", ())) or None
    message = str(first.get("msg") or "catalog 目标配置无效")
    if message.startswith("Value error, "):
        message = message[len("Value error, ") :]
    return message, field


def validate_catalog_target_payload(data: dict[str, Any]) -> CatalogTargetConfig:
    try:
        return CatalogTargetConfig.model_validate(data)
    except ValidationError as exc:
        message, field = _validation_error_summary(exc)
        raise ApiError(422, "VALIDATION_ERROR", message, field) from exc


def _catalog_record(row: CatalogTargetModel) -> CatalogTargetRecord:
    return CatalogTargetRecord(
        build_id=row.build_id,
        base_url=row.base_url,
        systems=list(row.systems),
        created_ms=row.created_ms,
        updated_ms=row.updated_ms,
    )


def _validate_build_id(build_id: str) -> str:
    if not isinstance(build_id, str) or re.fullmatch(ID_PATTERN, build_id) is None:
        raise ApiError(422, "VALIDATION_ERROR", "catalog 目标构建 ID 无效", "build_id")
    return build_id


async def list_catalog_targets() -> list[CatalogTargetRecord]:
    async with async_session_factory() as session:
        rows = (
            await session.scalars(
                select(CatalogTargetModel).order_by(
                    CatalogTargetModel.created_ms.desc(), CatalogTargetModel.build_id.asc()
                )
            )
        ).all()
    return [_catalog_record(row) for row in rows]


async def get_catalog_target_config(build_id: str) -> CatalogTargetRecord | None:
    async with async_session_factory() as session:
        row = await session.get(CatalogTargetModel, build_id)
    if row is None:
        return None
    return _catalog_record(row)


async def create_catalog_target(
    build_id: str, config: CatalogTargetConfig
) -> CatalogTargetRecord:
    valid_build_id = _validate_build_id(build_id)
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                session.add(
                    CatalogTargetModel(
                        build_id=valid_build_id,
                        base_url=config.base_url,
                        systems=list(config.systems),
                        created_ms=created,
                        updated_ms=created,
                    )
                )
                await session.flush()
    except IntegrityError as exc:
        raise ApiError(
            409, "CATALOG_TARGET_EXISTS", "构建历史核验目标已存在", "build_id"
        ) from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return CatalogTargetRecord(
        build_id=valid_build_id,
        base_url=config.base_url,
        systems=list(config.systems),
        created_ms=created,
        updated_ms=created,
    )


async def update_catalog_target(
    build_id: str, config: CatalogTargetConfig
) -> CatalogTargetRecord:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(CatalogTargetModel)
                        .where(CatalogTargetModel.build_id == build_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "构建历史核验目标不存在")
                row.base_url = config.base_url
                row.systems = list(config.systems)
                row.updated_ms = now_ms()
                await session.flush()
                return _catalog_record(row)
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


async def delete_catalog_target(build_id: str) -> None:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(CatalogTargetModel)
                        .where(CatalogTargetModel.build_id == build_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "构建历史核验目标不存在")
                await session.delete(row)
                await session.flush()
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


async def resolve_catalog_target(build_id: str) -> CatalogTarget | None:
    from test_lens.execution.adapters.catalog import CatalogTarget

    async with async_session_factory() as session:
        row = await session.get(CatalogTargetModel, build_id)
    if row is None:
        return None
    try:
        config = CatalogTargetConfig.model_validate(
            {"base_url": row.base_url, "systems": row.systems}
        )
    except ValidationError as exc:
        message, _ = _validation_error_summary(exc)
        raise ValueError(message) from exc
    return CatalogTarget(
        base_url=config.base_url,
        systems=tuple(config.systems),
        timeout_ms=settings.catalog_timeout_ms,
        max_pages=settings.catalog_max_pages,
        max_response_bytes=settings.catalog_max_response_bytes,
    )
