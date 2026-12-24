"""Auto-login credential management API and database-backed runtime resolution."""

from __future__ import annotations

import http.server
import json
import threading
from typing import Any

import pytest
from conftest import (
    create_build,
    create_environment,
    create_system,
    save_suite,
    seed_browser_targets,
    seed_login_credentials,
)
from httpx import AsyncClient
from sqlalchemy import text

from test_lens.config import settings
from test_lens.identity import service as identity_service
from test_lens.identity import target_service
from test_lens.identity.credentials import LoginCredential
from test_lens.shared.db import engine

AUTO_LOGIN_SUITE: dict[str, Any] = {
    "name": "自动登录检查",
    "goal": "自动登录后读取页面标记。",
    "execution_binding": "steps",
    "cases": [
        {
            "id": "auto",
            "name": "自动登录",
            "rows": [{"id": "row", "values": {"expected": "应用标记"}}],
            "steps": [
                {
                    "id": "open",
                    "uses": "browser.open@1",
                    "role": "reader",
                    "args": {"path": "/login"},
                    "timeout_ms": 30000,
                },
                {
                    "id": "read",
                    "uses": "browser.read@1",
                    "role": "reader",
                    "args": {"testid": "app-marker"},
                    "timeout_ms": 15000,
                },
            ],
            "checks": [
                {
                    "id": "text",
                    "actual": "facts.read.text",
                    "op": "eq",
                    "expected": {"$": "row.expected"},
                    "block": True,
                }
            ],
        }
    ],
}


def _auto_login_target() -> dict[str, Any]:
    return {
        "id": "auto-login",
        "name": "自动登录站点",
        "entry_url": "https://example.org/",
        "allowed_origins": ["https://example.org"],
        "dependency_origins": [],
        "login_mode": "auto",
        "login": {
            "page_paths": ["/login"],
            "allowed_origins": ["https://example.org"],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {"account_selector": "#account", "account": "alice"},
            "auto": {
                "credential_ref": "alice",
                "username_selector": "#username",
                "password_selector": "#password",
                "submit_selector": "#submit",
                "success_path": "/app",
                "timeout_ms": 5000,
            },
        },
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }


class _FakeBrowserExecutor:
    """Private-executor boundary for a hosted browser trial with auto login."""

    def __init__(self) -> None:
        self.session_id = "fake_session_1"
        self.task_id: str | None = None
        self.epoch: int | None = None
        self.deadline_ms: int | None = None
        self.lease_until_ms: int | None = None
        self.seq = 0
        self.login_requests: list[dict[str, Any]] = []
        self.action_calls: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _send(self, status: int, payload: dict[str, Any]) -> None:
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                try:
                    self.wfile.write(data)
                except BrokenPipeError, ConnectionResetError:
                    pass

            def _body(self) -> dict[str, Any]:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0:
                    return {}
                return json.loads(self.rfile.read(length).decode("utf-8"))

            def _common(self) -> dict[str, Any]:
                return {
                    "session_id": outer.session_id,
                    "task_id": outer.task_id,
                    "epoch": outer.epoch,
                    "deadline_ms": outer.deadline_ms,
                    "lease_until_ms": outer.lease_until_ms,
                }

            def do_GET(self) -> None:  # noqa: N802
                if self.path.split("?", 1)[0] == "/internal/browser/v1/ready":
                    self._send(
                        200,
                        {
                            "ready": True,
                            "executor": {"version": "fake-executor-1"},
                            "browser_version": "fake-browser-1",
                            "slot_available": True,
                        },
                    )
                    return
                self._send(404, {"code": "NOT_FOUND", "message": "unknown"})

            def do_POST(self) -> None:  # noqa: N802
                body = self._body()
                pathname = self.path.split("?", 1)[0]
                if pathname == "/internal/browser/v1/sessions/prepare":
                    with outer._lock:
                        outer.task_id = body.get("task_id")
                        outer.epoch = body.get("epoch")
                        outer.deadline_ms = body.get("deadline_ms")
                        outer.lease_until_ms = body.get("lease_until_ms")
                        outer.seq = 0
                        payload = {
                            **self._common(),
                            "seq": 0,
                            "executor": {"version": "fake-executor-1"},
                            "browser_version": "fake-browser-1",
                        }
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/actions":
                    action = body.get("action") or {}
                    with outer._lock:
                        outer.action_calls.append(action)
                        outer.seq += 1
                        if action.get("type") == "open":
                            result = {
                                "ok": True,
                                "url": f"https://example.org{action.get('path') or '/'}",
                                "login_required": True,
                                "screenshot": {
                                    "status": "MISSING",
                                    "code": "LOGIN_REQUIRED",
                                    "reason": "需要登录",
                                },
                            }
                        elif action.get("type") == "read":
                            result = {
                                "ok": True,
                                "text": "应用标记",
                                "screenshot": {
                                    "status": "MISSING",
                                    "code": "CAPTURE_MISSING",
                                    "reason": "未保存截图",
                                },
                            }
                        else:
                            result = {"ok": True}
                        payload = {**self._common(), "seq": outer.seq, "result": result}
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/observe":
                    with outer._lock:
                        outer.seq += 1
                        payload = {
                            **self._common(),
                            "seq": outer.seq,
                            "result": {
                                "ok": True,
                                "url": "https://example.org/app",
                                "path": "/app",
                                "sensitive": False,
                            },
                        }
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/login/auto":
                    with outer._lock:
                        outer.login_requests.append(body)
                        payload = {**self._common(), "seq": outer.seq}
                    payload.update({"ok": True, "verified": True})
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/stop":
                    with outer._lock:
                        payload = {**self._common(), "seq": outer.seq}
                    self._send(200, payload)
                    return
                self._send(404, {"code": "NOT_FOUND", "message": "unknown"})

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self.token = "fake-executor-token"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


