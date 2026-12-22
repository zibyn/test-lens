from __future__ import annotations

from typing import Annotated, Literal

from fastapi import APIRouter, Header, Path, Query, Response, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.reporting import findings, service
from test_lens.reporting.schemas import (
    CompareRequest,
    CompareResult,
    Finding,
    FindingCreate,
    FindingList,
    FindingRetest,
    FindingRetestCreate,
    GateDecision,
)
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


@router.post("/findings", response_model=Finding, status_code=status.HTTP_201_CREATED)
async def create_finding(
    payload: FindingCreate,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> Finding:
    return await findings.create_finding(payload, idempotency_key)


@router.get("/findings", response_model=FindingList)
async def list_findings(
    run_id: Annotated[str | None, Query(pattern=ID_PATTERN)] = None,
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
) -> FindingList:
    return await findings.list_findings(run_id, offset, limit)


@router.get("/findings/{finding_id}", response_model=Finding)
async def get_finding(
    finding_id: Annotated[str, Path(pattern=ID_PATTERN)],
) -> Finding:
    return await findings.get_finding(finding_id)


@router.post(
    "/findings/{finding_id}/retests",
    response_model=FindingRetest,
    status_code=status.HTTP_201_CREATED,
)
async def associate_retest(
    finding_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: FindingRetestCreate,
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> FindingRetest:
    return await findings.associate_retest(finding_id, payload, idempotency_key)
