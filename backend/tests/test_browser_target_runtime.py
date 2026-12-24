"""Runtime browser target resolution reads the database on every request."""

from __future__ import annotations

import http.server
import json
import logging
import threading
from pathlib import Path
from typing import Any

import pytest
from asgi_lifespan import LifespanManager
from conftest import (
    create_build,
    create_environment,
    create_system,
    save_suite,
    seed_browser_targets,
)
from httpx import AsyncClient

from test_lens.config import settings
from test_lens.identity import service as identity_service

ROOT = Path(__file__).resolve().parents[2]
ONLINE_SUITE = json.loads((ROOT / "selftest" / "online-suite.json").read_text(encoding="utf-8"))
BUDGET = {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 30_000}


async def test_startup_with_empty_target_table_warns_and_keeps_isolation_guard(
    monkeypatch, caplog
) -> None:
    from test_lens.main import app

    monkeypatch.setattr(settings, "hosted_browser_enabled", True)
    monkeypatch.setattr(settings, "test_lens_isolated_test_mode", False)
    monkeypatch.setattr(logging.getLogger("test_lens.main"), "disabled", False)
    with caplog.at_level(logging.WARNING):
        async with LifespanManager(app):
            pass
    assert any("授权站点" in message for message in caplog.messages)

    monkeypatch.setattr(settings, "test_lens_isolated_test_mode", True)
    with pytest.raises(RuntimeError):
        async with LifespanManager(app):
            pass


async def _login(factory: Any, username: str, password: str) -> AsyncClient:
    http = factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http


async def _admin(factory: Any) -> AsyncClient:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    return await _login(factory, "root", "root-password-1")


def _target(
    *,
    origin: str = "https://site.example",
    entry_path: str = "/app",
    name: str = "数据库站点",
) -> dict[str, Any]:
    return {
        "id": "site-db",
        "name": name,
        "entry_url": f"{origin}{entry_path}",
        "allowed_origins": [origin],
        "login_mode": "none",
    }


def _request_body(url: str, origin: str, target_id: str | None = "site-db") -> dict[str, Any]:
    body: dict[str, Any] = {
        "url": url,
        "goal": "读取页面",
        "authorized_origins": [origin],
        "budget": BUDGET,
    }
    if target_id is not None:
        body["target_id"] = target_id
    return body


async def test_public_list_and_exploration_creation_read_database(
    client: AsyncClient, client_factory
) -> None:
    admin = await _admin(client_factory)

    created = await admin.post("/api/v1/browser-targets", json=_target())
    assert created.status_code == 201, created.text

    listed = await client.get("/api/v1/browser-targets")
    assert listed.status_code == 200, listed.text
    assert listed.json() == {
        "items": [
            {
                "id": "site-db",
                "name": "数据库站点",
                "entry_url": "https://site.example/app",
                "login_mode": "none",
            }
        ],
        "total": 1,
    }

    allowed = await client.post(
        "/api/v1/exploration-requests",
        json=_request_body("https://site.example/app/page", "https://site.example"),
        headers={"Idempotency-Key": "runtime-create-001"},
    )
    assert allowed.status_code == 201, allowed.text
    assert allowed.json()["target_id"] == "site-db"

    updated = await admin.put(
        "/api/v1/browser-targets/site-db",
        json=_target(origin="https://new.example"),
    )
    assert updated.status_code == 200, updated.text

    old_origin = await client.post(
        "/api/v1/exploration-requests",
        json=_request_body("https://site.example/app/page", "https://site.example"),
        headers={"Idempotency-Key": "runtime-create-002"},
    )
    assert old_origin.status_code == 422, old_origin.text
    assert old_origin.json()["code"] == "TARGET_URL_INVALID"

    new_origin = await client.post(
        "/api/v1/exploration-requests",
        json=_request_body("https://new.example/app/page", "https://new.example"),
        headers={"Idempotency-Key": "runtime-create-003"},
    )
    assert new_origin.status_code == 201, new_origin.text
    assert new_origin.json()["target_id"] == "site-db"

    deleted = await admin.delete("/api/v1/browser-targets/site-db")
    assert deleted.status_code == 204, deleted.text

    after_delete = await client.post(
        "/api/v1/exploration-requests",
        json=_request_body("https://new.example/app/page", "https://new.example"),
        headers={"Idempotency-Key": "runtime-create-004"},
    )
    assert after_delete.status_code == 422, after_delete.text
    assert after_delete.json()["code"] == "TARGET_NOT_CONFIGURED"


