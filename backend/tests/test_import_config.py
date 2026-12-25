import json
import os
import subprocess
import sys
from pathlib import Path

import pytest
from sqlalchemy import text

from test_lens.catalog import service as catalog_service
from test_lens.catalog import target_service as catalog_target_service
from test_lens.catalog.schemas import SystemCreate
from test_lens.config import settings
from test_lens.identity import target_service
from test_lens.identity.credentials import LoginCredential
from test_lens.identity.models import BrowserLoginCredentialModel
from test_lens.shared.db import async_session_factory, engine

BACKEND_DIR = Path(__file__).resolve().parent.parent
TEST_ENCRYPTION_KEY = "MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY="

TARGET = {
    "id": "site",
    "name": "测试站点",
    "entry_url": "https://site.example/app/",
    "allowed_origins": ["https://site.example"],
    "login_mode": "none",
    "system_id": "sample-system",
}
CREDENTIALS = {"alice": {"username": "alice@example.com", "password": "alice-password-secret"}}
CATALOG_TARGETS = {
    "bld_001": {
        "base_url": "https://catalog.example.org/",
        "systems": ["sample-system", "deploy-system"],
    }
}
AUTO_TARGET = {
    "id": "site-auto",
    "name": "自动登录站点",
    "entry_url": "https://example.org/app",
    "allowed_origins": ["https://example.org"],
    "dependency_origins": ["https://static.example.org"],
    "login_mode": "auto",
    "login": {
        "page_paths": ["/login"],
        "page_selectors": ["form:has(input[type=password])"],
        "allowed_origins": ["https://example.org"],
        "allowed_requests": [{"method": "POST", "path": "/login"}],
        "identity": {
            "account_selector": "#account",
            "account": "alice",
            "workspace_selector": "#workspace",
            "workspace": "默认空间",
        },
        "auto": {
            "credential_ref": "alice",
            "username_selector": "#username",
            "password_selector": "#password",
            "submit_selector": "#submit",
            "success_path": "/app",
            "timeout_ms": 5000,
        },
    },
    "system_id": "sample-system",
    "capture": {
        "region": "main",
        "mask_selectors": ["[data-mask]"],
        "sensitive_page_selectors": ["[data-secret]"],
    },
    "reset_url": "https://example.org/reset",
    "cleanup_url": "https://example.org/cleanup",
}


@pytest.fixture(autouse=True)
async def _import_systems(_clean_state) -> None:
    await catalog_service.create_system(SystemCreate(id="sample-system", name="示例系统"))


def _cli_env(overrides: dict[str, str] | None = None) -> dict[str, str]:
    env = {
        **os.environ,
        "DATABASE_URL": settings.database_url,
        "REDIS_URL": settings.redis_url,
        "BROWSER_TARGETS": "",
        "BROWSER_LOGIN_CREDENTIALS": "",
        "CATALOG_TARGETS": "",
        "APP_ENCRYPTION_KEY": TEST_ENCRYPTION_KEY,
    }
    if overrides:
        env.update(overrides)
    return env


def run_import(overrides: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, "-m", "test_lens.import_config"],
        cwd=BACKEND_DIR,
        env=_cli_env(overrides),
        capture_output=True,
        text=True,
        timeout=30,
    )


async def test_import_all_legacy_configs() -> None:
    result = run_import(
        {
            "BROWSER_TARGETS": json.dumps([TARGET]),
            "BROWSER_LOGIN_CREDENTIALS": json.dumps(CREDENTIALS),
            "CATALOG_TARGETS": json.dumps(CATALOG_TARGETS),
        }
    )
    assert result.returncode == 0, result.stderr or result.stdout
    assert (
        result.stdout.strip() == "browser_targets=1 browser_login_credentials=1 catalog_targets=1"
    )

    target = await target_service.get_target_config("site")
    assert target is not None
    assert target.name == "测试站点"
    assert target.entry_url == "https://site.example/app/"
    assert target.allowed_origins == ["https://site.example"]
    assert target.login_mode == "none"
    assert target.login is None

    credential = await target_service.resolve_login_credential("alice")
    assert credential == LoginCredential(
        username="alice@example.com", password="alice-password-secret"
    )
    async with async_session_factory() as session:
        row = await session.get(BrowserLoginCredentialModel, "alice")
    assert row is not None
    assert row.username == "alice@example.com"
    assert row.password_ciphertext.startswith("v1:")
    assert "alice-password-secret" not in row.password_ciphertext

    catalog = await catalog_target_service.get_catalog_target_config("bld_001")
    assert catalog is not None
    assert catalog.base_url == "https://catalog.example.org"
    assert catalog.systems == ["sample-system", "deploy-system"]

    output = result.stdout + result.stderr
    assert "alice-password-secret" not in output
    assert "alice@example.com" not in output
    assert row.password_ciphertext not in output


