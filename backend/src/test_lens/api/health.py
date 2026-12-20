from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
from typing import Literal

from fastapi import APIRouter, Response
from pydantic import BaseModel
from redis.asyncio import Redis
from sqlalchemy import text

from test_lens.config import settings
from test_lens.shared import storage
from test_lens.shared.db import engine

router = APIRouter()


class HealthCheck(BaseModel):
    ok: bool
    detail: str | None = None


class HealthResponse(BaseModel):
    status: Literal["ok", "degraded"]
    checks: dict[str, HealthCheck]


async def _check_database() -> None:
    async with engine.connect() as conn:
        await conn.execute(text("SELECT 1"))


async def _check_redis() -> None:
    client = Redis.from_url(settings.redis_url)
    try:
        await client.ping()
    finally:
        await client.aclose()


async def _run_check(name: str, fn: Callable[[], Awaitable[None]]) -> tuple[str, HealthCheck]:
    try:
        await asyncio.wait_for(fn(), timeout=3)
    except Exception as exc:
        return name, HealthCheck(ok=False, detail=str(exc) or exc.__class__.__name__)
    return name, HealthCheck(ok=True)


@router.get(
    "/health",
    response_model=HealthResponse,
    responses={503: {"model": HealthResponse, "description": "依赖不可用"}},
)
async def health(response: Response) -> HealthResponse:
    checks = dict(
        await asyncio.gather(
            _run_check("database", _check_database),
            _run_check("redis", _check_redis),
            _run_check("storage", storage.check),
        )
    )
    ok = all(check.ok for check in checks.values())
    response.status_code = 200 if ok else 503
    return HealthResponse(status="ok" if ok else "degraded", checks=checks)
