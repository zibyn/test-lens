from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Header, Path, Query, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.exploration import service
from test_lens.exploration.schemas import (
    Exploration,
    ExplorationList,
    ExplorationReview,
    SaveExploration,
    SaveExplorationReview,
)
from test_lens.shared.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.post(
    "/explorations",
    response_model=Exploration,
    status_code=status.HTTP_201_CREATED,
)
async def create_exploration(
    payload: SaveExploration,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> Exploration:
    return await service.create_exploration(payload, idempotency_key)


@router.get("/explorations/{exploration_id}", response_model=Exploration)
async def get_exploration(
    exploration_id: Annotated[str, Path(pattern=ID_PATTERN)],
) -> Exploration:
    return await service.get_exploration(exploration_id)


@router.post(
    "/explorations/{exploration_id}/reviews",
    response_model=ExplorationReview,
    status_code=status.HTTP_201_CREATED,
)
async def save_exploration_review(
    exploration_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: SaveExplorationReview,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> ExplorationReview:
    return await service.save_review(exploration_id, payload, idempotency_key)


@router.get("/explorations", response_model=ExplorationList)
async def list_explorations(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> ExplorationList:
    return await service.list_explorations(offset, limit)
