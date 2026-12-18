from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Path, Query, status

from test_lens import application
from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.schemas import ID_PATTERN, Ref, SaveSuite, SuiteList, SuiteRevision

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.post("/suites", response_model=Ref, status_code=status.HTTP_201_CREATED)
async def save_suite(payload: SaveSuite) -> Ref:
    return await application.save_suite(payload)


@router.get("/suites", response_model=SuiteList)
async def list_suites(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    id_filter: Annotated[str | None, Query(alias="id", pattern=ID_PATTERN)] = None,
) -> SuiteList:
    return await application.list_suites(offset, limit, id_filter)


@router.get("/suites/{id}/{rev}", response_model=SuiteRevision)
async def get_suite(
    id: Annotated[str, Path(pattern=ID_PATTERN)],
    rev: Annotated[int, Path(ge=1)],
) -> SuiteRevision:
    return await application.get_suite_revision(id, rev)
