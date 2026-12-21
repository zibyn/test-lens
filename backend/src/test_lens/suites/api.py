from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Header, Path, Query, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.shared.schemas import ID_PATTERN
from test_lens.suites import service
from test_lens.suites.schemas import (
    SaveSuiteVersion,
    SuiteDetail,
    SuiteList,
    SuiteVersion,
    SuiteVersionRef,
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
