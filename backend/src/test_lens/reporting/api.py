from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Path, Response

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.reporting import service
from test_lens.reporting.schemas import CompareRequest, CompareResult, GateDecision
from test_lens.shared.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


class MarkdownResponse(Response):
    media_type = "text/markdown"


@router.post("/runs/{run_id}/comparisons", response_model=CompareResult)
async def create_comparison(
    run_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: CompareRequest,
) -> CompareResult:
    return await service.create_comparison(run_id, payload)


@router.get("/runs/{run_id}/gate-decision", response_model=GateDecision)
async def get_gate_decision(run_id: Annotated[str, Path(pattern=ID_PATTERN)]) -> GateDecision:
    return await service.get_gate_decision(run_id)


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
    markdown = await service.get_report(run_id, kind)
    return MarkdownResponse(content=markdown)
