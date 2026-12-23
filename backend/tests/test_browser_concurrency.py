"""Worker browser concurrency, per-run limit and persistent queue scheduling."""

from __future__ import annotations

import asyncio
import http.server
import json
import logging
import threading
import time
from pathlib import Path
from typing import Any

import pytest
from conftest import create_build, create_environment, create_system, fixture, save_suite
from httpx import AsyncClient
from pydantic import ValidationError

from test_lens.config import Settings, settings
from test_lens.execution.worker import Supervisor

ROOT = Path(__file__).resolve().parents[2]
ONLINE_SUITE = json.loads((ROOT / "selftest" / "online-suite.json").read_text(encoding="utf-8"))
TARGET_ORIGIN = "http://127.0.0.1:9"


class _FakeBrowserExecutor:
    """Minimal HTTP boundary for hosted browser trials and explorations."""

    def __init__(self) -> None:
        self.token = "fake-browser-token"
        self.release_prepare = threading.Event()
        self._lock = threading.Lock()
        self._prepare_task_ids: list[str] = []
        self._sessions: dict[str, dict[str, Any]] = {}
        self._counter = 0
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def _body(self) -> dict[str, Any]:
                length = int(self.headers.get("Content-Length", "0"))
                if length <= 0:
                    return {}
                return json.loads(self.rfile.read(length).decode("utf-8"))

            def _send(self, status: int, payload: dict[str, Any]) -> None:
                data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
                try:
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except BrokenPipeError, ConnectionResetError:
                    pass

            def _session_reply(
                self, session: dict[str, Any], *, seq: int, lease_until_ms: int | None = None
            ) -> dict[str, Any]:
                return {
                    "session_id": session["session_id"],
                    "task_id": session["task_id"],
                    "epoch": session["epoch"],
                    "seq": seq,
                    "deadline_ms": session["deadline_ms"],
                    "lease_until_ms": (
                        session["lease_until_ms"] if lease_until_ms is None else lease_until_ms
                    ),
                }

            def do_GET(self) -> None:  # noqa: N802
                if self.path.split("?", 1)[0] == "/internal/browser/v1/ready":
                    self._send(
                        200,
                        {
                            "ready": True,
                            "executor": {"version": "fake-browser-executor-1"},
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
                    task_id = body.get("task_id")
                    with outer._lock:
                        outer._prepare_task_ids.append(str(task_id))
                    outer.release_prepare.wait(30)
                    with outer._lock:
                        outer._counter += 1
                        session_id = f"fake-session-{outer._counter}"
                        session = {
                            "session_id": session_id,
                            "task_id": task_id,
                            "epoch": body.get("epoch"),
                            "deadline_ms": body.get("deadline_ms"),
                            "lease_until_ms": body.get("lease_until_ms"),
                            "seq": 0,
                        }
                        outer._sessions[session_id] = session
                        payload = {
                            **self._session_reply(session, seq=0),
                            "executor": {"version": "fake-browser-executor-1"},
                            "browser_version": "fake-browser-1",
                        }
                    self._send(200, payload)
                    return
                parts = pathname.strip("/").split("/")
                if len(parts) == 6 and parts[:4] == ["internal", "browser", "v1", "sessions"]:
                    session_id, action = parts[4], parts[5]
                    with outer._lock:
                        session = outer._sessions.get(session_id)
                        if session is None:
                            self._send(404, {"code": "SESSION_NOT_FOUND", "message": "unknown"})
                            return
                        if action == "stop":
                            payload = self._session_reply(session, seq=session["seq"])
                        elif action == "renew":
                            session["lease_until_ms"] = body.get(
                                "lease_until_ms", session["lease_until_ms"]
                            )
                            payload = self._session_reply(session, seq=session["seq"])
                        elif action in ("actions", "observe"):
                            session["seq"] += 1
                            if action == "observe":
                                result = {
                                    "ok": True,
                                    "url": f"{TARGET_ORIGIN}/selftest",
                                    "path": "/selftest",
                                    "title": "fake",
                                    "text": "正常",
                                    "elements": [],
                                }
                            else:
                                requested = body.get("action") or {}
                                if requested.get("type") == "open":
                                    result = {
                                        "ok": True,
                                        "url": f"{TARGET_ORIGIN}{requested.get('path') or '/'}",
                                    }
                                else:
                                    result = {
                                        "ok": True,
                                        "url": f"{TARGET_ORIGIN}/selftest",
                                        "path": "/selftest",
                                        "text": "正常",
                                    }
                            payload = {
                                **self._session_reply(session, seq=session["seq"]),
                                "result": result,
                            }
                        else:
                            self._send(404, {"code": "NOT_FOUND", "message": "unknown"})
                            return
                    self._send(200, payload)
                    return
                self._send(404, {"code": "NOT_FOUND", "message": "unknown"})

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def prepare_task_ids(self) -> list[str]:
        with self._lock:
            return list(self._prepare_task_ids)

    def close(self) -> None:
        self.release_prepare.set()
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


@pytest.fixture
def fake_executor(monkeypatch: pytest.MonkeyPatch) -> Any:
    executor = _FakeBrowserExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", executor.url)
    monkeypatch.setattr(settings, "browser_executor_token", executor.token)
    yield executor
    executor.close()


def _configure_target(monkeypatch: pytest.MonkeyPatch, *, build_id: str | None) -> None:
    target: dict[str, Any] = {
        "id": "health",
        "name": "见微健康检查",
        "allowed_users": ["usr_tester"],
        "entry_url": f"{TARGET_ORIGIN}/selftest",
        "allowed_origins": [TARGET_ORIGIN],
        "dependency_origins": [],
        "login_mode": "none",
        "system_id": "test-lens",
    }
    if build_id is not None:
        target["build_id"] = build_id
    monkeypatch.setattr(settings, "browser_targets", json.dumps([target], ensure_ascii=False))


async def _seed_browser(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    *,
    suite: dict[str, Any] | None = None,
) -> dict[str, Any]:
    _configure_target(monkeypatch, build_id=None)
    await create_system(client, "test-lens", "见微测试部署")
    build = await create_build(client, "test-lens", "v1", "abcdef1")
    _configure_target(monkeypatch, build_id=build["id"])
    await create_environment(client, "browser", "服务器浏览器", "browser", {"target_id": "health"})
    await save_suite(client, "health-check", suite or ONLINE_SUITE)
    return build


async def _create_browser_run(
    client: AsyncClient,
    build_id: str,
    key: str,
    *,
    selection: dict[str, Any] | None = None,
) -> str:
    response = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "test-lens",
            "build_id": build_id,
            "environment_id": "browser",
            "suite": {"id": "health-check", "version": 1},
            "repeats": 1,
            "selection": selection or {"kind": "all"},
        },
        headers={"Idempotency-Key": key},
    )
    assert response.status_code == 202, response.text
    return response.json()["id"]


