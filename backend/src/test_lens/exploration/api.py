from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Header, Path, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.exploration import service
from test_lens.exploration.schemas import Exploration, SaveExploration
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
