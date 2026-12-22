from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Header, Path, Query, Response, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.shared.schemas import ID_PATTERN
from test_lens.suites import service
from test_lens.suites.schemas import (
    CreateSuiteDraft,
    DraftKind,
    PublishSuiteDraft,
    SaveSuiteVersion,
    SuiteDetail,
    SuiteDraft,
    SuiteDraftList,
    SuiteList,
    SuiteVersion,
    SuiteVersionRef,
    UpdateSuiteDraft,
)

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.post(
    "/suites/{suite_id}/versions",
    response_model=SuiteVersionRef,
    status_code=status.HTTP_201_CREATED,
)
async def save_suite_version(
    suite_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: SaveSuiteVersion,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> SuiteVersionRef:
    return await service.save_suite_version(suite_id, payload, idempotency_key)


@router.get("/suites", response_model=SuiteList)
async def list_suites(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> SuiteList:
    return await service.list_suites(offset, limit)


@router.get("/suites/{suite_id}", response_model=SuiteDetail)
async def get_suite(suite_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> SuiteDetail:
    return await service.get_suite(suite_id)


@router.get("/suites/{suite_id}/versions/{version}", response_model=SuiteVersion)
async def get_suite_version(
    suite_id: Annotated[str, Path(pattern=ID_PATTERN)],
    version: Annotated[int, Path(ge=1)],
) -> SuiteVersion:
    return await service.get_suite_version(suite_id, version)


@router.post(
    "/suite-drafts",
    response_model=SuiteDraft,
    status_code=status.HTTP_201_CREATED,
)
async def create_suite_draft(payload: CreateSuiteDraft) -> SuiteDraft:
    return await service.create_draft(payload)


@router.get("/suite-drafts", response_model=SuiteDraftList)
async def list_suite_drafts(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    kind: DraftKind | None = None,
    source_exploration_id: Annotated[str | None, Query(pattern=ID_PATTERN)] = None,
    target_suite_id: Annotated[str | None, Query(max_length=64)] = None,
) -> SuiteDraftList:
    return await service.list_drafts(
        offset,
        limit,
        kind=kind,
        source_exploration_id=source_exploration_id,
        target_suite_id=target_suite_id,
    )


@router.get("/suite-drafts/{draft_id}", response_model=SuiteDraft)
async def get_suite_draft(draft_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> SuiteDraft:
    return await service.get_draft(draft_id)


@router.put("/suite-drafts/{draft_id}", response_model=SuiteDraft)
async def update_suite_draft(
    draft_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: UpdateSuiteDraft,
) -> SuiteDraft:
    return await service.update_draft(draft_id, payload)


@router.delete("/suite-drafts/{draft_id}", status_code=status.HTTP_204_NO_CONTENT)
async def abandon_suite_draft(draft_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> Response:
    await service.abandon_draft(draft_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post(
    "/suite-drafts/{draft_id}/publish",
    response_model=SuiteVersionRef,
    status_code=status.HTTP_201_CREATED,
)
async def publish_suite_draft(
    draft_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: PublishSuiteDraft,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> SuiteVersionRef:
    return await service.publish_draft(draft_id, payload, idempotency_key)
