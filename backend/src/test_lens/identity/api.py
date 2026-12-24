from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, Body, Depends, Path, Request, Response, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.config import settings
from test_lens.identity import auth, service, target_service
from test_lens.identity.principal import ISOLATED_USER_ID, Principal
from test_lens.identity.schemas import (
    BrowserLoginCredential,
    BrowserLoginCredentialCreate,
    BrowserLoginCredentialList,
    BrowserLoginCredentialUpdate,
    BrowserTargetList,
    LoginRequest,
    Session,
    SessionUser,
)
from test_lens.identity.targets import TargetConfig
from test_lens.shared.clock import now_ms
from test_lens.shared.errors import ApiError
from test_lens.shared.schemas import ID_PATTERN

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)

_TARGET_CONFIG_REQUEST_BODY: dict[str, Any] = {
    "requestBody": {
        "required": True,
        "content": {
            "application/json": {
                "schema": {
                    "$ref": "#/components/schemas/TargetConfig",
                    "title": "TargetConfig",
                }
            }
        },
    }
}


def _parse_target_config(payload: Any) -> TargetConfig:
    if not isinstance(payload, dict):
        raise ApiError(422, "VALIDATION_ERROR", "站点配置必须是 JSON 对象")
    return target_service.validate_target_payload(payload)


def _cookie_attributes() -> dict:
    return {
        "path": "/",
        "httponly": True,
        "secure": settings.session_cookie_secure,
        "samesite": "lax",
    }


@router.post("/session", response_model=Session)
async def create_session(payload: LoginRequest, request: Request, response: Response) -> Session:
    auth.validate_login_origin(request)
    user = await service.authenticate_credentials(payload.username, payload.password)
    raw, csrf, expires_ms = await service.create_session(user.id, payload.client)
    session_user = SessionUser(id=user.id, username=user.username, is_admin=user.is_admin)
    if payload.client == "web":
        response.set_cookie(
            key=settings.session_cookie_name,
            value=raw,
            max_age=max(1, settings.session_ttl_ms // 1000),
            **_cookie_attributes(),
        )
        return Session(user=session_user, expires_ms=expires_ms, csrf_token=csrf)
    return Session(user=session_user, expires_ms=expires_ms, token=raw)


@router.get("/session", response_model=Session)
async def get_session(
    principal: Annotated[Principal, Depends(auth.require_principal)],
) -> Session:
    if principal.kind == "isolated":
        return Session(
            user=SessionUser(id=ISOLATED_USER_ID, username="isolated", is_admin=True),
            expires_ms=now_ms() + settings.session_ttl_ms,
        )
    return Session(
        user=SessionUser(
            id=principal.user_id, username=principal.username, is_admin=principal.is_admin
        ),
        expires_ms=principal.expires_ms or now_ms(),
        csrf_token=principal.csrf_token,
    )


@router.delete("/session", status_code=status.HTTP_204_NO_CONTENT)
async def delete_session(request: Request) -> Response:
    raw = auth.raw_cookie_token(request) or auth.raw_bearer_token(request)
    if raw:
        await service.revoke_session(raw)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    response.delete_cookie(
        key=settings.session_cookie_name,
        **_cookie_attributes(),
    )
    return response


@router.get("/browser-targets", response_model=BrowserTargetList)
async def list_browser_targets(
    _principal: Annotated[Principal, Depends(auth.require_principal)],
) -> BrowserTargetList:
    return await service.browser_targets_for()


@router.post(
    "/browser-targets",
    response_model=TargetConfig,
    status_code=status.HTTP_201_CREATED,
    openapi_extra=_TARGET_CONFIG_REQUEST_BODY,
)
async def create_browser_target(
    payload: Annotated[Any, Body()],
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> TargetConfig:
    config = _parse_target_config(payload)
    return await target_service.create_target_config(config)


@router.get("/browser-targets/{target_id}", response_model=TargetConfig)
async def get_browser_target(
    target_id: Annotated[str, Path(pattern=ID_PATTERN)],
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> TargetConfig:
    config = await target_service.get_target_config(target_id)
    if config is None:
        raise ApiError(404, "NOT_FOUND", "站点不存在")
    return config


@router.put(
    "/browser-targets/{target_id}",
    response_model=TargetConfig,
    openapi_extra=_TARGET_CONFIG_REQUEST_BODY,
)
async def update_browser_target(
    target_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: Annotated[Any, Body()],
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> TargetConfig:
    config = _parse_target_config(payload)
    return await target_service.update_target_config(target_id, config)


@router.delete("/browser-targets/{target_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_browser_target(
    target_id: Annotated[str, Path(pattern=ID_PATTERN)],
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> Response:
    await target_service.delete_target_config(target_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _credential_summary(summary: target_service.CredentialSummary) -> BrowserLoginCredential:
    return BrowserLoginCredential(
        id=summary.id,
        username=summary.username,
        created_ms=summary.created_ms,
        updated_ms=summary.updated_ms,
    )


@router.get("/browser-login-credentials", response_model=BrowserLoginCredentialList)
async def list_browser_login_credentials(
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> BrowserLoginCredentialList:
    summaries = await target_service.list_credential_summaries()
    items = [_credential_summary(summary) for summary in summaries]
    return BrowserLoginCredentialList(items=items, total=len(items))


@router.post(
    "/browser-login-credentials",
    response_model=BrowserLoginCredential,
    status_code=status.HTTP_201_CREATED,
)
async def create_browser_login_credential(
    payload: BrowserLoginCredentialCreate,
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> BrowserLoginCredential:
    summary = await target_service.create_credential(payload.id, payload.username, payload.password)
    return _credential_summary(summary)


@router.put(
    "/browser-login-credentials/{credential_id}",
    response_model=BrowserLoginCredential,
)
async def update_browser_login_credential(
    credential_id: Annotated[str, Path(pattern=ID_PATTERN)],
    payload: BrowserLoginCredentialUpdate,
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> BrowserLoginCredential:
    summary = await target_service.update_credential(
        credential_id, payload.username, payload.password
    )
    return _credential_summary(summary)


@router.delete(
    "/browser-login-credentials/{credential_id}",
    status_code=status.HTTP_204_NO_CONTENT,
)
async def delete_browser_login_credential(
    credential_id: Annotated[str, Path(pattern=ID_PATTERN)],
    _principal: Annotated[Principal, Depends(auth.require_admin)],
) -> Response:
    await target_service.delete_credential(credential_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