async def _login(factory: Any, username: str, password: str) -> AsyncClient:
    http = factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http


async def _admin(client_factory: Any) -> AsyncClient:
    await identity_service.create_user("root", "root-password-1", "usr_root", is_admin=True)
    return await _login(client_factory, "root", "root-password-1")


async def test_admin_creates_and_lists_login_credentials(client_factory: Any) -> None:
    admin = await _admin(client_factory)

    created = await admin.post(
        "/api/v1/browser-login-credentials",
        json={
            "id": "alice",
            "username": "alice@example.com",
            "password": "alice-password-1",
        },
    )
    assert created.status_code == 201, created.text
    summary = created.json()
    assert set(summary) == {"id", "username", "created_ms", "updated_ms"}
    assert summary["id"] == "alice"
    assert summary["username"] == "alice@example.com"
    assert summary["created_ms"] > 0
    assert summary["updated_ms"] == summary["created_ms"]
    assert "alice-password-1" not in created.text

    listed = await admin.get("/api/v1/browser-login-credentials")
    assert listed.status_code == 200, listed.text
    assert listed.json() == {"items": [summary], "total": 1}
    assert "alice-password-1" not in listed.text

    async with engine.connect() as conn:
        stored = await conn.scalar(
            text("SELECT password_ciphertext FROM browser_login_credentials WHERE id = :id"),
            {"id": "alice"},
        )
    assert isinstance(stored, str)
    assert stored.startswith("v1:")
    assert "alice-password-1" not in stored
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice@example.com", password="alice-password-1"
    )