async def test_import_preserves_nested_target_fields() -> None:
    result = run_import(
        {
            "BROWSER_TARGETS": json.dumps([AUTO_TARGET]),
            "BROWSER_LOGIN_CREDENTIALS": json.dumps(CREDENTIALS),
        }
    )
    assert result.returncode == 0, result.stderr or result.stdout
    target = await target_service.get_target_config("site-auto")
    assert target is not None
    assert target.login_mode == "auto"
    assert target.login is not None and target.login.auto is not None
    assert target.login.auto.credential_ref == "alice"
    assert target.login.auto.timeout_ms == 5000
    assert target.login.allowed_requests[0].method == "POST"
    assert target.login.allowed_requests[0].path == "/login"
    assert target.capture is not None
    assert target.capture.region == "main"
    assert target.capture.mask_selectors == ["[data-mask]"]
    assert target.capture.sensitive_page_selectors == ["[data-secret]"]
    assert target.system_id == "sample-system"
    assert target.reset_url == "https://example.org/reset"
    assert target.cleanup_url == "https://example.org/cleanup"


async def assert_no_rows() -> None:
    assert await target_service.list_target_configs() == []
    assert await target_service.list_credential_summaries() == []
    assert await catalog_target_service.list_catalog_targets() == []


def assert_clean_chinese_error(result: subprocess.CompletedProcess[str]) -> None:
    assert result.returncode != 0
    assert "Traceback" not in result.stderr
    assert result.stderr.startswith("错误：")
    assert any("\u4e00" <= ch <= "\u9fff" for ch in result.stderr)
    assert "alice-password-secret" not in result.stdout + result.stderr


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({"BROWSER_TARGETS": "{not json"}, id="targets-json"),
        pytest.param(
            {
                "BROWSER_LOGIN_CREDENTIALS": json.dumps(
                    {"alice": {"username": "alice@example.com", "password": ""}}
                )
            },
            id="credentials-password",
        ),
        pytest.param(
            {
                "CATALOG_TARGETS": json.dumps(
                    {"bld_001": {"base_url": "ftp://example.org", "systems": ["sample-system"]}}
                )
            },
            id="catalog-url",
        ),
        pytest.param(
            {
                "CATALOG_TARGETS": json.dumps(
                    {
                        "1bad": {
                            "base_url": "https://catalog.example.org",
                            "systems": ["sample-system"],
                        }
                    }
                )
            },
            id="catalog-build-id",
        ),
    ],
)
async def test_import_rejects_any_invalid_config_without_writing(
    overrides: dict[str, str],
) -> None:
    config = {
        "BROWSER_TARGETS": json.dumps([TARGET]),
        "BROWSER_LOGIN_CREDENTIALS": json.dumps(CREDENTIALS),
        "CATALOG_TARGETS": json.dumps(CATALOG_TARGETS),
        **overrides,
    }
    result = run_import(config)
    assert_clean_chinese_error(result)
    await assert_no_rows()


async def seed_existing_row(table: str) -> None:
    if table == "browser_targets":
        await target_service.create_target_config(
            target_service.validate_target_payload({**TARGET, "id": "existing_site"})
        )
    elif table == "browser_login_credentials":
        await target_service.create_credential(
            "existing", "existing@example.com", "existing-password"
        )
    elif table == "catalog_targets":
        await catalog_target_service.create_catalog_target(
            "bld_existing",
            catalog_target_service.validate_catalog_target_payload(
                {"base_url": "https://catalog.example.org", "systems": ["sample-system"]}
            ),
        )
    else:
        raise AssertionError(f"未知表 {table}")