def _single_row(row_id: str = "database") -> dict[str, Any]:
    return {"kind": "selected", "pairs": [{"case_id": "health", "row_id": row_id}]}


async def _trials(client: AsyncClient, run_id: str) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    offset = 0
    while True:
        response = await client.get(
            f"/api/v1/runs/{run_id}/trials", params={"offset": offset, "limit": 100}
        )
        assert response.status_code == 200, response.text
        body = response.json()
        items.extend(body["items"])
        offset += len(body["items"])
        if offset >= body["total"] or not body["items"]:
            return items


async def _wait_for(predicate: Any, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await predicate():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("等待条件超时")


async def _await_inflight(supervisor: Supervisor) -> None:
    tasks = list(supervisor.inflight.values()) + list(supervisor.exploration_inflight.values())
    if tasks:
        await asyncio.wait_for(asyncio.gather(*tasks, return_exceptions=True), timeout=20)


async def test_supervisor_claims_browser_trials_up_to_capacity_across_runs(
    client: AsyncClient,
    fake_executor: _FakeBrowserExecutor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", 2)
    monkeypatch.setattr(settings, "worker_slots", 4)
    build = await _seed_browser(client, monkeypatch)
    first = await _create_browser_run(client, build["id"], "cap-run-1", selection=_single_row())
    await asyncio.sleep(0.01)
    second = await _create_browser_run(client, build["id"], "cap-run-2", selection=_single_row())
    await asyncio.sleep(0.01)
    third = await _create_browser_run(client, build["id"], "cap-run-3", selection=_single_row())

    supervisor = Supervisor("cap-worker")
    try:
        await supervisor.tick()
        running = [trial for run_id in (first, second) for trial in await _trials(client, run_id)]
        assert [trial["state"] for trial in running] == ["RUNNING", "RUNNING"]
        assert supervisor.browser_inflight == 2
        assert len(supervisor.inflight) == 2
        assert [trial["state"] for trial in await _trials(client, third)] == ["READY"]
        third_trial = (await _trials(client, third))[0]
        assert third_trial["epoch"] == 0
        detail = (await client.get(f"/api/v1/trials/{third_trial['id']}")).json()
        assert detail["attempts"] == []
        assert (await client.get(f"/api/v1/runs/{third}")).json()["state"] == "QUEUED"

        await _wait_for(lambda: _prepare_count(fake_executor, 2))
        third_task_id = f"{third}:{third_trial['id']}"
        assert third_task_id not in fake_executor.prepare_task_ids()

        fake_executor.release_prepare.set()
        await _await_inflight(supervisor)
        await supervisor.tick()
        await _await_inflight(supervisor)
        assert supervisor.browser_inflight == 0
        for run_id in (first, second, third):
            trials = await _trials(client, run_id)
            assert [(t["state"], t["verdict"]) for t in trials] == [("DONE", "PASS")]
            assert (await client.get(f"/api/v1/runs/{run_id}")).json()["state"] == "FINISHED"
    finally:
        await supervisor.stop()


async def test_same_run_claims_one_browser_trial_and_later_run_uses_second_slot(
    client: AsyncClient,
    fake_executor: _FakeBrowserExecutor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", 2)
    monkeypatch.setattr(settings, "worker_slots", 4)
    build = await _seed_browser(client, monkeypatch)
    congested = await _create_browser_run(client, build["id"], "same-run-a")
    await asyncio.sleep(0.01)
    later = await _create_browser_run(client, build["id"], "same-run-b", selection=_single_row())

    supervisor = Supervisor("same-run-worker")
    try:
        await supervisor.tick()
        congested_trials = await _trials(client, congested)
        assert sorted(trial["state"] for trial in congested_trials) == [
            "READY",
            "READY",
            "RUNNING",
        ]
        assert all(trial["epoch"] == 0 for trial in congested_trials if trial["state"] == "READY")
        assert [trial["state"] for trial in await _trials(client, later)] == ["RUNNING"]
        assert supervisor.browser_inflight == 2
        assert supervisor.browser_runs == {congested, later}

        fake_executor.release_prepare.set()
        await _await_inflight(supervisor)
        assert supervisor.browser_inflight == 0
        assert supervisor.browser_runs == set()
        await supervisor.tick()
        after_release = await _trials(client, congested)
        assert sorted(trial["state"] for trial in after_release) == [
            "DONE",
            "READY",
            "RUNNING",
        ]
        assert [trial["state"] for trial in await _trials(client, later)] == ["DONE"]
        await _await_inflight(supervisor)
    finally:
        await supervisor.stop()


def _backlog_suite(count: int) -> dict[str, Any]:
    case = dict(ONLINE_SUITE["cases"][0])
    case["rows"] = [
        {
            "id": f"row_{index:03d}",
            "values": {
                "label": f"依赖 {index}",
                "testid": "health-database-status",
                "expected": "正常",
            },
        }
        for index in range(count)
    ]
    return {**ONLINE_SUITE, "cases": [case]}


async def test_busy_run_with_candidate_backlog_does_not_block_later_run(
    client: AsyncClient,
    fake_executor: _FakeBrowserExecutor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", 2)
    monkeypatch.setattr(settings, "worker_slots", 4)
    build = await _seed_browser(client, monkeypatch, suite=_backlog_suite(201))
    backlog = await _create_browser_run(client, build["id"], "backlog-a")
    await asyncio.sleep(0.01)
    later = await _create_browser_run(
        client, build["id"], "backlog-b", selection=_single_row("row_000")
    )

    supervisor = Supervisor("backlog-worker")
    try:
        await supervisor.tick()
        backlog_trials = await _trials(client, backlog)
        states = [trial["state"] for trial in backlog_trials]
        assert states.count("RUNNING") == 1
        assert states.count("READY") == 200
        assert all(trial["epoch"] == 0 for trial in backlog_trials if trial["state"] == "READY")
        assert [trial["state"] for trial in await _trials(client, later)] == ["RUNNING"]
        assert supervisor.browser_inflight == 2
        assert supervisor.browser_runs == {backlog, later}

        fake_executor.release_prepare.set()
        await _await_inflight(supervisor)
    finally:
        await supervisor.stop()


async def _configure_exploration_model(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", "http://127.0.0.1:9/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")


async def _start_exploration(client: AsyncClient, key: str) -> str:
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{TARGET_ORIGIN}/selftest",
            "goal": "展开健康检查",
            "authorized_origins": [TARGET_ORIGIN],
            "target_id": "health",
            "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 20_000},
        },
        headers={"Idempotency-Key": key},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    return request_id


async def test_exploration_shares_browser_capacity_and_waits_when_full(
    client: AsyncClient,
    fake_executor: _FakeBrowserExecutor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", 2)
    monkeypatch.setattr(settings, "worker_slots", 4)
    await _configure_exploration_model(monkeypatch)
    build = await _seed_browser(client, monkeypatch)
    trial_run = await _create_browser_run(
        client, build["id"], "shared-trial-a", selection=_single_row()
    )
    exploration_id = await _start_exploration(client, "shared-explore-a")

    supervisor = Supervisor("shared-worker")
    try:
        await supervisor.tick()
        assert [t["state"] for t in await _trials(client, trial_run)] == ["RUNNING"]
        exploration = (await client.get(f"/api/v1/exploration-requests/{exploration_id}")).json()
        assert exploration["execution"]["state"] == "RUNNING"
        assert supervisor.browser_inflight == 2
        assert len(supervisor.exploration_inflight) == 1

        queued_run = await _create_browser_run(
            client, build["id"], "shared-trial-b", selection=_single_row()
        )
        await supervisor.tick()
        queued_trials = await _trials(client, queued_run)
        assert [trial["state"] for trial in queued_trials] == ["READY"]
        assert queued_trials[0]["epoch"] == 0
        queued_detail = (await client.get(f"/api/v1/trials/{queued_trials[0]['id']}")).json()
        assert queued_detail["attempts"] == []
        assert (await client.get(f"/api/v1/runs/{queued_run}")).json()["state"] == "QUEUED"
        assert supervisor.browser_inflight == 2

        fake_executor.release_prepare.set()
        await _await_inflight(supervisor)
        assert supervisor.browser_inflight == 0
        exploration = (await client.get(f"/api/v1/exploration-requests/{exploration_id}")).json()
        assert exploration["execution"]["state"] == "FINISHED"

        await supervisor.tick()
        assert [t["state"] for t in await _trials(client, queued_run)] == ["RUNNING"]
        await _await_inflight(supervisor)
        assert [(t["state"], t["verdict"]) for t in await _trials(client, queued_run)] == [
            ("DONE", "PASS")
        ]
    finally:
        await supervisor.stop()


async def test_browser_trial_precedes_exploration_when_capacity_is_one(
    client: AsyncClient,
    fake_executor: _FakeBrowserExecutor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", 1)
    monkeypatch.setattr(settings, "worker_slots", 4)
    await _configure_exploration_model(monkeypatch)
    build = await _seed_browser(client, monkeypatch)
    trial_run = await _create_browser_run(
        client, build["id"], "priority-trial", selection=_single_row()
    )
    exploration_id = await _start_exploration(client, "priority-explore")

    supervisor = Supervisor("priority-worker")
    try:
        await supervisor.tick()
        assert [t["state"] for t in await _trials(client, trial_run)] == ["RUNNING"]
        exploration = (await client.get(f"/api/v1/exploration-requests/{exploration_id}")).json()
        assert exploration["execution"]["state"] == "QUEUED"
        assert exploration["execution"]["epoch"] == 0
        assert supervisor.browser_inflight == 1
        assert supervisor.exploration_inflight == {}

        fake_executor.release_prepare.set()
        await _await_inflight(supervisor)
        await supervisor.tick()
        assert supervisor.browser_inflight == 1
        await _await_inflight(supervisor)
        exploration = (await client.get(f"/api/v1/exploration-requests/{exploration_id}")).json()
        assert exploration["execution"]["state"] == "FINISHED"
        assert supervisor.browser_inflight == 0
    finally:
        await supervisor.stop()


async def _create_non_browser_run(client: AsyncClient, build_id: str, key: str) -> str:
    response = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "test-lens",
            "build_id": build_id,
            "environment_id": "sandbox",
            "suite": {"id": "metadata", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": key},
    )
    assert response.status_code == 202, response.text
    return response.json()["id"]


async def test_non_browser_trials_run_in_parallel_and_ignore_browser_limits(
    client: AsyncClient,
    fake_executor: _FakeBrowserExecutor,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", 1)
    monkeypatch.setattr(settings, "worker_slots", 4)
    build = await _seed_browser(client, monkeypatch)
    await create_environment(client, "sandbox", "Sandbox", "sandbox", {})
    await save_suite(client, "metadata", fixture("build-suite"))
    browser_run = await _create_browser_run(
        client, build["id"], "mixed-browser", selection=_single_row()
    )
    await asyncio.sleep(0.01)
    other_run = await _create_non_browser_run(client, build["id"], "mixed-other")

    supervisor = Supervisor("mixed-worker")
    try:
        await supervisor.tick()
        assert len(supervisor.inflight) == 4
        assert supervisor.browser_inflight == 1
        assert supervisor.browser_runs == {browser_run}
        assert sorted(t["state"] for t in await _trials(client, browser_run)) == ["RUNNING"]
        other_trials = await _trials(client, other_run)
        assert sorted(t["state"] for t in other_trials) == ["RUNNING"] * 3

        await _wait_for(lambda: _all_done(client, other_run))
        other_trials = await _trials(client, other_run)
        assert [(t["state"], t["verdict"]) for t in other_trials] == [("DONE", "PASS")] * 3
        assert [t["state"] for t in await _trials(client, browser_run)] == ["RUNNING"]
        assert (await client.get(f"/api/v1/runs/{browser_run}")).json()["state"] == "RUNNING"

        fake_executor.release_prepare.set()
        await _await_inflight(supervisor)
        assert [(t["state"], t["verdict"]) for t in await _trials(client, browser_run)] == [
            ("DONE", "PASS")
        ]
    finally:
        await supervisor.stop()


async def _all_done(client: AsyncClient, run_id: str) -> bool:
    return all(trial["state"] == "DONE" for trial in await _trials(client, run_id))


async def test_start_warns_and_worker_slots_limit_browser_concurrency(
    client: AsyncClient,
    fake_executor: _FakeBrowserExecutor,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", 3)
    monkeypatch.setattr(settings, "worker_slots", 1)
    worker_logger = logging.getLogger("test_lens.execution.worker")
    was_disabled = worker_logger.disabled
    worker_logger.disabled = False
    try:
        with caplog.at_level(logging.WARNING, logger="test_lens.execution.worker"):
            supervisor = Supervisor("warn-worker")
            supervisor.start()
            await supervisor.stop()
    finally:
        worker_logger.disabled = was_disabled
    warnings = [
        record.getMessage() for record in caplog.records if record.levelno >= logging.WARNING
    ]
    assert any(
        "BROWSER_MAX_SESSIONS" in message
        and "WORKER_SLOTS" in message
        and "3" in message
        and "1" in message
        for message in warnings
    ), warnings

    build = await _seed_browser(client, monkeypatch)
    first = await _create_browser_run(client, build["id"], "slot-run-1", selection=_single_row())
    await asyncio.sleep(0.01)
    second = await _create_browser_run(client, build["id"], "slot-run-2", selection=_single_row())
    supervisor = Supervisor("slot-worker")
    try:
        await supervisor.tick()
        assert len(supervisor.inflight) == 1
        assert supervisor.browser_inflight == 1
        assert [t["state"] for t in await _trials(client, first)] == ["RUNNING"]
        assert [t["state"] for t in await _trials(client, second)] == ["READY"]
        fake_executor.release_prepare.set()
        await _await_inflight(supervisor)
    finally:
        await supervisor.stop()


async def _prepare_count(executor: _FakeBrowserExecutor, expected: int) -> bool:
    return len(executor.prepare_task_ids()) >= expected


@pytest.mark.parametrize("value", ["0", "-1"])
def test_settings_rejects_non_positive_browser_max_sessions(
    value: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("BROWSER_MAX_SESSIONS", value)
    with pytest.raises(ValidationError, match="browser_max_sessions"):
        Settings(_env_file=None)