async def test_target_changes_and_deletion_apply_to_start_reauthorization(
    client: AsyncClient, client_factory
) -> None:
    admin = await _admin(client_factory)
    created = await admin.post("/api/v1/browser-targets", json=_target())
    assert created.status_code == 201, created.text

    first = await client.post(
        "/api/v1/exploration-requests",
        json=_request_body("https://site.example/app/page", "https://site.example"),
        headers={"Idempotency-Key": "runtime-reauth-001"},
    )
    assert first.status_code == 201, first.text
    second = await client.post(
        "/api/v1/exploration-requests",
        json=_request_body("https://site.example/app/page", "https://site.example"),
        headers={"Idempotency-Key": "runtime-reauth-002"},
    )
    assert second.status_code == 201, second.text

    updated = await admin.put(
        "/api/v1/browser-targets/site-db",
        json=_target(entry_path="/other"),
    )
    assert updated.status_code == 200, updated.text

    narrowed = await client.post(f"/api/v1/exploration-requests/{first.json()['id']}/start")
    assert narrowed.status_code == 422, narrowed.text
    assert narrowed.json()["code"] == "TARGET_URL_INVALID"

    deleted = await admin.delete("/api/v1/browser-targets/site-db")
    assert deleted.status_code == 204, deleted.text

    revoked = await client.post(f"/api/v1/exploration-requests/{second.json()['id']}/start")
    assert revoked.status_code == 422, revoked.text
    assert revoked.json()["code"] == "TARGET_NOT_CONFIGURED"


async def test_browser_run_creation_reads_database_target(client: AsyncClient, monkeypatch) -> None:
    await create_system(client, "test-lens", "见微测试部署")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(client, "browser", "服务器浏览器", "browser", {"target_id": "health"})
    await save_suite(client, "health-check", ONLINE_SUITE)
    origin = "http://127.0.0.1:9"
    target = {
        "id": "health",
        "name": "见微健康检查",
        "entry_url": f"{origin}/selftest",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "none",
        "system_id": "test-lens",
        "build_id": build["id"],
    }
    await seed_browser_targets([target])

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            payload = json.dumps(
                {
                    "ready": True,
                    "executor": {"version": "test-executor"},
                    "browser_version": "test-browser",
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(
        settings, "browser_executor_url", f"http://127.0.0.1:{server.server_address[1]}"
    )
    monkeypatch.setattr(settings, "browser_executor_token", "token")

    def payload() -> dict[str, Any]:
        return {
            "system_id": "test-lens",
            "build_id": build["id"],
            "environment_id": "browser",
            "suite": {"id": "health-check", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        }

    try:
        first = await client.post(
            "/api/v1/runs",
            json=payload(),
            headers={"Idempotency-Key": "runtime-run-001"},
        )
        assert first.status_code == 202, first.text

        await seed_browser_targets(
            [{**target, "allowed_origins": [origin, "https://extra.example"]}]
        )
        second = await client.post(
            "/api/v1/runs",
            json=payload(),
            headers={"Idempotency-Key": "runtime-run-002"},
        )
        assert second.status_code == 202, second.text

        from test_lens.identity import target_service

        await target_service.delete_target_config("health")
        missing = await client.post(
            "/api/v1/runs",
            json=payload(),
            headers={"Idempotency-Key": "runtime-run-003"},
        )
        assert missing.status_code == 422, missing.text
        assert missing.json()["code"] == "TARGET_NOT_CONFIGURED"
        assert missing.json()["field"] == "environment_id"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