@pytest.mark.parametrize(
    "table",
    ["browser_targets", "browser_login_credentials", "catalog_targets"],
)
async def test_import_refuses_when_any_table_has_data(table: str) -> None:
    await seed_existing_row(table)
    before = (
        await target_service.list_target_configs(),
        await target_service.list_credential_summaries(),
        await catalog_target_service.list_catalog_targets(),
    )
    result = run_import(
        {
            "BROWSER_TARGETS": json.dumps([TARGET]),
            "BROWSER_LOGIN_CREDENTIALS": json.dumps(CREDENTIALS),
            "CATALOG_TARGETS": json.dumps(CATALOG_TARGETS),
        }
    )
    assert_clean_chinese_error(result)
    assert "已有数据" in result.stderr
    assert table in result.stderr
    assert result.stdout == ""
    after = (
        await target_service.list_target_configs(),
        await target_service.list_credential_summaries(),
        await catalog_target_service.list_catalog_targets(),
    )
    assert after == before


@pytest.mark.parametrize("bad_key", ["", "not-base64", "c2hvcnQ"])
async def test_import_rejects_missing_or_invalid_encryption_key(bad_key: str) -> None:
    result = run_import(
        {
            "BROWSER_TARGETS": json.dumps([TARGET]),
            "BROWSER_LOGIN_CREDENTIALS": json.dumps(CREDENTIALS),
            "CATALOG_TARGETS": json.dumps(CATALOG_TARGETS),
            "APP_ENCRYPTION_KEY": bad_key,
        }
    )
    assert_clean_chinese_error(result)
    assert "密钥" in result.stderr
    if bad_key:
        assert bad_key not in result.stdout + result.stderr
    await assert_no_rows()


@pytest.mark.parametrize(
    "overrides",
    [
        pytest.param({}, id="empty"),
        pytest.param(
            {
                "BROWSER_TARGETS": "  ",
                "BROWSER_LOGIN_CREDENTIALS": "\n",
                "CATALOG_TARGETS": " ",
            },
            id="whitespace",
        ),
    ],
)
async def test_import_empty_config_is_noop(overrides: dict[str, str]) -> None:
    result = run_import(overrides)
    assert result.returncode == 0, result.stderr or result.stdout
    assert (
        result.stdout.strip() == "browser_targets=0 browser_login_credentials=0 catalog_targets=0"
    )
    assert result.stderr == ""
    await assert_no_rows()


async def test_import_writes_all_categories_in_one_transaction() -> None:
    async with engine.begin() as conn:
        await conn.execute(
            text(
                """
                CREATE OR REPLACE FUNCTION test_lens_import_fail()
                RETURNS trigger AS $$
                BEGIN
                    RAISE EXCEPTION 'import test failure';
                END;
                $$ LANGUAGE plpgsql
                """
            )
        )
        await conn.execute(text("DROP TRIGGER IF EXISTS test_lens_import_fail ON catalog_targets"))
        await conn.execute(
            text(
                """
                CREATE TRIGGER test_lens_import_fail
                BEFORE INSERT ON catalog_targets
                FOR EACH ROW EXECUTE FUNCTION test_lens_import_fail()
                """
            )
        )
    try:
        result = run_import(
            {
                "BROWSER_TARGETS": json.dumps([TARGET]),
                "BROWSER_LOGIN_CREDENTIALS": json.dumps(CREDENTIALS),
                "CATALOG_TARGETS": json.dumps(CATALOG_TARGETS),
            }
        )
        assert_clean_chinese_error(result)
        assert "写入" in result.stderr
        assert "v1:" not in result.stdout + result.stderr
    finally:
        async with engine.begin() as conn:
            await conn.execute(
                text("DROP TRIGGER IF EXISTS test_lens_import_fail ON catalog_targets")
            )
            await conn.execute(text("DROP FUNCTION IF EXISTS test_lens_import_fail()"))
    await assert_no_rows()
