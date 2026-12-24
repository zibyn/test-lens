from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Path, Query, Response, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.catalog import service, target_service
from test_lens.catalog.schemas import (
    Build,
    BuildCreate,
    BuildList,
    CatalogTarget,
    CatalogTargetCreate,
    CatalogTargetList,
    CatalogTargetUpdate,
    Environment,
    EnvironmentCreate,
    EnvironmentList,
    System,
    SystemCreate,
    SystemList,
    SystemPatch,
)
from test_lens.identity import auth
from test_lens.identity.principal import Principal
from test_lens.shared.errors import ApiError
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


def _catalog_target(record: target_service.CatalogTargetRecord) -> CatalogTarget:
    return CatalogTarget(
        build_id=record.build_id,
        base_url=record.base_url,
        systems=record.systems,
        created_ms=record.created_ms,
        updated_ms=record.updated_ms,
    )


@router.get("/catalog-targets", response_model=CatalogTargetList)
async def list_catalog_targets(
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> CatalogTargetList:
    records = await target_service.list_catalog_targets()
    items = [_catalog_target(record) for record in records]
    return CatalogTargetList(items=items, total=len(items))


@router.post(
    "/catalog-targets",
    response_model=CatalogTarget,
    status_code=status.HTTP_201_CREATED,
)
async def create_catalog_target(
    payload: CatalogTargetCreate,
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> CatalogTarget:
    config = target_service.validate_catalog_target_payload(
        {"base_url": payload.base_url, "systems": payload.systems}
    )
    record = await target_service.create_catalog_target(payload.build_id, config)
    return _catalog_target(record)


@router.put("/catalog-targets/{build_id}", response_model=CatalogTarget)
async def update_catalog_target(
    build_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: CatalogTargetUpdate,
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> CatalogTarget:
    if payload.build_id is not None and payload.build_id != build_id:
        raise ApiError(422, "VALIDATION_ERROR", "构建 ID 与路径不一致", "build_id")
    config = target_service.validate_catalog_target_payload(
        {"base_url": payload.base_url, "systems": payload.systems}
    )
    record = await target_service.update_catalog_target(build_id, config)
    return _catalog_target(record)


@router.delete("/catalog-targets/{build_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_catalog_target(
    build_id: Annotated[str, Path(pattern=ID_PATTERN)],
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> Response:
    await target_service.delete_catalog_target(build_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
