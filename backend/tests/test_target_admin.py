from typing import Any

import pytest
from httpx import AsyncClient

from test_lens.catalog import service as catalog_service
from test_lens.catalog.schemas import SystemCreate
from test_lens.identity import service as identity_service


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


async def _login(factory, username: str, password: str) -> AsyncClient:
    http = factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http


async def test_admin_creates_and_reads_target(client_factory) -> None:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    admin = await _login(client_factory, "root", "root-password-1")

    created = await admin.post("/api/v1/browser-targets", json=target_payload())
    assert created.status_code == 201, created.text
    assert created.json() == target_payload()

    loaded = await admin.get("/api/v1/browser-targets/site-auto")
    assert loaded.status_code == 200, loaded.text
    assert loaded.json() == target_payload()


async def test_target_requires_existing_system_and_keeps_multiple_entries(
    client_factory,
) -> None:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    admin = await _login(client_factory, "root", "root-password-1")

    missing_owner = {**target_payload(), "system_id": None}
    plain = await admin.post("/api/v1/browser-targets", json=missing_owner)
    assert plain.status_code == 422, plain.text
    assert plain.json()["code"] == "VALIDATION_ERROR"
    assert plain.json()["field"] == "system_id"

    unknown_owner = {**target_payload(), "system_id": "missing-system"}
    unknown = await admin.post("/api/v1/browser-targets", json=unknown_owner)
    assert unknown.status_code == 422, unknown.text
    assert unknown.json()["code"] == "INVALID_REFERENCE"
    assert unknown.json()["field"] == "system_id"

    with_build = {**target_payload(), "build_id": "bld_001"}
    rejected = await admin.post("/api/v1/browser-targets", json=with_build)
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"

    first = await admin.post("/api/v1/browser-targets", json=target_payload("site-a"))
    second = await admin.post("/api/v1/browser-targets", json=target_payload("site-b"))
    assert first.status_code == 201, first.text
    assert second.status_code == 201, second.text
    listed = await admin.get("/api/v1/browser-targets")
    assert sorted(item["system_id"] for item in listed.json()["items"]) == [
        "sample-system",
        "sample-system",
    ]


async def test_create_target_maps_nested_validation_errors(client_factory) -> None:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    admin = await _login(client_factory, "root", "root-password-1")

    bad_credential = target_payload()
    bad_credential["login"]["auto"]["credential_ref"] = "1bad"
    nested = await admin.post("/api/v1/browser-targets", json=bad_credential)
    assert nested.status_code == 422, nested.text
    assert nested.json()["code"] == "VALIDATION_ERROR"
    assert nested.json()["field"] == "login.auto.credential_ref"
    assert "凭据引用无效" in nested.json()["message"]

    missing_auto = target_payload()
    missing_auto["login"].pop("auto")
    model_level = await admin.post("/api/v1/browser-targets", json=missing_auto)
    assert model_level.status_code == 422, model_level.text
    assert model_level.json()["code"] == "VALIDATION_ERROR"
    assert model_level.json()["field"] == "login.auto"
    assert "必须配置 login.auto" in model_level.json()["message"]

    assert (await admin.get("/api/v1/browser-targets/site-auto")).status_code == 404


async def test_update_target_replaces_whole_config(client_factory) -> None:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    admin = await _login(client_factory, "root", "root-password-1")
    created = await admin.post("/api/v1/browser-targets", json=target_payload())
    assert created.status_code == 201, created.text

    replacement = {
        "id": "site-auto",
        "name": "新站点",
        "entry_url": "https://new.example.org/",
        "login_mode": "none",
        "system_id": "sample-system",
    }
    expected = {
        "id": "site-auto",
        "name": "新站点",
        "entry_url": "https://new.example.org/",
        "allowed_origins": ["https://new.example.org"],
        "dependency_origins": [],
        "login_mode": "none",
        "login": None,
        "system_id": "sample-system",
        "capture": None,
        "reset_url": None,
        "cleanup_url": None,
    }
    updated = await admin.put("/api/v1/browser-targets/site-auto", json=replacement)
    assert updated.status_code == 200, updated.text
    assert updated.json() == expected

    loaded = await admin.get("/api/v1/browser-targets/site-auto")
    assert loaded.status_code == 200, loaded.text
    assert loaded.json() == expected


