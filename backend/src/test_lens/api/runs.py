from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Header, Path, Query, Response, status

from test_lens import application
from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.domain.states import RunState, Verdict
from test_lens.schemas import (
    ID_PATTERN,
    Run,
    RunList,
    StartRun,
    Summary,
    TrialList,
)

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


class MarkdownResponse(Response):
    media_type = "text/markdown"


@router.post("/runs", response_model=Run, status_code=status.HTTP_202_ACCEPTED)
async def start_run(
    payload: StartRun,
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key", min_length=8, max_length=128)],
) -> Run:
    return await application.start_run(payload, idempotency_key)


@router.get("/runs", response_model=RunList)
async def list_runs(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    suite_id: Annotated[str | None, Query(pattern=ID_PATTERN)] = None,
    state: RunState | None = None,
) -> RunList:
    return await application.list_runs(
        offset, limit, suite_id, state.value if state is not None else None
    )


@router.get("/runs/{run_id}", response_model=Run)
async def get_run(run_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> Run:
    return await application.get_run(run_id)


@router.post("/runs/{run_id}/cancel", response_model=Run)
async def cancel_run(run_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> Run:
    return await application.cancel_run(run_id)


@router.get("/runs/{run_id}/trials", response_model=TrialList)
async def list_trials(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    verdict: Verdict | None = None,
) -> TrialList:
    return await application.list_trials(
        run_id, offset, limit, verdict.value if verdict is not None else None
    )


@router.get("/runs/{run_id}/summary", response_model=Summary)
async def get_summary(run_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> Summary:
    return await application.get_summary(run_id)


@router.get(
    "/runs/{run_id}/reports/{kind}",
    response_class=MarkdownResponse,
    responses={
        200: {
            "content": {"text/markdown": {"schema": {"type": "string", "minLength": 1}}},
            "description": "成功",
        }
    },
)
async def get_report(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    kind: Literal["test", "analysis"],
) -> MarkdownResponse:
    markdown = await application.get_report(run_id, kind)
    return MarkdownResponse(content=markdown)
