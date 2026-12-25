"""Runtime browser target resolution reads the database on every request."""

from __future__ import annotations

import asyncio
import http.server
import json
import logging
import threading
from collections.abc import Callable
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

from test_lens.catalog import service as catalog_service
from test_lens.catalog.schemas import SystemCreate
from test_lens.config import settings
from test_lens.identity import service as identity_service
from test_lens.shared.errors import ApiError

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
    assert any("访问入口" in message for message in caplog.messages)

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
    try:
        await catalog_service.create_system(SystemCreate(id="test-lens", name="见微测试部署"))
    except ApiError as exc:
        if exc.code != "SYSTEM_EXISTS":
            raise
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
        "system_id": "test-lens",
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
                "system_id": "test-lens",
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


TARGET_ORIGIN = "http://127.0.0.1:9"


class _RecordingBrowserExecutor:
    """Minimal private-executor boundary recording action requests."""

    def __init__(self, on_action: Callable[[dict[str, Any]], None] | None = None) -> None:
        self.session_id = "fake_session_1"
        self.task_id: str | None = None
        self.epoch: int | None = None
        self.deadline_ms: int | None = None
        self.lease_until_ms: int | None = None
        self.seq = 0
        self.prepare_calls = 0
        self.actions: list[dict[str, Any]] = []
        self._on_action = on_action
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
                        outer.prepare_calls += 1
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
                        outer.actions.append(action)
                        outer.seq += 1
                        if action.get("type") == "open":
                            result: dict[str, Any] = {
                                "ok": True,
                                "url": f"{TARGET_ORIGIN}{action.get('path') or '/'}",
                            }
                        else:
                            result = {
                                "ok": True,
                                "url": f"{TARGET_ORIGIN}/selftest",
                                "path": "/selftest",
                                "text": "正常",
                            }
                        payload = {**self._common(), "seq": outer.seq, "result": result}
                    if outer._on_action is not None:
                        outer._on_action(action)
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/renew":
                    with outer._lock:
                        lease_until = body.get("lease_until_ms")
                        if isinstance(lease_until, int):
                            outer.lease_until_ms = lease_until
                        payload = {**self._common(), "seq": outer.seq}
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


async def _seed_online_run(client: AsyncClient, *, target_id: str = "health") -> dict[str, Any]:
    await create_system(client, "test-lens", "见微测试部署")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(client, "browser", "服务器浏览器", "browser", {"target_id": target_id})
    await save_suite(client, "health-check", ONLINE_SUITE)
    await seed_browser_targets(
        [
            {
                "id": target_id,
                "name": "见微健康检查",
                "entry_url": f"{TARGET_ORIGIN}/selftest",
                "allowed_origins": [TARGET_ORIGIN],
                "dependency_origins": [],
                "login_mode": "none",
                "system_id": "test-lens",
            }
        ]
    )
    return build


async def _create_single_browser_run(client: AsyncClient, build_id: str, key: str) -> str:
    response = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "test-lens",
            "build_id": build_id,
            "environment_id": "browser",
            "suite": {"id": "health-check", "version": 1},
            "repeats": 1,
            "selection": {
                "kind": "selected",
                "pairs": [{"case_id": "health", "row_id": "database"}],
            },
        },
        headers={"Idempotency-Key": key},
    )
    assert response.status_code == 202, response.text
    return response.json()["id"]


async def test_worker_denies_revoked_target_before_browser_dispatch(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from test_lens.execution.worker import drain_run
    from test_lens.identity import target_service

    executor = _RecordingBrowserExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", executor.url)
    monkeypatch.setattr(settings, "browser_executor_token", executor.token)
    try:
        build = await _seed_online_run(client)
        run_id = await _create_single_browser_run(client, build["id"], "runtime-worker-revoked")
        await target_service.delete_target_config("health")
        await drain_run(run_id)
    finally:
        executor.close()

    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert (trials[0]["verdict"], trials[0]["reason"]) == ("UNKNOWN", "TARGET_NOT_CONFIGURED")
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    attempt = detail["attempts"][0]
    assert attempt["state"] == "EXPIRED"
    assert attempt["dispatched_ms"] is None
    assert executor.prepare_calls == 0
    assert executor.actions == []


async def test_worker_reauthorizes_target_before_each_browser_step(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    from test_lens.execution.worker import drain_run
    from test_lens.identity import target_service

    loop = asyncio.get_running_loop()
    revoked = threading.Event()

    def revoke_after_open(action: dict[str, Any]) -> None:
        if action.get("type") == "open" and not revoked.is_set():
            revoked.set()
            asyncio.run_coroutine_threadsafe(
                target_service.delete_target_config("health"), loop
            ).result(timeout=10)

    executor = _RecordingBrowserExecutor(on_action=revoke_after_open)
    monkeypatch.setattr(settings, "browser_executor_url", executor.url)
    monkeypatch.setattr(settings, "browser_executor_token", executor.token)
    try:
        build = await _seed_online_run(client)
        run_id = await _create_single_browser_run(client, build["id"], "runtime-worker-mid-run")
        await drain_run(run_id)
    finally:
        executor.close()

    assert revoked.is_set()
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert (trials[0]["verdict"], trials[0]["reason"]) == ("UNKNOWN", "TARGET_NOT_CONFIGURED")
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert detail["attempts"][0]["dispatched_ms"] is not None
    assert [action["type"] for action in executor.actions] == ["open"]
