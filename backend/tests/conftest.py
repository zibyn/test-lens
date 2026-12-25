import asyncio
import base64
import json
import os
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

# 显式隔离部署配置，避免本机 .env 中的真实站点/模型配置让测试站点请求返回 422 或访问外部服务。
# 生产站点校验本身保持不变，需要站点的测试仍通过 monkeypatch 配置自己的目标。
os.environ["BROWSER_TARGETS"] = "[]"
os.environ["BROWSER_LOGIN_CREDENTIALS"] = ""
os.environ["HOSTED_BROWSER_ENABLED"] = "false"
os.environ["EXPLORATION_MODEL_BASE_URL"] = ""
os.environ["EXPLORATION_MODEL_NAME"] = ""
os.environ["EXPLORATION_MODEL_API_KEY"] = ""
os.environ["CATALOG_TARGETS"] = ""
TEST_APP_ENCRYPTION_KEY = base64.urlsafe_b64encode(b"0123456789abcdef0123456789abcdef").decode()
os.environ["APP_ENCRYPTION_KEY"] = TEST_APP_ENCRYPTION_KEY

from test_lens.config import settings  # noqa: E402

BACKEND_DIR = Path(__file__).resolve().parent.parent
FIXTURES_DIR = Path(__file__).resolve().parent / "fixtures"

# 测试使用独立的数据库和 Redis DB，避免影响开发数据、也避免被开发 worker 消费。
# 并行执行（pytest-xdist）时每个 worker 使用自己的测试库与 Redis DB；串行时保持原有命名。
_base_url = make_url(settings.database_url)
_worker_name = os.environ.get("PYTEST_XDIST_WORKER", "")
_worker_index = (
    int(_worker_name[2:]) if _worker_name.startswith("gw") and _worker_name[2:].isdigit() else None
)
TEST_DB_NAME = (
    f"{_base_url.database}_test"
    if _worker_index is None
    else f"{_base_url.database}_gw{_worker_index}_test"
)
settings.database_url = _base_url.set(database=TEST_DB_NAME).render_as_string(hide_password=False)
_redis_prefix, _, _ = settings.redis_url.rpartition("/")
_redis_db = 15 if _worker_index is None else 4 + _worker_index
if _redis_db > 7 and _worker_index is not None:
    raise RuntimeError("pytest-xdist 最多支持 4 个 worker，请使用 -n <= 4")
settings.redis_url = f"{_redis_prefix}/{_redis_db}"

from pwdlib import PasswordHash  # noqa: E402
from pwdlib.hashers.argon2 import Argon2Hasher  # noqa: E402

from test_lens.execution.heartbeat import HEARTBEAT_KEY  # noqa: E402
from test_lens.identity import service as identity_service  # noqa: E402

# 测试只验证认证流程本身，不验证 Argon2 的耗时参数；降低成组哈希成本可显著缩短测试时间。
identity_service.HASHER = PasswordHash(
    (Argon2Hasher(time_cost=1, memory_cost=1024, parallelism=1),)
)
from test_lens.main import app  # noqa: E402
from test_lens.shared.clock import now_ms  # noqa: E402
from test_lens.shared.db import engine  # noqa: E402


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
                "TRUNCATE TABLE sessions, users, browser_targets, browser_login_credentials, "
                "catalog_targets, finding_retests, findings, reports, "
                "comparisons, summaries, trial_results, observations, artifacts, "
                "browser_login_sessions, browser_sessions, attempts, trials, runs, "
                "suite_drafts, suite_versions, suites, builds, systems, "
                "exploration_browser_sessions, "
                "exploration_artifacts, exploration_executions, exploration_requests, "
                "explorations RESTART IDENTITY CASCADE"
            )
        )
    redis = Redis.from_url(settings.redis_url)
    await redis.flushdb()
    await redis.set(HEARTBEAT_KEY, str(now_ms()), ex=120)
    await redis.aclose()
    yield


@pytest.fixture
async def anonymous_client() -> AsyncIterator[AsyncClient]:
    async with LifespanManager(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="https://test") as http:
            http.headers["Origin"] = "https://test"
            yield http


