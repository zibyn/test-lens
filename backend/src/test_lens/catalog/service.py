"""Catalog use cases: systems, builds and environments."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens.catalog.models import BuildModel, EnvironmentModel, SystemModel
from test_lens.catalog.schemas import (
    Build,
    BuildCreate,
    BuildList,
    Environment,
    EnvironmentCreate,
    EnvironmentList,
    SystemCreate,
    SystemList,
    SystemPatch,
)
from test_lens.catalog.schemas import System as SystemSchema
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError
from test_lens.shared.ids import new_id


@dataclass(frozen=True)
class SystemSnapshot:
    id: str
    name: str
    description: str = ""


@dataclass(frozen=True)
class BuildSnapshot:
    id: str
    system_id: str
    build: str
    commit: str | None = None


@dataclass(frozen=True)
class EnvironmentSnapshot:
    id: str
    name: str
    adapter: str
    config: dict[str, Any]


async def load_system_snapshot(session: AsyncSession, system_id: str) -> SystemSnapshot:
    row = await session.get(SystemModel, system_id)
    if row is None:
        raise ApiError(422, "INVALID_REFERENCE", f"被测对象不存在: {system_id}", "system_id")
    return SystemSnapshot(id=row.id, name=row.name, description=row.description)


async def load_build_snapshot(
    session: AsyncSession, build_id: str, system_id: str
) -> BuildSnapshot:
    row = await session.get(BuildModel, build_id)
    if row is None:
        raise ApiError(422, "INVALID_REFERENCE", f"被测版本不存在: {build_id}", "build_id")
    if row.system_id != system_id:
        raise ApiError(422, "INVALID_REFERENCE", "被测版本不属于该被测对象", "build_id")
    return BuildSnapshot(
        id=row.id,
        system_id=row.system_id,
        build=row.build,
        commit=row.commit,
    )


async def load_environment_snapshot(
    session: AsyncSession, environment_id: str
) -> EnvironmentSnapshot:
    row = await session.get(EnvironmentModel, environment_id)
    if row is None:
        raise ApiError(
            422, "INVALID_REFERENCE", f"运行环境不存在: {environment_id}", "environment_id"
        )
    return EnvironmentSnapshot(
        id=row.id,
        name=row.name,
        adapter=row.adapter,
        config=row.config,
    )


def _system(row: SystemModel) -> SystemSchema:
    return SystemSchema(
        id=row.id,
        name=row.name,
        description=row.description,
        created_ms=row.created_ms,
    )


def _build(row: BuildModel) -> Build:
    return Build(
        id=row.id,
        system_id=row.system_id,
        build=row.build,
        commit=row.commit,
        created_ms=row.created_ms,
    )


def _environment(row: EnvironmentModel) -> Environment:
    return Environment(
        id=row.id,
        name=row.name,
        adapter=row.adapter,
        config=row.config,
        created_ms=row.created_ms,
    )


async def create_system(payload: SystemCreate) -> SystemSchema:
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                session.add(
                    SystemModel(
                        id=payload.id,
                        name=payload.name,
                        description=payload.description,
                        created_ms=created,
                    )
                )
                await session.flush()
    except IntegrityError as exc:
        raise ApiError(409, "SYSTEM_EXISTS", "系统 ID 已存在", "id") from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return SystemSchema(
        id=payload.id,
        name=payload.name,
        description=payload.description,
        created_ms=created,
    )


async def list_systems(offset: int, limit: int) -> SystemList:
    async with async_session_factory() as session:
        total = await session.scalar(select(func.count()).select_from(SystemModel))
        rows = list(
            (
                await session.scalars(
                    select(SystemModel)
                    .order_by(SystemModel.created_ms.desc(), SystemModel.id.asc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
    return SystemList(items=[_system(row) for row in rows], total=int(total or 0))


async def get_system(system_id: str) -> SystemSchema:
    async with async_session_factory() as session:
        row = await session.get(SystemModel, system_id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "被测对象不存在")
    return _system(row)


async def update_system(system_id: str, payload: SystemPatch) -> SystemSchema:
    changes = payload.model_dump(mode="json", exclude_unset=True)
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(SystemModel).where(SystemModel.id == system_id).with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "被测对象不存在")
                if "name" in changes:
                    row.name = changes["name"]
                if "description" in changes:
                    row.description = changes["description"]
                await session.flush()
                return _system(row)
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


async def list_builds(system_id: str, offset: int, limit: int) -> BuildList:
    async with async_session_factory() as session:
        system = await session.get(SystemModel, system_id)
        if system is None:
            raise ApiError(404, "NOT_FOUND", "被测对象不存在")
        total = await session.scalar(
            select(func.count()).select_from(BuildModel).where(BuildModel.system_id == system_id)
        )
        rows = list(
            (
                await session.scalars(
                    select(BuildModel)
                    .where(BuildModel.system_id == system_id)
                    .order_by(BuildModel.created_ms.desc(), BuildModel.id.asc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
    return BuildList(items=[_build(row) for row in rows], total=int(total or 0))


async def create_build(system_id: str, payload: BuildCreate) -> Build:
    created = now_ms()
    build_id = new_id("bld")
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                system = await session.get(SystemModel, system_id)
                if system is None:
                    raise ApiError(404, "NOT_FOUND", "被测对象不存在")
                session.add(
                    BuildModel(
                        id=build_id,
                        system_id=system_id,
                        build=payload.build,
                        commit=payload.commit,
                        created_ms=created,
                    )
                )
                await session.flush()
    except IntegrityError as exc:
        raise ApiError(409, "BUILD_EXISTS", "该被测版本已登记", "build") from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return Build(
        id=build_id,
        system_id=system_id,
        build=payload.build,
        commit=payload.commit,
        created_ms=created,
    )


async def list_environments(offset: int, limit: int) -> EnvironmentList:
    async with async_session_factory() as session:
        total = await session.scalar(select(func.count()).select_from(EnvironmentModel))
        rows = list(
            (
                await session.scalars(
                    select(EnvironmentModel)
                    .order_by(EnvironmentModel.created_ms.desc(), EnvironmentModel.id.asc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
    return EnvironmentList(items=[_environment(row) for row in rows], total=int(total or 0))


async def create_environment(payload: EnvironmentCreate) -> Environment:
    from test_lens.execution.adapters import get_adapter

    adapter = get_adapter(payload.adapter)
    if adapter is None:
        raise ApiError(422, "VALIDATION_ERROR", f"未知的适配器: {payload.adapter}", "adapter")
    try:
        adapter.validate_config(payload.config)
    except ValueError as exc:
        raise ApiError(422, "VALIDATION_ERROR", str(exc), "config") from exc
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                session.add(
                    EnvironmentModel(
                        id=payload.id,
                        name=payload.name,
                        adapter=payload.adapter,
                        config=payload.config,
                        created_ms=created,
                    )
                )
                await session.flush()
    except IntegrityError as exc:
        raise ApiError(409, "ENVIRONMENT_EXISTS", "运行环境 ID 已存在", "id") from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return Environment(
        id=payload.id,
        name=payload.name,
        adapter=payload.adapter,
        config=payload.config,
        created_ms=created,
    )
