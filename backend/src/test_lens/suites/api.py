from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Header, Path, Query, Response, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.identity.auth import require_principal
from test_lens.identity.principal import Principal
from test_lens.shared.schemas import ID_PATTERN
from test_lens.suites import service, suggestion_service
from test_lens.suites.schemas import (
    CreateSuiteDraft,
    DraftKind,
    PreviewSuiteDraft,
    PublishSuiteDraft,
    SaveSuiteVersion,
    SuiteDetail,
    SuiteDraft,
    SuiteDraftList,
    SuiteDraftPreview,
    SuiteList,
    SuiteVersion,
    SuiteVersionRef,
    UpdateSuiteDraft,
)
from test_lens.suites.suggestion_schemas import (
    CreateSuiteSuggestion,
    SuiteSuggestionRequest,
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
    principal: Annotated[Principal, Depends(require_principal)],
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> SuiteVersionRef:
    return await service.save_suite_version(suite_id, payload, idempotency_key, principal)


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
async def create_suite_draft(
    payload: CreateSuiteDraft,
    principal: Annotated[Principal, Depends(require_principal)],
) -> SuiteDraft:
    return await service.create_draft(payload, principal)


@router.get("/suite-drafts", response_model=SuiteDraftList)
async def list_suite_drafts(
    principal: Annotated[Principal, Depends(require_principal)],
    offset: Annotated[int, Query(ge=0)] = 0,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    kind: DraftKind | None = None,
    source_exploration_id: Annotated[str | None, Query(pattern=ID_PATTERN)] = None,
    target_suite_id: Annotated[str | None, Query(max_length=64)] = None,
) -> SuiteDraftList:
    return await service.list_drafts(
        offset,
        limit,
        principal,
        kind=kind,
        source_exploration_id=source_exploration_id,
        target_suite_id=target_suite_id,
    )


@router.get("/suite-drafts/{draft_id}", response_model=SuiteDraft)
async def get_suite_draft(
    draft_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> SuiteDraft:
    return await service.get_draft(draft_id, principal)


@router.put("/suite-drafts/{draft_id}", response_model=SuiteDraft)
async def update_suite_draft(
    draft_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: UpdateSuiteDraft,
    principal: Annotated[Principal, Depends(require_principal)],
) -> SuiteDraft:
    return await service.update_draft(draft_id, payload, principal)


@router.delete("/suite-drafts/{draft_id}", status_code=status.HTTP_204_NO_CONTENT)
async def abandon_suite_draft(
    draft_id: Annotated[str, Path(pattern=ID_PATTERN)],
    principal: Annotated[Principal, Depends(require_principal)],
) -> Response:
    await service.abandon_draft(draft_id, principal)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/suite-drafts/{draft_id}/preview", response_model=SuiteDraftPreview)
async def preview_suite_draft(
    draft_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: PreviewSuiteDraft,
    principal: Annotated[Principal, Depends(require_principal)],
) -> SuiteDraftPreview:
    """按草稿编号、预期修订与选中样例试判单份已有观测。

    只读复用发布时的编译、来源与引用校验以及已有事实规范化与判定函数；
    不访问或请求被测系统，不创建正式版本、运行、问题、报告、发布检查或
    Worker 调度，也不接受客户端直接指定的判定结论；选中样例的重复序号固定为 1。
    """
    return await service.preview_draft(draft_id, payload, principal)


@router.post(
    "/suite-drafts/{draft_id}/publish",
    response_model=SuiteVersionRef,
    status_code=status.HTTP_201_CREATED,
)
async def publish_suite_draft(
    draft_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: PublishSuiteDraft,
    principal: Annotated[Principal, Depends(require_principal)],
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> SuiteVersionRef:
    return await service.publish_draft(draft_id, payload, idempotency_key, principal)


@router.post(
    "/suite-suggestions",
    response_model=SuiteSuggestionRequest,
    status_code=status.HTTP_201_CREATED,
)
async def create_suite_suggestion(
    payload: CreateSuiteSuggestion,
    principal: Annotated[Principal, Depends(require_principal)],
    idempotency_key: Annotated[
        str | None,
        Header(alias="Idempotency-Key", min_length=8, max_length=128),
    ] = None,
) -> SuiteSuggestionRequest:
    """按用户显式请求排队生成候选用例；模型只在受信任 Worker 中调用。"""
    return await suggestion_service.create_suggestion(payload, idempotency_key, principal)


@router.get("/suite-suggestions/{suggestion_id}", response_model=SuiteSuggestionRequest)
async def get_suite_suggestion(
    suggestion_id: Annotated[str, Path(pattern=ID_PATTERN)],
) -> SuiteSuggestionRequest:
    return await suggestion_service.get_suggestion(suggestion_id)