@pytest.fixture
async def client_factory(anonymous_client: AsyncClient):
    clients: list[AsyncClient] = []

    def make() -> AsyncClient:
        http = AsyncClient(transport=ASGITransport(app=app), base_url="https://test")
        http.headers["Origin"] = "https://test"
        clients.append(http)
        return http

    yield make
    for http in clients:
        await http.aclose()


@pytest.fixture
async def client(_clean_state) -> AsyncIterator[AsyncClient]:
    async with LifespanManager(app):
        transport = ASGITransport(app=app)
        async with AsyncClient(transport=transport, base_url="https://test") as http:
            http.headers["Origin"] = "https://test"
            await identity_service.create_user("tester", "tester-password-1", "usr_tester")
            login = await http.post(
                "/api/v1/session",
                json={"username": "tester", "password": "tester-password-1"},
            )
            assert login.status_code == 200, login.text
            http.headers["X-CSRF-Token"] = login.json()["csrf_token"]
            yield http


async def create_system(
    client: AsyncClient,
    system_id: str,
    name: str | None = None,
    description: str = "",
) -> dict[str, Any]:
    res = await client.post(
        "/api/v1/systems",
        json={"id": system_id, "name": name or system_id, "description": description},
    )
    assert res.status_code == 201, res.text
    return res.json()


async def create_build(
    client: AsyncClient,
    system_id: str,
    build: str,
    commit: str | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {"build": build}
    if commit is not None:
        body["commit"] = commit
    res = await client.post(f"/api/v1/systems/{system_id}/builds", json=body)
    assert res.status_code == 201, res.text
    return res.json()


async def save_suite(
    client: AsyncClient,
    suite_id: str,
    spec: dict[str, Any],
    expected_version: int = 0,
) -> dict[str, Any]:
    res = await client.post(
        f"/api/v1/suites/{suite_id}/versions",
        json={"expected_version": expected_version, "spec": spec},
    )
    assert res.status_code == 201, res.text
    return res.json()


async def seed_browser_targets(
    targets: list[dict[str, Any]],
) -> list[Any]:
    """写入访问入口种子：targets 为入口字典列表，已存在同 ID 时整份替换。"""
    from test_lens.catalog.models import SystemModel
    from test_lens.identity import target_service
    from test_lens.shared.db import async_session_factory

    seeded = []
    for target in targets:
        payload = dict(target)
        system_id = payload.setdefault("system_id", "test-lens")
        async with async_session_factory() as session:
            async with session.begin():
                if await session.get(SystemModel, system_id) is None:
                    session.add(
                        SystemModel(
                            id=system_id,
                            name=system_id,
                            description="",
                            created_ms=now_ms(),
                        )
                    )
        config = target_service.validate_target_payload(payload)
        existing = await target_service.get_target_config(config.id)
        if existing is None:
            seeded.append(await target_service.create_target_config(config))
        else:
            seeded.append(await target_service.update_target_config(config.id, config))
    return seeded


async def seed_login_credentials(
    credentials: dict[str, dict[str, str]],
) -> list[Any]:
    """写入自动登录凭据种子：credentials 形如 {"alice": {"username": "...", "password": "..."}}。"""
    from test_lens.identity import target_service
    from test_lens.identity.credentials import parse_login_credentials

    parsed = parse_login_credentials(json.dumps(credentials))
    return [
        await target_service.create_credential(ref, item.username, item.password)
        for ref, item in parsed.items()
    ]


async def seed_catalog_targets(
    targets: dict[str, dict[str, Any]],
) -> list[Any]:
    """写入构建历史核验目标种子：targets 形如
    {"bld_xxx": {"base_url": "...", "systems": [...]}}。
    """
    from test_lens.catalog import target_service as catalog_target_service
    from test_lens.catalog.targets import parse_catalog_targets

    parsed = parse_catalog_targets(json.dumps(targets))
    return [
        await catalog_target_service.create_catalog_target(build_id, config)
        for build_id, config in parsed.items()
    ]
