import asyncio
import json
from collections.abc import AsyncGenerator, AsyncIterator
from pathlib import Path
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from asgi_lifespan import LifespanManager
from httpx import ASGITransport, AsyncClient
from redis.asyncio import Redis
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from test_lens.config import settings

BACKEND_DIR = Path(__file__).resolve().parent.parent
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"

# 测试使用独立的数据库和 Redis DB，避免影响开发数据、也避免被开发 worker 消费
_base_url = make_url(settings.database_url)
TEST_DB_NAME = f"{_base_url.database}_test"
settings.database_url = _base_url.set(database=TEST_DB_NAME).render_as_string(hide_password=False)
_redis_prefix, _, _ = settings.redis_url.rpartition("/")
settings.redis_url = f"{_redis_prefix}/15"

from test_lens.db import engine  # noqa: E402
from test_lens.main import app  # noqa: E402
from test_lens.worker import HEARTBEAT_KEY, now_ms  # noqa: E402


def fixture(name: str) -> Any:
    return json.loads((FIXTURES_DIR / f"{name}.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="session", autouse=True)
async def _prepare_database() -> AsyncGenerator[None]:
    admin = create_async_engine(_base_url.set(database="postgres"), isolation_level="AUTOCOMMIT")
    async with admin.connect() as conn:
        exists = await conn.scalar(
            text("SELECT 1 FROM pg_database WHERE datname = :name"), {"name": TEST_DB_NAME}
        )
        if not exists:
            await conn.execute(text(f'CREATE DATABASE "{TEST_DB_NAME}"'))
    await admin.dispose()

    alembic_cfg = Config(str(BACKEND_DIR / "alembic.ini"))
    alembic_cfg.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    await asyncio.to_thread(command.upgrade, alembic_cfg, "head")
    yield
    await engine.dispose()


@pytest.fixture(autouse=True)
async def _clean_state() -> AsyncIterator[None]:
    async with engine.begin() as conn:
        await conn.execute(
            text(
                "TRUNCATE TABLE reports, artifacts, attempts, trials, runs, targets, suites "
                "RESTART IDENTITY CASCADE"
            )
        )
    redis = Redis.from_url(settings.redis_url)
    await redis.flushdb()
    await redis.set(HEARTBEAT_KEY, str(now_ms()), ex=120)
    await redis.aclose()
    yield


@pytest.fixture
async def client() -> AsyncIterator[AsyncClient]:
    async with LifespanManager(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="http://test") as http:
            yield http


async def post_json(
    client: AsyncClient,
    path: str,
    body: Any,
    *,
    headers: dict[str, str] | None = None,
) -> Any:
    return await client.post(path, json=body, headers=headers or {})


async def save_fixture(client: AsyncClient, name: str, *, path: str = "/api/v1") -> dict[str, Any]:
    payload = fixture(name)
    target = "targets" if name.endswith("target-v1") or "target" in name else "suites"
    response = await client.post(f"{path}/{target}", json=payload)
    assert response.status_code == 201, response.text
    return response.json()
