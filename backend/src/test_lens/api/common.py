"""Shared HTTP boundary helpers: strict body parsing and error mapping."""

from __future__ import annotations

import json
import logging
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from starlette.exceptions import HTTPException as StarletteHTTPException

from test_lens.config import settings
from test_lens.shared.errors import ApiError
from test_lens.shared.schemas import Error

logger = logging.getLogger(__name__)

ERROR_RESPONSE: dict[int | str, dict[str, Any]] = {
    "default": {"model": Error, "description": "请求失败，按 code 处理"}
}


class _DuplicateKeyError(ValueError):
    def __init__(self, key: str) -> None:
        super().__init__(key)
        self.key = key


def _reject_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise _DuplicateKeyError(key)
        result[key] = value
    return result


def _reject_constant(token: str) -> Any:
    raise ValueError(f"invalid JSON constant: {token}")


def strict_json_loads(raw: bytes) -> Any:
    return json.loads(
        raw.decode("utf-8"),
        object_pairs_hook=_reject_duplicates,
        parse_constant=_reject_constant,
    )


class StrictAPIRoute(APIRoute):
    """Enforce body size and duplicate-key rejection at the HTTP boundary."""

    def get_route_handler(self):
        original = super().get_route_handler()

        async def handler(request: Request):
            if request.method in ("POST", "PUT", "PATCH"):
                body = await request.body()
                if len(body) > settings.max_body_bytes:
                    raise ApiError(
                        413,
                        "PAYLOAD_TOO_LARGE",
                        "请求体超过大小上限",
                        retryable=False,
                    )
                if body:
                    try:
                        strict_json_loads(body)
                    except _DuplicateKeyError as exc:
                        raise ApiError(
                            422,
                            "VALIDATION_ERROR",
                            f"JSON 包含重复键: {exc.key}",
                            field=exc.key,
                        ) from exc
                    except (UnicodeDecodeError, ValueError) as exc:
                        raise ApiError(422, "VALIDATION_ERROR", "请求体不是合法 JSON") from exc
            return await original(request)

        return handler


def _error_response(
    status_code: int, error: Error, headers: dict[str, str] | None = None
) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content=error.model_dump(),
        headers=headers,
    )


async def api_error_handler(request: Request, exc: Exception) -> JSONResponse:
    if not isinstance(exc, ApiError):
        raise exc
    return _error_response(
        exc.status_code,
        Error(
            code=exc.code,
            message=exc.message,
            field=exc.field,
            retryable=exc.retryable,
        ),
        exc.headers,
    )


async def validation_error_handler(request: Request, exc: Exception) -> JSONResponse:
    if not isinstance(exc, RequestValidationError):
        raise exc
    errors = exc.errors()
    first = errors[0] if errors else {"loc": (), "msg": "请求参数无效", "type": ""}
    loc = list(first.get("loc", ()))
    if loc and loc[0] in ("body", "query", "path", "header", "cookie"):
        loc = loc[1:]
    field = ".".join(str(part) for part in loc) if loc else None
    err_type = str(first.get("type", ""))
    code = "VALIDATION_ERROR"
    if field == "limit" and err_type in ("less_than_equal", "greater_than_equal"):
        code = "LIMIT_EXCEEDED"
    elif field in ("selection", "selection.pairs") and err_type == "too_short":
        code = "EMPTY_SCOPE"
    message = str(first.get("msg") or "请求参数无效")
    return _error_response(
        422,
        Error(
            code=code,
            message=message,
            field=field,
            retryable=False,
        ),
    )


async def http_exception_handler(request: Request, exc: Exception) -> JSONResponse:
    if not isinstance(exc, StarletteHTTPException):
        raise exc
    code = {
        404: "NOT_FOUND",
        405: "METHOD_NOT_ALLOWED",
        413: "PAYLOAD_TOO_LARGE",
    }.get(exc.status_code, "HTTP_ERROR")
    message = exc.detail if isinstance(exc.detail, str) and exc.detail else "请求失败"
    return _error_response(
        exc.status_code,
        Error(code=code, message=message, field=None, retryable=False),
        getattr(exc, "headers", None),
    )


async def unhandled_error_handler(request: Request, exc: Exception) -> JSONResponse:
    logger.exception("unhandled error on %s %s", request.method, request.url.path)
    return _error_response(
        500,
        Error(
            code="INTERNAL_ERROR",
            message="服务内部错误",
            field=None,
            retryable=False,
        ),
    )


def register_exception_handlers(app: FastAPI) -> None:
    app.add_exception_handler(ApiError, api_error_handler)
    app.add_exception_handler(RequestValidationError, validation_error_handler)
    app.add_exception_handler(StarletteHTTPException, http_exception_handler)
    app.add_exception_handler(Exception, unhandled_error_handler)