async def test_admin_updates_password_and_deletes_login_credential(client_factory: Any) -> None:
    admin = await _admin(client_factory)
    created = await admin.post(
        "/api/v1/browser-login-credentials",
        json={"id": "alice", "username": "alice@example.com", "password": "alice-password-1"},
    )
    assert created.status_code == 201, created.text
    original = created.json()

    kept_omitted = await admin.put(
        "/api/v1/browser-login-credentials/alice", json={"username": "alice-renamed"}
    )
    assert kept_omitted.status_code == 200, kept_omitted.text
    assert kept_omitted.json()["username"] == "alice-renamed"
    assert kept_omitted.json()["created_ms"] == original["created_ms"]
    assert kept_omitted.json()["updated_ms"] >= original["updated_ms"]
    assert "alice-password-1" not in kept_omitted.text
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice-renamed", password="alice-password-1"
    )

    kept_empty = await admin.put(
        "/api/v1/browser-login-credentials/alice",
        json={"username": "alice-renamed", "password": ""},
    )
    assert kept_empty.status_code == 200, kept_empty.text
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice-renamed", password="alice-password-1"
    )

    replaced = await admin.put(
        "/api/v1/browser-login-credentials/alice",
        json={"username": "alice-renamed", "password": "alice-password-2"},
    )
    assert replaced.status_code == 200, replaced.text
    assert "alice-password-2" not in replaced.text
    assert await target_service.resolve_login_credential("alice") == LoginCredential(
        username="alice-renamed", password="alice-password-2"
    )

    deleted = await admin.delete("/api/v1/browser-login-credentials/alice")
    assert deleted.status_code == 204, deleted.text
    assert deleted.content == b""
    listed = await admin.get("/api/v1/browser-login-credentials")
    assert listed.json() == {"items": [], "total": 0}
    missing_delete = await admin.delete("/api/v1/browser-login-credentials/alice")
    assert missing_delete.status_code == 404, missing_delete.text
    assert missing_delete.json()["code"] == "NOT_FOUND"


async def test_credential_errors_and_admin_guard(client_factory: Any) -> None:
    admin = await _admin(client_factory)
    created = await admin.post(
        "/api/v1/browser-login-credentials",
        json={"id": "alice", "username": "alice@example.com", "password": "alice-password-1"},
    )
    assert created.status_code == 201, created.text

    duplicate = await admin.post(
        "/api/v1/browser-login-credentials",
        json={"id": "alice", "username": "other@example.com", "password": "other-password"},
    )
    assert duplicate.status_code == 409, duplicate.text
    assert duplicate.json()["code"] == "CREDENTIAL_EXISTS"
    assert duplicate.json()["field"] == "id"

    missing_update = await admin.put(
        "/api/v1/browser-login-credentials/missing", json={"username": "missing@example.com"}
    )
    assert missing_update.status_code == 404, missing_update.text
    assert missing_update.json()["code"] == "NOT_FOUND"

    invalid_id = await admin.post(
        "/api/v1/browser-login-credentials",
        json={"id": "1bad", "username": "bad@example.com", "password": "bad-password"},
    )
    assert invalid_id.status_code == 422, invalid_id.text
    assert invalid_id.json()["code"] == "VALIDATION_ERROR"
    assert invalid_id.json()["field"] == "id"

    blank_username = await admin.post(
        "/api/v1/browser-login-credentials",
        json={"id": "bob", "username": "   ", "password": "bob-password"},
    )
    assert blank_username.status_code == 422, blank_username.text
    assert blank_username.json()["field"] == "username"

    empty_password = await admin.post(
        "/api/v1/browser-login-credentials",
        json={"id": "bob", "username": "bob@example.com", "password": ""},
    )
    assert empty_password.status_code == 422, empty_password.text
    assert empty_password.json()["field"] == "password"

    await identity_service.create_user("alice", "alice-password-1", "usr_alice")
    user = await _login(client_factory, "alice", "alice-password-1")
    forbidden_calls = [
        ("GET", "/api/v1/browser-login-credentials", None),
        (
            "POST",
            "/api/v1/browser-login-credentials",
            {"id": "bob", "username": "bob@example.com", "password": "bob-password"},
        ),
        ("PUT", "/api/v1/browser-login-credentials/alice", {"username": "alice2"}),
        ("DELETE", "/api/v1/browser-login-credentials/alice", None),
    ]
    for method, path, body in forbidden_calls:
        response = (
            await user.request(method, path, json=body)
            if body
            else await user.request(method, path)
        )
        assert response.status_code == 403, (method, path, response.text)
        assert response.json()["code"] == "FORBIDDEN"
        assert response.json()["message"] == "需要管理员权限"

    listed = await admin.get("/api/v1/browser-login-credentials")
    assert listed.json()["total"] == 1
    assert listed.json()["items"][0]["id"] == "alice"


