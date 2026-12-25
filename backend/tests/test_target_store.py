from typing import Any

import pytest
from sqlalchemy import text

from test_lens.catalog import service as catalog_service
from test_lens.catalog.schemas import SystemCreate
from test_lens.identity import target_service
from test_lens.identity.credentials import LoginCredential, LoginCredentialError
from test_lens.identity.targets import TargetConfig
from test_lens.shared.db import engine
from test_lens.shared.errors import ApiError


@pytest.fixture(autouse=True)
async def _sample_system(_clean_state) -> None:
    await catalog_service.create_system(SystemCreate(id="sample-system", name="示例系统"))


def target_payload(target_id: str = "site-auto") -> dict[str, Any]:
    return {
        "id": target_id,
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


async def test_create_and_get_target_config_roundtrip() -> None:
    config = TargetConfig.model_validate(target_payload())
    created = await target_service.create_target_config(config)
    assert created == config

    loaded = await target_service.get_target_config("site-auto")
    assert loaded == config


async def test_list_target_configs() -> None:
    first = TargetConfig.model_validate(target_payload())
    second = TargetConfig.model_validate({**target_payload("site-b"), "name": "站点乙"})
    await target_service.create_target_config(first)
    await target_service.create_target_config(second)

    items = await target_service.list_target_configs()
    assert {item.id: item for item in items} == {"site-auto": first, "site-b": second}


async def test_update_target_config_replaces_entire_config() -> None:
    original = TargetConfig.model_validate(target_payload())
    await target_service.create_target_config(original)
    replacement = TargetConfig.model_validate(
        {
            "id": "site-auto",
            "name": "新站点",
            "entry_url": "https://new.example.org/",
            "login_mode": "none",
            "system_id": "sample-system",
        }
    )

    updated = await target_service.update_target_config("site-auto", replacement)
    assert updated == replacement
    loaded = await target_service.get_target_config("site-auto")
    assert loaded == replacement
    assert loaded is not None
    assert loaded.login is None
    assert loaded.capture is None
    assert loaded.reset_url is None
    assert loaded.dependency_origins == []


async def test_update_target_config_rejects_id_mismatch() -> None:
    config = TargetConfig.model_validate(
        {
            "id": "other",
            "name": "站点",
            "entry_url": "https://example.org/",
            "login_mode": "none",
            "system_id": "sample-system",
        }
    )
    with pytest.raises(ApiError) as exc:
        await target_service.update_target_config("site-auto", config)
    assert (exc.value.status_code, exc.value.code, exc.value.field) == (
        422,
        "VALIDATION_ERROR",
        "id",
    )


async def test_delete_target_config() -> None:
    config = TargetConfig.model_validate(target_payload())
    await target_service.create_target_config(config)

    await target_service.delete_target_config("site-auto")
    assert await target_service.get_target_config("site-auto") is None
    assert await target_service.list_target_configs() == []

    with pytest.raises(ApiError) as exc:
        await target_service.delete_target_config("site-auto")
    assert (exc.value.status_code, exc.value.code) == (404, "NOT_FOUND")


def test_validate_target_payload_reports_nested_field_path() -> None:
    payload = target_payload()
    payload["login"]["auto"]["credential_ref"] = "1bad"
    with pytest.raises(ApiError) as exc:
        target_service.validate_target_payload(payload)
    assert (exc.value.status_code, exc.value.code, exc.value.field) == (
        422,
        "VALIDATION_ERROR",
        "login.auto.credential_ref",
    )
    assert "凭据引用无效" in exc.value.message


async def test_create_duplicate_target_conflicts() -> None:
    config = TargetConfig.model_validate(target_payload())
    await target_service.create_target_config(config)
    with pytest.raises(ApiError) as exc:
        await target_service.create_target_config(config)
    assert (exc.value.status_code, exc.value.code, exc.value.field) == (
        409,
        "TARGET_EXISTS",
        "id",
    )


async def test_update_missing_target_returns_not_found() -> None:
    config = TargetConfig.model_validate(
        {
            "id": "missing",
            "name": "站点",
            "entry_url": "https://example.org/",
            "login_mode": "none",
            "system_id": "sample-system",
        }
    )
    with pytest.raises(ApiError) as exc:
        await target_service.update_target_config("missing", config)
    assert (exc.value.status_code, exc.value.code) == (404, "NOT_FOUND")


async def test_create_credential_stores_ciphertext_and_resolves() -> None:
    summary = await target_service.create_credential(
        "alice", "alice@example.com", "alice-password-1"
    )
    assert (summary.id, summary.username) == ("alice", "alice@example.com")
    assert summary.created_ms > 0
    assert summary.updated_ms == summary.created_ms

    summaries = await target_service.list_credential_summaries()
    assert [item.model_dump() for item in summaries] == [summary.model_dump()]

    async with engine.connect() as conn:
        stored = await conn.scalar(
            text("SELECT password_ciphertext FROM browser_login_credentials WHERE id = :id"),
            {"id": "alice"},
        )
    assert isinstance(stored, str)
    assert stored.startswith("v1:")
    assert "alice-password-1" not in stored

    credential = await target_service.resolve_login_credential("alice")
    assert credential == LoginCredential(username="alice@example.com", password="alice-password-1")


async def test_update_credential_keeps_or_replaces_password() -> None:
    created = await target_service.create_credential(
        "alice", "alice@example.com", "alice-password-1"
    )

    kept = await target_service.update_credential("alice", "alice-renamed", None)
    assert kept.username == "alice-renamed"
    assert kept.created_ms == created.created_ms
    assert kept.updated_ms >= created.updated_ms
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice-renamed", password="alice-password-1"
    )

    await target_service.update_credential("alice", "alice-renamed", "")
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice-renamed", password="alice-password-1"
    )

    replaced = await target_service.update_credential("alice", "alice-renamed", "alice-password-2")
    assert replaced.username == "alice-renamed"
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice-renamed", password="alice-password-2"
    )


