from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status

from test_lens.api.common import ERROR_RESPONSE, StrictAPIRoute
from test_lens.config import settings
from test_lens.identity import auth, service
from test_lens.identity.principal import ISOLATED_USER_ID, Principal
from test_lens.identity.schemas import (
    BrowserTargetList,
    LoginRequest,
    Session,
    SessionUser,
)
from test_lens.shared.clock import now_ms

router = APIRouter(route_class=StrictAPIRoute, responses=ERROR_RESPONSE)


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
    return service.browser_targets_for()
