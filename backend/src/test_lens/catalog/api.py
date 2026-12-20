from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Path, Query, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.catalog import service
from test_lens.catalog.schemas import (
    Build,
    BuildCreate,
    BuildList,
    Environment,
    EnvironmentCreate,
    EnvironmentList,
    System,
    SystemCreate,
    SystemList,
    SystemPatch,
)
from test_lens.shared.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.get("/systems", response_model=SystemList)
async def list_systems(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> SystemList:
    return await service.list_systems(offset, limit)


@router.post("/systems", response_model=System, status_code=status.HTTP_201_CREATED)
async def create_system(payload: SystemCreate) -> System:
    return await service.create_system(payload)


@router.get("/systems/{system_id}", response_model=System)
async def get_system(system_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> System:
    return await service.get_system(system_id)


@router.patch("/systems/{system_id}", response_model=System)
async def update_system(
    system_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: SystemPatch,
) -> System:
    return await service.update_system(system_id, payload)


@router.get("/systems/{system_id}/builds", response_model=BuildList)
async def list_builds(
    system_id: Annotated[str, Path(pattern=ID_PATTERN)],
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> BuildList:
    return await service.list_builds(system_id, offset, limit)


@router.post(
    "/systems/{system_id}/builds",
    response_model=Build,
    status_code=status.HTTP_201_CREATED,
)
async def create_build(
    system_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: BuildCreate,
) -> Build:
    return await service.create_build(system_id, payload)


@router.get("/environments", response_model=EnvironmentList)
async def list_environments(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> EnvironmentList:
    return await service.list_environments(offset, limit)


@router.post("/environments", response_model=Environment, status_code=status.HTTP_201_CREATED)
async def create_environment(payload: EnvironmentCreate) -> Environment:
    return await service.create_environment(payload)
