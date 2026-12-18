from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Path, Query, status

from test_lens import application
from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.schemas import ID_PATTERN, Ref, SaveTarget, TargetList, TargetRevision

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.post("/targets", response_model=Ref, status_code=status.HTTP_201_CREATED)
async def save_target(payload: SaveTarget) -> Ref:
    return await application.save_target(payload)


@router.get("/targets", response_model=TargetList)
async def list_targets(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    id_filter: Annotated[str | None, Query(alias="id", pattern=ID_PATTERN)] = None,
) -> TargetList:
    return await application.list_targets(offset, limit, id_filter)


@router.get("/targets/{id}/{rev}", response_model=TargetRevision)
async def get_target(
    id: Annotated[str, Path(pattern=ID_PATTERN)],
    rev: Annotated[int, Path(ge=1)],
) -> TargetRevision:
    return await application.get_target_revision(id, rev)
