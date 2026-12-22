from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Header, Path, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.evaluation import service
from test_lens.evaluation.schemas import ImportRunRequest, Summary
from test_lens.execution import service as execution_service
from test_lens.execution.schemas import Run
from test_lens.identity.auth import require_principal
from test_lens.identity.principal import Principal
from test_lens.shared.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


@router.post(
    "/runs/import",
    response_model=Run,
    status_code=status.HTTP_202_ACCEPTED,
)
async def import_run(
    payload: ImportRunRequest,
    idempotency_key: Annotated[str, Header(alias="Idempotency-Key", min_length=8, max_length=128)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> Run:
    return await execution_service.create_import_run(payload, idempotency_key, principal)


@router.get("/runs/{run_id}/summary", response_model=Summary)
async def get_summary(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> Summary:
    return await service.get_summary(run_id, principal)
