"""Admin API for build history catalog targets."""

from __future__ import annotations

from typing import Any

from httpx import AsyncClient

from test_lens.identity import service as identity_service


def catalog_payload(
    build_id: str = "bld_001",
    base_url: str = "https://catalog.example.org",
    systems: list[str] | None = None,
) -> dict[str, Any]:
    return {
        "build_id": build_id,
        "base_url": base_url,
        "systems": ["sample-system", "deploy-system"] if systems is None else systems,
    }


async def _login(factory: Any, username: str, password: str) -> AsyncClient:
    http = factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http


async def _admin(client_factory: Any) -> AsyncClient:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    return await _login(client_factory, "root", "root-password-1")


async def test_admin_creates_and_lists_catalog_target(client_factory: Any) -> None:
    admin = await _admin(client_factory)
    created = await admin.post("/api/v1/catalog-targets", json=catalog_payload())
    assert created.status_code == 201, created.text
    item = created.json()
    assert item["build_id"] == "bld_001"
    assert item["base_url"] == "https://catalog.example.org"
    assert item["systems"] == ["sample-system", "deploy-system"]
    assert item["created_ms"] > 0
    assert item["updated_ms"] == item["created_ms"]
    assert set(item) == {"build_id", "base_url", "systems", "created_ms", "updated_ms"}

    listed = await admin.get("/api/v1/catalog-targets")
    assert listed.status_code == 200, listed.text
    assert listed.json() == {"items": [item], "total": 1}


async def test_admin_replaces_catalog_target(client_factory: Any) -> None:
    admin = await _admin(client_factory)
    created = await admin.post("/api/v1/catalog-targets", json=catalog_payload())
    assert created.status_code == 201, created.text
    original = created.json()

    mismatch = await admin.put(
        "/api/v1/catalog-targets/bld_001",
        json={**catalog_payload(), "build_id": "bld_other"},
    )
    assert mismatch.status_code == 422, mismatch.text
    assert mismatch.json()["code"] == "VALIDATION_ERROR"
    assert mismatch.json()["field"] == "build_id"

    replacement = {
        "build_id": "bld_001",
        "base_url": "http://127.0.0.1:8080/",
        "systems": ["sample-system"],
    }
    updated = await admin.put("/api/v1/catalog-targets/bld_001", json=replacement)
    assert updated.status_code == 200, updated.text
    item = updated.json()
    assert item["build_id"] == "bld_001"
    assert item["base_url"] == "http://127.0.0.1:8080"
    assert item["systems"] == ["sample-system"]
    assert item["created_ms"] == original["created_ms"]
    assert item["updated_ms"] >= original["updated_ms"]
    listed = await admin.get("/api/v1/catalog-targets")
    assert listed.json() == {"items": [item], "total": 1}

    missing = await admin.put(
        "/api/v1/catalog-targets/bld_missing",
        json={"base_url": "https://catalog.example.org", "systems": ["sample-system"]},
    )
    assert missing.status_code == 404, missing.text
    assert missing.json()["code"] == "NOT_FOUND"


async def test_admin_deletes_catalog_target_and_duplicate_rejected(client_factory: Any) -> None:
    admin = await _admin(client_factory)
    created = await admin.post("/api/v1/catalog-targets", json=catalog_payload())
    assert created.status_code == 201, created.text

    duplicate = await admin.post("/api/v1/catalog-targets", json=catalog_payload())
    assert duplicate.status_code == 409, duplicate.text
    assert duplicate.json()["code"] == "CATALOG_TARGET_EXISTS"
    assert duplicate.json()["field"] == "build_id"

    deleted = await admin.delete("/api/v1/catalog-targets/bld_001")
    assert deleted.status_code == 204, deleted.text
    assert deleted.content == b""

    listed = await admin.get("/api/v1/catalog-targets")
    assert listed.json() == {"items": [], "total": 0}

    missing = await admin.delete("/api/v1/catalog-targets/bld_001")
    assert missing.status_code == 404, missing.text
    assert missing.json()["code"] == "NOT_FOUND"


async def test_catalog_target_validation_errors_point_to_fields(client_factory: Any) -> None:
    admin = await _admin(client_factory)

    invalid_build_id = await admin.post(
        "/api/v1/catalog-targets", json=catalog_payload(build_id="1bad")
    )
    assert invalid_build_id.status_code == 422, invalid_build_id.text
    assert invalid_build_id.json()["code"] == "VALIDATION_ERROR"
    assert invalid_build_id.json()["field"] == "build_id"

    invalid_url = await admin.post(
        "/api/v1/catalog-targets",
        json=catalog_payload(base_url="ftp://catalog.example.org"),
    )
    assert invalid_url.status_code == 422, invalid_url.text
    assert invalid_url.json()["code"] == "VALIDATION_ERROR"
    assert invalid_url.json()["field"] == "base_url"

    invalid_system = await admin.post(
        "/api/v1/catalog-targets",
        json=catalog_payload(systems=["sample-system", "1bad"]),
    )
    assert invalid_system.status_code == 422, invalid_system.text
    assert invalid_system.json()["code"] == "VALIDATION_ERROR"
    assert invalid_system.json()["field"] == "systems.1"

    empty_systems = await admin.post(
        "/api/v1/catalog-targets", json=catalog_payload(systems=[])
    )
    assert empty_systems.status_code == 422, empty_systems.text
    assert empty_systems.json()["code"] == "VALIDATION_ERROR"
    assert empty_systems.json()["field"] == "systems"

    listed = await admin.get("/api/v1/catalog-targets")
    assert listed.json() == {"items": [], "total": 0}


async def test_non_admin_and_anonymous_are_rejected(
    client_factory: Any, anonymous_client: AsyncClient
) -> None:
    admin = await _admin(client_factory)
    created = await admin.post("/api/v1/catalog-targets", json=catalog_payload())
    assert created.status_code == 201, created.text

    await identity_service.create_user("alice", "alice-password-1", "usr_alice")
    alice = await _login(client_factory, "alice", "alice-password-1")
    forbidden_calls = [
        ("GET", "/api/v1/catalog-targets", None),
        ("POST", "/api/v1/catalog-targets", catalog_payload("bld_002")),
        (
            "PUT",
            "/api/v1/catalog-targets/bld_001",
            {"base_url": "https://catalog.example.org", "systems": ["sample-system"]},
        ),
        ("DELETE", "/api/v1/catalog-targets/bld_001", None),
    ]
    for method, path, body in forbidden_calls:
        response = (
            await alice.request(method, path, json=body)
            if body is not None
            else await alice.request(method, path)
        )
        assert response.status_code == 403, (method, path, response.text)
        assert response.json()["code"] == "FORBIDDEN"
        assert response.json()["message"] == "需要管理员权限"

    anonymous = await anonymous_client.post("/api/v1/catalog-targets", json=catalog_payload())
    assert anonymous.status_code == 401, anonymous.text
    assert anonymous.json()["code"] == "UNAUTHENTICATED"

    listed = await admin.get("/api/v1/catalog-targets")
    assert listed.json()["total"] == 1