async def test_delete_credential() -> None:
    await target_service.create_credential("alice", "alice@example.com", "alice-password-1")
    await target_service.delete_credential("alice")
    assert await target_service.list_credential_summaries() == []

    with pytest.raises(LoginCredentialError) as exc:
        await target_service.resolve_login_credential("alice")
    assert exc.value.code == "LOGIN_CREDENTIALS_MISSING"

    with pytest.raises(ApiError) as exc2:
        await target_service.delete_credential("alice")
    assert (exc2.value.status_code, exc2.value.code) == (404, "NOT_FOUND")


async def test_credential_write_with_missing_or_invalid_key_returns_503(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from conftest import TEST_APP_ENCRYPTION_KEY

    from test_lens.config import settings

    for bad_key in ("", "not-base64"):
        monkeypatch.setattr(settings, "app_encryption_key", bad_key)
        with pytest.raises(ApiError) as exc:
            await target_service.create_credential("alice", "alice@example.com", "alice-password-1")
        assert (exc.value.status_code, exc.value.code) == (503, "CONFIGURATION_ERROR")
        assert "alice-password-1" not in exc.value.message
        if bad_key:
            assert bad_key not in exc.value.message
    assert await target_service.list_credential_summaries() == []

    monkeypatch.setattr(settings, "app_encryption_key", TEST_APP_ENCRYPTION_KEY)
    await target_service.create_credential("alice", "alice@example.com", "alice-password-1")
    monkeypatch.setattr(settings, "app_encryption_key", "")
    with pytest.raises(ApiError) as exc:
        await target_service.update_credential("alice", "alice-renamed", "new-password")
    assert (exc.value.status_code, exc.value.code) == (503, "CONFIGURATION_ERROR")
    monkeypatch.setattr(settings, "app_encryption_key", TEST_APP_ENCRYPTION_KEY)
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice@example.com", password="alice-password-1"
    )


async def test_credential_validation_errors_report_fields() -> None:
    cases = [
        ("1bad", "alice", "alice-password-1", "id"),
        ("alice", "   ", "alice-password-1", "username"),
        ("alice", "alice@example.com", "", "password"),
        ("alice", "alice@example.com", "x" * 1025, "password"),
    ]
    for credential_id, username, password, field in cases:
        with pytest.raises(ApiError) as exc:
            await target_service.create_credential(credential_id, username, password)
        assert (exc.value.status_code, exc.value.code, exc.value.field) == (
            422,
            "VALIDATION_ERROR",
            field,
        )
    assert await target_service.list_credential_summaries() == []


async def test_credential_duplicate_and_update_missing() -> None:
    await target_service.create_credential("alice", "alice@example.com", "alice-password-1")
    with pytest.raises(ApiError) as exc:
        await target_service.create_credential("alice", "other@example.com", "other-password")
    assert (exc.value.status_code, exc.value.code, exc.value.field) == (
        409,
        "CREDENTIAL_EXISTS",
        "id",
    )

    with pytest.raises(ApiError) as missing:
        await target_service.update_credential("missing", "missing@example.com", None)
    assert (missing.value.status_code, missing.value.code) == (404, "NOT_FOUND")


async def test_resolve_login_credential_errors(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import base64

    from conftest import TEST_APP_ENCRYPTION_KEY

    from test_lens.config import settings

    with pytest.raises(LoginCredentialError) as missing:
        await target_service.resolve_login_credential("alice")
    assert missing.value.code == "LOGIN_CREDENTIALS_MISSING"

    with pytest.raises(LoginCredentialError) as invalid_ref:
        await target_service.resolve_login_credential("1bad")
    assert invalid_ref.value.code == "LOGIN_CREDENTIALS_INVALID"

    await target_service.create_credential("alice", "alice@example.com", "alice-password-1")

    monkeypatch.setattr(
        settings,
        "app_encryption_key",
        base64.urlsafe_b64encode(b"fedcba9876543210fedcba9876543210").decode(),
    )
    with pytest.raises(LoginCredentialError) as wrong_key:
        await target_service.resolve_login_credential("alice")
    assert wrong_key.value.code == "LOGIN_CREDENTIALS_INVALID"
    assert "alice-password-1" not in str(wrong_key.value)

    monkeypatch.setattr(settings, "app_encryption_key", "")
    with pytest.raises(LoginCredentialError) as no_key:
        await target_service.resolve_login_credential("alice")
    assert no_key.value.code == "LOGIN_CREDENTIALS_INVALID"

    monkeypatch.setattr(settings, "app_encryption_key", TEST_APP_ENCRYPTION_KEY)
    async with engine.begin() as conn:
        await conn.execute(
            text(
                "UPDATE browser_login_credentials SET password_ciphertext = :value WHERE id = :id"
            ),
            {"value": "v1:broken", "id": "alice"},
        )
    with pytest.raises(LoginCredentialError) as tampered:
        await target_service.resolve_login_credential("alice")
    assert tampered.value.code == "LOGIN_CREDENTIALS_INVALID"
    assert "alice-password-1" not in str(tampered.value)


async def test_seed_helpers_for_repository_tests() -> None:
    from conftest import seed_browser_targets, seed_login_credentials

    targets = await seed_browser_targets([target_payload()])
    credentials = await seed_login_credentials(
        {"alice": {"username": "alice@example.com", "password": "alice-password-1"}}
    )
    assert [target.id for target in targets] == ["site-auto"]
    assert [item.id for item in credentials] == ["alice"]
    assert await target_service.get_target_config("site-auto") == targets[0]
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice@example.com", password="alice-password-1"
    )
