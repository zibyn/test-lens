from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Header, Path, Query, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.browser_stream import (
    BrowserSessionRef,
    resolve_exploration_browser_session,
)
from test_lens.exploration import service
from test_lens.exploration.schemas import (
    Exploration,
    ExplorationInteractionReply,
    ExplorationList,
    ExplorationRequest,
    ExplorationRequestList,
    ExplorationReview,
    SaveExplorationRequest,
    SaveExplorationReview,
)
from test_lens.identity.auth import require_principal
from test_lens.identity.principal import Principal
from test_lens.shared.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.post(
    "/exploration-requests",
    response_model=ExplorationRequest,
    status_code=status.HTTP_201_CREATED,
)
async def create_exploration_request(
    payload: SaveExplorationRequest,
    principal: Annotated[Principal, Depends(require_principal)],
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> ExplorationRequest:
    return await service.create_request(payload, idempotency_key, principal)


@router.get("/exploration-requests", response_model=ExplorationRequestList)
async def list_exploration_requests(
    principal: Annotated[Principal, Depends(require_principal)],
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> ExplorationRequestList:
    return await service.list_requests(offset, limit, principal)


@router.get("/exploration-requests/{request_id}", response_model=ExplorationRequest)
async def get_exploration_request(
    request_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> ExplorationRequest:
    return await service.get_request(request_id, principal)


@router.post(
    "/exploration-requests/{request_id}/start",
    response_model=ExplorationRequest,
    status_code=status.HTTP_202_ACCEPTED,
)
async def start_exploration_request(
    request_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> ExplorationRequest:
    return await service.start_request(request_id, principal)


@router.get(
    "/exploration-requests/{request_id}/browser-session",
    response_model=BrowserSessionRef,
)
async def get_exploration_browser_session(
    request_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> BrowserSessionRef:
    return await resolve_exploration_browser_session(request_id, principal)


@router.post(
    "/exploration-requests/{request_id}/pause",
    response_model=ExplorationRequest,
)
async def pause_exploration_request(
    request_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> ExplorationRequest:
    return await service.pause_request(request_id, principal)


@router.post(
    "/exploration-requests/{request_id}/cancel",
    response_model=ExplorationRequest,
)
async def cancel_exploration_request(
    request_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> ExplorationRequest:
    return await service.cancel_request(request_id, principal)


@router.post(
    "/exploration-requests/{request_id}/interactions/{interaction_id}/reply",
    response_model=ExplorationRequest,
)
async def reply_exploration_interaction(
    request_id: Annotated[str, Path(pattern=ID_PATTERN)],
    interaction_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: ExplorationInteractionReply,
    principal: Annotated[Principal, Depends(require_principal)],
) -> ExplorationRequest:
    return await service.reply_interaction(request_id, interaction_id, payload, principal)


@router.get("/explorations/{exploration_id}", response_model=Exploration)
async def get_exploration(
    exploration_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> Exploration:
    return await service.get_exploration(exploration_id, principal)


@router.post(
    "/explorations/{exploration_id}/reviews",
    response_model=ExplorationReview,
    status_code=status.HTTP_201_CREATED,
)
async def save_exploration_review(
    exploration_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: SaveExplorationReview,
    principal: Annotated[Principal, Depends(require_principal)],
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> ExplorationReview:
    return await service.save_review(exploration_id, payload, idempotency_key, principal)


@router.get("/explorations", response_model=ExplorationList)
async def list_explorations(
    principal: Annotated[Principal, Depends(require_principal)],
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    unlinked: Annotated[bool, Query()] = False,
) -> ExplorationList:
    return await service.list_explorations(offset, limit, principal, unlinked=unlinked)
