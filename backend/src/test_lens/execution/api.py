from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Header, Path, Query, Response, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.evaluation.results import Verdict
from test_lens.execution import service
from test_lens.execution.schemas import (
    LiveRunRequest,
    Run,
    RunList,
    RunState,
    TrialDetail,
    TrialList,
)
from test_lens.shared.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.post("/runs", response_model=Run, status_code=status.HTTP_202_ACCEPTED)
async def start_live_run(
    payload: LiveRunRequest,
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key", min_length=8, max_length=128)],
) -> Run:
    return await service.create_live_run(payload, idempotency_key)


@router.get("/runs", response_model=RunList)
async def list_runs(
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    suite_id: Annotated[str | None, Query(pattern=ID_PATTERN)] = None,
    state: RunState | None = None,
    baseline_for: Annotated[str | None, Query(pattern=ID_PATTERN)] = None,
) -> RunList:
    return await service.list_runs(offset, limit, suite_id, state, baseline_for)


@router.get("/runs/{run_id}", response_model=Run)
async def get_run(run_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> Run:
    return await service.get_run(run_id)


@router.post("/runs/{run_id}/cancel", response_model=Run)
async def cancel_run(run_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> Run:
    return await service.cancel_run(run_id)


@router.get("/runs/{run_id}/trials", response_model=TrialList)
async def list_trials(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    verdict: Verdict | None = None,
) -> TrialList:
    return await service.list_trials(
        run_id, offset, limit, verdict.value if verdict is not None else None
    )


@router.get("/trials/{trial_id}", response_model=TrialDetail)
async def get_trial(trial_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> TrialDetail:
    return await service.get_trial(trial_id)


@router.get(
    "/artifacts/{artifact_id}",
    response_class=Response,
    responses={
        200: {
            "content": {
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}}
            },
            "description": "成功",
        }
    },
)
async def get_artifact(
    artifact_id: Annotated[str, Path(pattern=ID_PATTERN)],
) -> Response:
    body = await service.get_artifact(artifact_id)
    return Response(content=body, media_type="application/octet-stream")
