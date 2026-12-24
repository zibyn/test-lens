"""HTTP authentication, session cookie handling, origin checks and CSRF validation."""

from __future__ import annotations

import hmac
from typing import Annotated, NoReturn
from urllib.parse import urlsplit

from fastapi import Depends, Request, WebSocket

from test_lens.config import settings
from test_lens.identity import service
from test_lens.identity.principal import ISOLATED_USER_ID, Principal
from test_lens.shared.errors import ApiError

SAFE_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})
CSRF_HEADER = "X-CSRF-Token"


def _normalized_origin(value: str) -> str | None:
    try:
        parts = urlsplit(value.strip())
    except ValueError:
        return None
    if parts.scheme.lower() not in ("http", "https") or not parts.netloc:
        return None
    if parts.username is not None or parts.password is not None:
        return None
    if parts.path not in ("", "/") or parts.query or parts.fragment:
        return None
    return f"{parts.scheme.lower()}://{parts.netloc.lower()}"


def _allowed_origins(request: Request | WebSocket) -> set[str]:
    origins: set[str] = set()
    for candidate in settings.cors_origin_list:
        normalized = _normalized_origin(candidate)
        if normalized is not None:
            origins.add(normalized)
    host = request.headers.get("host") or request.url.netloc
    if host:
        scheme = request.url.scheme.lower()
        if scheme == "ws":
            scheme = "http"
        elif scheme == "wss":
            scheme = "https"
        origins.add(f"{scheme}://{host.lower()}")
        forwarded = request.headers.get("x-forwarded-proto")
        if forwarded:
            origins.add(f"{forwarded.split(',')[0].strip().lower()}://{host.lower()}")
    return origins


def _request_origin(request: Request) -> str | None:
    origin = request.headers.get("origin")
    if origin:
        return _normalized_origin(origin)
    referer = request.headers.get("referer")
    if referer:
        normalized = _normalized_origin(referer)
        return normalized
    return None


def origin_allowed(request: Request) -> bool:
    origin = _request_origin(request)
    if origin is None:
        return False
    return origin in _allowed_origins(request)


def websocket_origin_allowed(request: Request | WebSocket) -> bool:
    """Same-origin check for WebSocket upgrades; Origin header is mandatory."""
    origin = request.headers.get("origin")
    if not origin:
        return False
    normalized = _normalized_origin(origin)
    if normalized is None:
        return False
    return normalized in _allowed_origins(request)


def validate_login_origin(request: Request) -> None:
    if settings.test_lens_isolated_test_mode:
        return
    if request.headers.get("origin") is None and request.headers.get("referer") is None:
        return
    if not origin_allowed(request):
        raise ApiError(403, "CSRF_FAILED", "请求来源校验失败")


def _raise_unauthenticated() -> NoReturn:
    raise ApiError(401, "UNAUTHENTICATED", "请先登录")


async def resolve_principal(request: Request) -> Principal:
    if settings.test_lens_isolated_test_mode:
        return Principal(
            user_id=ISOLATED_USER_ID, username="isolated", kind="isolated", is_admin=True
        )

    authorization = request.headers.get("authorization", "")
    if authorization.lower().startswith("bearer "):
        raw = authorization[7:].strip()
        if not raw:
            _raise_unauthenticated()
        principal = await service.authenticate_token(raw, kind="cli")
        if principal is None:
            _raise_unauthenticated()
        return principal

    raw_cookie = request.cookies.get(settings.session_cookie_name)
    if not raw_cookie:
        _raise_unauthenticated()
    principal = await service.authenticate_token(raw_cookie, kind="web")
    if principal is None:
        _raise_unauthenticated()

    if request.method.upper() not in SAFE_METHODS:
        if not origin_allowed(request):
            raise ApiError(403, "CSRF_FAILED", "请求来源校验失败")
        supplied = request.headers.get(CSRF_HEADER, "")
        expected = principal.csrf_token or ""
        if not supplied or not expected or not hmac.compare_digest(supplied, expected):
            raise ApiError(403, "CSRF_FAILED", "请求来源或防伪校验失败")
    return principal


async def require_principal(request: Request) -> Principal:
    return await resolve_principal(request)


async def require_admin(
    principal: Annotated[Principal, Depends(require_principal)],
) -> Principal:
    if not principal.is_admin:
        raise ApiError(403, "FORBIDDEN", "需要管理员权限")
    return principal


def raw_cookie_token(request: Request) -> str | None:
    return request.cookies.get(settings.session_cookie_name)


def raw_bearer_token(request: Request) -> str | None:
    authorization = request.headers.get("authorization", "")
    if authorization.lower().startswith("bearer "):
        value = authorization[7:].strip()
        return value or None
    return None
