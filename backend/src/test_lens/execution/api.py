from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Header, Path, Query, Response, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.browser_stream import BrowserSessionRef, resolve_run_browser_session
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
from test_lens.identity.auth import require_principal
from test_lens.identity.principal import Principal
from test_lens.shared.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.post("/runs", response_model=Run, status_code=status.HTTP_202_ACCEPTED)
async def start_live_run(
    payload: LiveRunRequest,
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key", min_length=8, max_length=128)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> Run:
    return await service.create_live_run(payload, idempotency_key, principal)


@router.get("/runs", response_model=RunList)
async def list_runs(
    principal: Annotated[Principal, Depends(require_principal)],
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    suite_id: Annotated[str | None, Query(pattern=ID_PATTERN)] = None,
    state: RunState | None = None,
    baseline_for: Annotated[str | None, Query(pattern=ID_PATTERN)] = None,
) -> RunList:
    return await service.list_runs(
        offset, limit, suite_id, state, baseline_for, principal=principal
    )


@router.get("/runs/{run_id}", response_model=Run)
async def get_run(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> Run:
    return await service.get_run(run_id, principal)


@router.post("/runs/{run_id}/cancel", response_model=Run)
async def cancel_run(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> Run:
    return await service.cancel_run(run_id, principal)


@router.get("/runs/{run_id}/browser-session", response_model=BrowserSessionRef)
async def get_run_browser_session(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> BrowserSessionRef:
    return await resolve_run_browser_session(run_id, principal)


@router.get("/runs/{run_id}/trials", response_model=TrialList)
async def list_trials(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    verdict: Verdict | None = None,
) -> TrialList:
    return await service.list_trials(
        run_id, offset, limit, verdict.value if verdict is not None else None, principal
    )


@router.get("/trials/{trial_id}", response_model=TrialDetail)
async def get_trial(
    trial_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> TrialDetail:
    return await service.get_trial(trial_id, principal)


@router.get(
    "/artifacts/{artifact_id}",
    response_class=Response,
    responses={
        200: {
            "content": {
                "image/png": {"schema": {"type": "string", "format": "binary"}},
                "image/jpeg": {"schema": {"type": "string", "format": "binary"}},
                "application/json": {"schema": {"type": "string", "format": "binary"}},
                "text/plain": {"schema": {"type": "string", "format": "binary"}},
                "application/octet-stream": {"schema": {"type": "string", "format": "binary"}},
            },
            "description": "成功；同源响应仅经鉴权 API 读取",
        }
    },
)
async def get_artifact(
    artifact_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> Response:
    content = await service.get_artifact_content(artifact_id, principal)
    return Response(
        content=content.body,
        media_type=content.media_type,
        headers={
            "Cache-Control": "private, no-store",
            "Pragma": "no-cache",
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": f'inline; filename="{content.filename}"',
        },
    )