async def test_update_target_rejects_id_mismatch_and_missing(client_factory) -> None:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    admin = await _login(client_factory, "root", "root-password-1")
    created = await admin.post("/api/v1/browser-targets", json=target_payload())
    assert created.status_code == 201, created.text

    mismatch = {**target_payload(), "id": "site-other"}
    rejected = await admin.put("/api/v1/browser-targets/site-auto", json=mismatch)
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"
    assert rejected.json()["field"] == "id"
    assert "不一致" in rejected.json()["message"]

    missing_payload = {
        "id": "site-missing",
        "name": "不存在",
        "entry_url": "https://example.org/",
        "login_mode": "none",
        "system_id": "sample-system",
    }
    missing = await admin.put("/api/v1/browser-targets/site-missing", json=missing_payload)
    assert missing.status_code == 404, missing.text
    assert missing.json()["code"] == "NOT_FOUND"

    unchanged = await admin.get("/api/v1/browser-targets/site-auto")
    assert unchanged.status_code == 200, unchanged.text
    assert unchanged.json() == target_payload()


async def test_delete_target(client_factory) -> None:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    admin = await _login(client_factory, "root", "root-password-1")
    created = await admin.post("/api/v1/browser-targets", json=target_payload())
    assert created.status_code == 201, created.text

    deleted = await admin.delete("/api/v1/browser-targets/site-auto")
    assert deleted.status_code == 204, deleted.text
    assert deleted.content == b""

    gone = await admin.get("/api/v1/browser-targets/site-auto")
    assert gone.status_code == 404, gone.text
    assert gone.json()["code"] == "NOT_FOUND"

    missing = await admin.delete("/api/v1/browser-targets/site-auto")
    assert missing.status_code == 404, missing.text
    assert missing.json()["code"] == "NOT_FOUND"


async def test_create_duplicate_and_missing_get(client_factory) -> None:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    admin = await _login(client_factory, "root", "root-password-1")
    created = await admin.post("/api/v1/browser-targets", json=target_payload())
    assert created.status_code == 201, created.text

    duplicate = await admin.post("/api/v1/browser-targets", json=target_payload())
    assert duplicate.status_code == 409, duplicate.text
    assert duplicate.json()["code"] == "TARGET_EXISTS"
    assert duplicate.json()["field"] == "id"

    missing = await admin.get("/api/v1/browser-targets/site-missing")
    assert missing.status_code == 404, missing.text
    assert missing.json()["code"] == "NOT_FOUND"


async def test_non_admin_forbidden_and_summary_stays_readable(
    client_factory, anonymous_client: AsyncClient
) -> None:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    await identity_service.create_user("alice", "alice-password-1", "usr_alice")
    admin = await _login(client_factory, "root", "root-password-1")
    alice = await _login(client_factory, "alice", "alice-password-1")

    created = await admin.post("/api/v1/browser-targets", json=target_payload())
    assert created.status_code == 201, created.text

    forbidden_calls = [
        ("POST", "/api/v1/browser-targets", target_payload("site-b")),
        ("GET", "/api/v1/browser-targets/site-auto", None),
        ("PUT", "/api/v1/browser-targets/site-auto", target_payload()),
        ("DELETE", "/api/v1/browser-targets/site-auto", None),
    ]
    for method, path, body in forbidden_calls:
        if body is not None:
            response = await alice.request(method, path, json=body)
        else:
            response = await alice.request(method, path)
        assert response.status_code == 403, (method, path, response.text)
        assert response.json()["code"] == "FORBIDDEN"
        assert response.json()["message"] == "需要管理员权限"

    anonymous = await anonymous_client.post("/api/v1/browser-targets", json=target_payload())
    assert anonymous.status_code == 401, anonymous.text
    assert anonymous.json()["code"] == "UNAUTHENTICATED"

    summary = await alice.get("/api/v1/browser-targets")
    assert summary.status_code == 200, summary.text
    assert summary.json() == {
        "items": [
            {
                "id": "site-auto",
                "name": "自动登录站点",
                "entry_url": "https://example.org/app",
                "login_mode": "auto",
                "system_id": "sample-system",
            }
        ],
        "total": 1,
    }
    admin_summary = await admin.get("/api/v1/browser-targets")
    assert admin_summary.status_code == 200, admin_summary.text
    assert admin_summary.json() == summary.json()