async def test_credential_write_without_encryption_key_returns_503(
    client_factory: Any, monkeypatch: Any
) -> None:
    from test_lens.config import settings

    admin = await _admin(client_factory)
    monkeypatch.setattr(settings, "app_encryption_key", "")
    failed = await admin.post(
        "/api/v1/browser-login-credentials",
        json={"id": "alice", "username": "alice@example.com", "password": "alice-password-1"},
    )
    assert failed.status_code == 503, failed.text
    assert failed.json()["code"] == "CONFIGURATION_ERROR"
    assert "alice-password-1" not in failed.text
    listed = await admin.get("/api/v1/browser-login-credentials")
    assert listed.json() == {"items": [], "total": 0}


async def _prepare_auto_login_run(client: AsyncClient, key: str) -> str:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(
        client, "browser-auto", "自动登录浏览器", "browser", {"target_id": "auto-login"}
    )
    await save_suite(client, "auto-login-check", AUTO_LOGIN_SUITE)
    await seed_browser_targets([_auto_login_target()])
    created = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "test-lens",
            "build_id": build["id"],
            "environment_id": "browser-auto",
            "suite": {"id": "auto-login-check", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": key},
    )
    assert created.status_code == 202, created.text
    return created.json()["id"]


async def test_worker_auto_login_resolves_credential_from_database(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from test_lens.execution.worker import drain_run
    from test_lens.shared.db import async_session_factory

    await seed_login_credentials(
        {"alice": {"username": "alice@example.com", "password": "alice-password-1"}}
    )
    executor = _FakeBrowserExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", executor.url)
    monkeypatch.setattr(settings, "browser_executor_token", executor.token)
    try:
        run_id = await _prepare_auto_login_run(client, "credentials-worker-login")
        await drain_run(run_id)
    finally:
        executor.close()

    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert trials[0]["verdict"] == "PASS", trials[0]
    assert len(executor.login_requests) == 1
    assert executor.login_requests[0]["credentials"] == {
        "username": "alice@example.com",
        "password": "alice-password-1",
    }
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    serialized = json.dumps(detail, ensure_ascii=False)
    assert "alice-password-1" not in serialized
    async with async_session_factory() as session:
        manifest = await session.scalar(
            text("SELECT manifest FROM runs WHERE id = :id"), {"id": run_id}
        )
    assert isinstance(manifest, dict)
    assert "alice-password-1" not in json.dumps(manifest, ensure_ascii=False)


async def test_worker_auto_login_fails_after_credential_deleted(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from test_lens.execution.worker import drain_run

    await seed_login_credentials(
        {"alice": {"username": "alice@example.com", "password": "alice-password-1"}}
    )
    executor = _FakeBrowserExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", executor.url)
    monkeypatch.setattr(settings, "browser_executor_token", executor.token)
    try:
        run_id = await _prepare_auto_login_run(client, "credentials-worker-deleted")
        await target_service.delete_credential("alice")
        await drain_run(run_id)
    finally:
        executor.close()

    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert trials[0]["verdict"] == "UNKNOWN"
    assert trials[0]["reason"] == "LOGIN_CREDENTIALS_MISSING"
    assert executor.login_requests == []
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert "alice-password-1" not in json.dumps(detail, ensure_ascii=False)


async def test_worker_auto_login_decrypt_failure_reports_invalid_credential(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from test_lens.execution.worker import drain_run

    await seed_login_credentials(
        {"alice": {"username": "alice@example.com", "password": "alice-password-1"}}
    )
    executor = _FakeBrowserExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", executor.url)
    monkeypatch.setattr(settings, "browser_executor_token", executor.token)
    try:
        run_id = await _prepare_auto_login_run(client, "credentials-worker-invalid")
        async with engine.begin() as conn:
            await conn.execute(
                text(
                    "UPDATE browser_login_credentials SET password_ciphertext = :value "
                    "WHERE id = :id"
                ),
                {"value": "v1:broken", "id": "alice"},
            )
        await drain_run(run_id)
    finally:
        executor.close()

    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert trials[0]["verdict"] == "UNKNOWN"
    assert trials[0]["reason"] == "LOGIN_CREDENTIALS_INVALID"
    assert executor.login_requests == []
