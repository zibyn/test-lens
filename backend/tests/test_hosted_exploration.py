"""Hosted server-side exploration: explicit start, worker execution, evidence and ownership."""

from __future__ import annotations

import asyncio
import contextlib
import http.server
import json
import socket
import threading
import time
from typing import Any

import pytest
import uvicorn
import websockets
from conftest import seed_browser_targets, seed_login_credentials
from history_samples import seed_history_sample
from httpx import AsyncClient

from test_lens.config import settings

REQUEST_BODY: dict[str, Any] = {
    "url": "https://example.org/systems",
    "goal": "找到系统列表入口",
    "authorized_origins": ["https://example.org"],
    "budget": {"max_steps": 6, "max_model_calls": 4, "max_duration_ms": 60_000},
}


async def _configure_target(monkeypatch: pytest.MonkeyPatch) -> None:
    target = {
        "id": "example",
        "name": "示例站点",
        "entry_url": "https://example.org/",
        "allowed_origins": ["https://example.org"],
        "dependency_origins": [],
        "login_mode": "none",
    }
    await seed_browser_targets([target])


async def _save_request(
    client: AsyncClient,
    key: str,
    body: dict[str, Any] | None = None,
) -> dict[str, Any]:
    res = await client.post(
        "/api/v1/exploration-requests",
        json=body or REQUEST_BODY,
        headers={"Idempotency-Key": key},
    )
    assert res.status_code == 201, res.text
    return res.json()


async def test_save_does_not_schedule(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await _configure_target(monkeypatch)
    from test_lens import tasks

    scheduled: list[str] = []

    async def fake_kiq(request_id: str) -> None:
        scheduled.append(request_id)

    monkeypatch.setattr(tasks.execute_exploration, "kiq", fake_kiq)

    saved = await _save_request(client, "save-only-001")
    assert saved["execution"] is None
    assert saved["result"] is None
    assert saved["status"] == "SAVED"
    assert scheduled == []

    fetched = await client.get(f"/api/v1/exploration-requests/{saved['id']}")
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["execution"] is None
    assert scheduled == [], "仅查询已保存请求不得调度执行"

    listed = await client.get("/api/v1/exploration-requests")
    assert listed.status_code == 200, listed.text
    item = listed.json()["items"][0]
    assert item["id"] == saved["id"]
    assert item["execution"] is None
    assert item["status"] == "SAVED"
    assert scheduled == []


async def test_start_is_idempotent_and_historical_result_blocks_dispatch(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await _configure_target(monkeypatch)
    request_a = await _save_request(client, "mutex-request-a")

    first = await client.post(f"/api/v1/exploration-requests/{request_a['id']}/start")
    assert first.status_code == 202, first.text
    started = first.json()
    assert started["status"] == "QUEUED"
    assert started["execution"]["state"] == "QUEUED"
    assert started["execution"]["epoch"] == 0
    assert started["execution"]["progress"] == {
        "steps": 0,
        "model_calls": 0,
        "last_action": None,
    }
    assert started["result"] is None

    retried = await client.post(f"/api/v1/exploration-requests/{request_a['id']}/start")
    assert retried.status_code == 202, retried.text
    assert retried.json()["execution"] == started["execution"]

    concurrent = await asyncio.gather(
        client.post(f"/api/v1/exploration-requests/{request_a['id']}/start"),
        client.post(f"/api/v1/exploration-requests/{request_a['id']}/start"),
    )
    assert [res.status_code for res in concurrent] == [202, 202]
    assert (
        concurrent[0].json()["execution"]
        == concurrent[1].json()["execution"]
        == started["execution"]
    )

    # 同目标不同请求各自拥有独立执行记录。
    request_b = await _save_request(client, "mutex-request-b")
    start_b = await client.post(f"/api/v1/exploration-requests/{request_b['id']}/start")
    assert start_b.status_code == 202, start_b.text
    assert start_b.json()["execution"]["request_id"] == request_b["id"]
    assert start_b.json()["execution"]["request_id"] != started["execution"]["request_id"]

    # 已关联历史结果的请求不得再派发托管探索。
    request_c = await _save_request(client, "mutex-request-c")
    seeded = await seed_history_sample(
        request_id=request_c["id"],
        url=request_c["url"],
        goal=request_c["goal"],
        stop_reason="GOAL_REACHED",
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/systems",
                "observed_at_ms": 1760000001000,
                "facts": {"action": "open", "path": "/systems"},
                "attachment_ref": None,
                "missing_reason": None,
            }
        ],
        missing_evidence=[],
    )
    start_c = await client.post(f"/api/v1/exploration-requests/{request_c['id']}/start")
    assert start_c.status_code == 409, start_c.text
    assert start_c.json()["code"] == "EXPLORATION_REQUEST_CONFLICT"
    detail_c = (await client.get(f"/api/v1/exploration-requests/{request_c['id']}")).json()
    assert detail_c["status"] == "RESULT"
    assert detail_c["execution"] is None
    assert detail_c["result"]["id"] == seeded["exploration_id"]

    # 重做创建新请求并关联原记录，未知原记录被拒绝。
    redo_body = {**REQUEST_BODY, "retry_of_request_id": request_a["id"]}
    redone = await _save_request(client, "mutex-redo-a", redo_body)
    assert redone["id"] != request_a["id"]
    assert redone["retry_of_request_id"] == request_a["id"]
    assert redone["status"] == "SAVED"
    missing_redo = await client.post(
        "/api/v1/exploration-requests",
        json={**REQUEST_BODY, "retry_of_request_id": "req_missing"},
        headers={"Idempotency-Key": "mutex-redo-missing"},
    )
    assert missing_redo.status_code == 404, missing_redo.text
    assert missing_redo.json()["field"] == "retry_of_request_id"


async def test_start_retry_keeps_single_execution(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from redis.asyncio import Redis

    from test_lens import tasks
    from test_lens.execution.heartbeat import HEARTBEAT_KEY
    from test_lens.shared.clock import now_ms

    await _configure_target(monkeypatch)
    scheduled: list[str] = []

    async def fake_kiq(request_id: str) -> None:
        scheduled.append(request_id)

    monkeypatch.setattr(tasks.execute_exploration, "kiq", fake_kiq)

    saved = await _save_request(client, "start-retry-single-execution")
    redis = Redis.from_url(settings.redis_url)
    try:
        # Worker 不在线时启动失败，不落执行记录也不派发。
        await redis.delete(HEARTBEAT_KEY)
        offline = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert offline.status_code == 503, offline.text
        assert offline.json()["code"] == "WORKER_OFFLINE"
        assert scheduled == []
        idle = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert idle["status"] == "SAVED"
        assert idle["execution"] is None

        # 同一原编号重试启动后建立一个执行，重复或并发重试仍复用该执行。
        await redis.set(HEARTBEAT_KEY, str(now_ms()), ex=120)
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        execution = started.json()["execution"]
        assert execution["request_id"] == saved["id"]
        assert execution["state"] == "QUEUED"
        assert execution["epoch"] == 0

        retried = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert retried.status_code == 202, retried.text
        assert retried.json()["execution"] == execution

        concurrent = await asyncio.gather(
            client.post(f"/api/v1/exploration-requests/{saved['id']}/start"),
            client.post(f"/api/v1/exploration-requests/{saved['id']}/start"),
        )
        assert [res.status_code for res in concurrent] == [202, 202]
        assert all(res.json()["execution"] == execution for res in concurrent)
        assert scheduled == [saved["id"]]
    finally:
        await redis.aclose()


async def test_cancel_and_reject_stale_result(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import (
        ExplorationOutcome,
        claim_next_exploration,
        commit_exploration_result,
        mark_exploration_dispatched,
        reap_expired_explorations,
        update_exploration_progress,
    )
    from test_lens.shared.clock import now_ms

    await _configure_target(monkeypatch)
    # 尚未开始的请求取消返回 409；排队取消落库为已停止且不访问目标。
    unscheduled = await _save_request(client, "cancel-unscheduled")
    not_started = await client.post(f"/api/v1/exploration-requests/{unscheduled['id']}/cancel")
    assert not_started.status_code == 409, not_started.text
    assert not_started.json()["code"] == "EXPLORATION_NOT_STARTED"

    queued = await _save_request(client, "cancel-queued")
    await client.post(f"/api/v1/exploration-requests/{queued['id']}/start")
    cancelled = await client.post(f"/api/v1/exploration-requests/{queued['id']}/cancel")
    assert cancelled.status_code == 200, cancelled.text
    body = cancelled.json()
    assert body["status"] == "STOPPED"
    assert body["execution"]["state"] == "CANCELLED"
    assert body["execution"]["ended_ms"] is not None
    assert body["execution"]["stop_reason"] == "CANCELLED"
    assert body["result"] is None
    assert (await client.post(f"/api/v1/exploration-requests/{queued['id']}/cancel")).json()[
        "execution"
    ]["state"] == "CANCELLED"
    restarted = await client.post(f"/api/v1/exploration-requests/{queued['id']}/start")
    assert restarted.status_code == 202
    assert restarted.json()["execution"]["state"] == "CANCELLED"

    # 领取、派发、进度和取消意图都绑定代次；过期旧代次不能改写终态。
    running = await _save_request(client, "cancel-running")
    await client.post(f"/api/v1/exploration-requests/{running['id']}/start")
    current = now_ms()
    lease_a = await claim_next_exploration("worker-a", current)
    assert lease_a is not None and lease_a.request_id == running["id"]
    assert lease_a.epoch == 1
    assert await mark_exploration_dispatched(lease_a, current) is True
    assert await update_exploration_progress(
        lease_a,
        {"steps": 1, "model_calls": 2, "last_action": "open"},
        model_version="model-x",
        executor_version="executor-x",
        now_ms_value=current,
    )
    cancelling = await client.post(f"/api/v1/exploration-requests/{running['id']}/cancel")
    assert cancelling.status_code == 200, cancelling.text
    assert cancelling.json()["execution"]["state"] == "CANCELLING"
    progress_view = cancelling.json()["execution"]
    assert progress_view["progress"]["steps"] == 1
    assert progress_view["progress"]["model_calls"] == 2
    assert progress_view["progress"]["last_action"] == "open"
    assert progress_view["model_version"] == "model-x"
    assert progress_view["executor_version"] == "executor-x"

    assert await reap_expired_explorations(lease_a.lease_until_ms + 1) == 1
    settled = (await client.get(f"/api/v1/exploration-requests/{running['id']}")).json()
    assert settled["status"] == "STOPPED"
    assert settled["execution"]["state"] == "CANCELLED"
    assert settled["result"] is None
    stale = ExplorationOutcome(
        stop_reason="GOAL_REACHED",
        stop_detail=None,
        steps=[],
        missing_evidence=[],
    )
    assert await commit_exploration_result(lease_a, stale, lease_a.lease_until_ms + 1) is False
    unchanged = (await client.get(f"/api/v1/exploration-requests/{running['id']}")).json()
    assert unchanged["execution"]["state"] == "CANCELLED"
    assert unchanged["result"] is None

    # 未派发租约可安全回收重领；新代次提交成功，旧代次提交被拒绝且结果唯一。
    retryable = await _save_request(client, "cancel-retryable")
    await client.post(f"/api/v1/exploration-requests/{retryable['id']}/start")
    base = now_ms()
    stale_lease = await claim_next_exploration("worker-old", base)
    assert stale_lease is not None and stale_lease.epoch == 1
    expired_at = stale_lease.lease_until_ms + 1
    assert await reap_expired_explorations(expired_at) == 1
    fresh = await claim_next_exploration("worker-new", expired_at)
    assert fresh is not None and fresh.request_id == retryable["id"]
    assert fresh.epoch == 2
    outcome = ExplorationOutcome(
        stop_reason="GOAL_REACHED",
        stop_detail=None,
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/systems",
                "observed_at_ms": base,
                "facts": {"action": "open", "path": "/systems"},
                "attachment_ref": None,
                "missing_reason": None,
            }
        ],
        missing_evidence=[],
        model_version="model-y",
        executor_version="executor-y",
        model_calls=1,
        progress={"steps": 1, "model_calls": 1, "last_action": "open"},
    )
    assert await commit_exploration_result(stale_lease, outcome, expired_at) is False
    assert await commit_exploration_result(fresh, outcome, expired_at) is True
    assert await commit_exploration_result(fresh, outcome, expired_at) is False
    done = (await client.get(f"/api/v1/exploration-requests/{retryable['id']}")).json()
    assert done["status"] == "RESULT"
    assert done["execution"]["state"] == "FINISHED"
    assert done["execution"]["epoch"] == 2
    assert done["execution"]["dispatched_ms"] is None
    assert done["execution"]["stop_reason"] == "GOAL_REACHED"
    assert done["result"]["stop_reason"] == "GOAL_REACHED"
    exploration = await client.get(f"/api/v1/explorations/{done['result']['id']}")
    assert exploration.status_code == 200, exploration.text
    assert exploration.json()["exploration_request_id"] == retryable["id"]
    assert len(exploration.json()["steps"]) == 1
    # 结果不能脱离探索请求的本人归属。
    assert await commit_exploration_result(fresh, outcome, expired_at) is False


async def test_manual_interaction_requires_pausing_execution(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import (
        claim_next_exploration,
        create_exploration_interaction,
    )
    from test_lens.shared.clock import now_ms

    await _configure_target(monkeypatch)
    saved = await _save_request(client, "manual-interaction-pausing-only")
    await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    lease = await claim_next_exploration(
        "worker-manual", now_ms(), accept=lambda item: item == saved["id"]
    )
    assert lease is not None

    async def create(interaction_id: str) -> bool:
        now = now_ms()
        return await create_exploration_interaction(
            lease,
            interaction_id=interaction_id,
            kind="manual",
            question="探索已暂停",
            reason="可继续或接管",
            options=[],
            expires_ms=now + 10_000,
            now_ms_value=now,
        )

    # 运行中的任务（包括残留暂停事件的竞态）不能建立人工接管交互。
    assert await create("int_manual_running") is False
    paused = await client.post(f"/api/v1/exploration-requests/{saved['id']}/pause")
    assert paused.status_code == 200, paused.text
    assert paused.json()["execution"]["state"] == "PAUSING"
    assert await create("int_manual_pausing") is True


# ---- Real executor + controlled site + compatible model boundary fixtures ----


def _free_port() -> int:
    import socket

    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _fetch_json(url: str, *, token: str | None = None, timeout: float = 2.0) -> tuple[int, Any]:
    import urllib.error
    import urllib.request

    request = urllib.request.Request(url, headers={"Accept": "application/json"})
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read().decode("utf-8")
            return response.status, json.loads(body) if body else None
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        try:
            payload = json.loads(body) if body else None
        except json.JSONDecodeError:
            payload = body
        return exc.code, payload


class _ModelServer:
    def __init__(self, responder: Any) -> None:
        import http.server
        import threading

        self.requests: list[dict[str, Any]] = []
        self.authorization: list[str] = []
        self.responder = responder
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                auth = self.headers.get("Authorization", "")
                outer.authorization.append(auth)
                try:
                    body = json.loads(raw.decode("utf-8"))
                except json.JSONDecodeError:
                    body = {}
                outer.requests.append(body)
                if self.path != "/v1/chat/completions":
                    self.send_response(404)
                    self.end_headers()
                    return
                if auth != "Bearer test-model-key":
                    self.send_response(401)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(b'{"error":{"message":"unauthorized"}}')
                    return
                content = outer.responder(body)
                if isinstance(content, tuple):
                    status, content = content
                else:
                    status = 200
                if status != 200:
                    self.send_response(status)
                    self.send_header("Content-Type", "application/json")
                    self.end_headers()
                    self.wfile.write(json.dumps({"error": {"message": "failed"}}).encode())
                    return
                payload = json.dumps(
                    {
                        "model": "compat-model-2026",
                        "choices": [{"message": {"role": "assistant", "content": content}}],
                    }
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                try:
                    self.wfile.write(payload)
                except BrokenPipeError:
                    pass

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


def _stub_model_responder(body: dict[str, Any]) -> str:
    messages = body.get("messages", [])
    prompt = messages[-1].get("content", "") if messages else ""
    start = prompt.find("{")
    state = json.loads(prompt[start:]) if start >= 0 else {}
    page = state.get("page", {})
    text = page.get("text", "")
    if "PostgreSQL" in text and "正常" in text:
        return json.dumps(
            {
                "action": "finish",
                "goal_reached": True,
                "basis": "展开后看到 PostgreSQL、Redis 和 RustFS 的状态",
            },
            ensure_ascii=False,
        )
    elements = page.get("elements", [])
    for element in elements:
        if isinstance(element, dict) and element.get("label") == "展开":
            return json.dumps({"action": "click", "index": element["index"]}, ensure_ascii=False)
    return json.dumps(
        {"action": "finish", "goal_reached": False, "basis": "未看到状态"},
        ensure_ascii=False,
    )


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


@pytest.fixture
async def stream_server() -> Any:
    from test_lens.main import app

    port = _free_port()
    config = uvicorn.Config(
        app, host="127.0.0.1", port=port, log_level="warning", lifespan="off", ws="websockets"
    )
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    deadline = time.monotonic() + 10
    while not server.started and time.monotonic() < deadline:
        if task.done():
            raise RuntimeError("隔离 WebSocket 服务启动失败")
        await asyncio.sleep(0.05)
    assert server.started, "隔离 WebSocket 服务启动超时"
    try:
        yield {"ws_url": f"ws://127.0.0.1:{port}", "origin": f"http://127.0.0.1:{port}"}
    finally:
        server.should_exit = True
        with contextlib.suppress(Exception):
            await asyncio.wait_for(task, timeout=5)


async def _login_web(client_factory: Any, username: str, password: str) -> tuple[AsyncClient, str]:
    http = client_factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    cookie = response.headers["set-cookie"].split(";", 1)[0]
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http, cookie


async def _receive_until(ws: Any, predicate: Any, timeout: float = 5.0) -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        raw = await asyncio.wait_for(ws.recv(), timeout=max(0.05, deadline - time.monotonic()))
        message = json.loads(raw)
        seen.append(message)
        if predicate(message, seen):
            return seen
    raise AssertionError(f"未在限定时间内收到期望消息: {seen}")


async def _send_login_input(ws: Any, message: dict[str, Any]) -> None:
    await ws.send(json.dumps(message))
    replies = await _receive_until(ws, lambda m, _all: m.get("type") in ("input_ack", "error"), 5)
    last = replies[-1]
    assert last.get("type") == "input_ack" and last.get("seq") == message["seq"], last


async def _type_login(ws: Any, *, username: str, password: str) -> int:
    seq = 1

    async def click(x: int, y: int) -> None:
        nonlocal seq
        await _send_login_input(ws, {"type": "input", "kind": "click", "seq": seq, "x": x, "y": y})
        seq += 1

    async def text(value: str) -> None:
        nonlocal seq
        await _send_login_input(ws, {"type": "input", "kind": "text", "seq": seq, "text": value})
        seq += 1

    await click(210, 115)
    await text(username)
    await click(210, 165)
    await text(password)
    await click(160, 268)
    await asyncio.sleep(0.35)
    return seq


class _FakeExplorationExecutor:
    """Private-executor boundary driving the precheck LOGIN_REQUIRED path."""

    def __init__(self) -> None:
        self.session_id = "fake_explore_1"
        self.task_id: str | None = None
        self.epoch: int | None = None
        self.deadline_ms: int | None = None
        self.lease_until_ms: int | None = None
        self.seq = 0
        self.prepare_deadline_ms: int | None = None
        self.action_calls: list[dict[str, Any]] = []
        self.executed_actions: list[dict[str, Any]] = []
        self.login_requests: list[dict[str, Any]] = []
        self.login_precheck_sent = False
        self.observe_sequence: list[dict[str, Any] | None] = []
        self.action_results: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._stop_event = threading.Event()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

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
                pathname = self.path.split("?", 1)[0]
                if pathname == "/internal/browser/v1/ready":
                    self._send(
                        200,
                        {
                            "ready": True,
                            "executor": {"version": "fake-explore-executor-1"},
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
                        outer.prepare_deadline_ms = outer.deadline_ms
                        outer.seq = 0
                        payload = {
                            **outer._common(),
                            "seq": 0,
                            "executor": {"version": "fake-explore-executor-1"},
                            "browser_version": "fake-browser-1",
                        }
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/actions":
                    action = body.get("action") or {}
                    with outer._lock:
                        outer.action_calls.append(action)
                        if action.get("type") == "click" and not outer.login_precheck_sent:
                            outer.login_precheck_sent = True
                            precheck = True
                        else:
                            precheck = False
                        if not precheck:
                            outer.seq += 1
                            outer.executed_actions.append(action)
                            result = {
                                "ok": True,
                                "url": f"http://fake.test{action.get('path') or '/app'}",
                                "text": "",
                                "screenshot": {
                                    "status": "MISSING",
                                    "code": "CAPTURE_UNAVAILABLE",
                                    "reason": "未保存截图",
                                },
                            }
                            if outer.action_results:
                                result.update(outer.action_results.pop(0))
                            payload = {
                                **outer._common(),
                                "seq": outer.seq,
                                "result": result,
                            }
                    if precheck:
                        self._send(
                            409,
                            {"code": "LOGIN_REQUIRED", "message": "等待人工登录，自动化已暂停"},
                        )
                    else:
                        self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/observe":
                    with outer._lock:
                        outer.seq += 1
                        override = outer.observe_sequence.pop(0) if outer.observe_sequence else None
                        result = (
                            override
                            if override is not None
                            else {
                                "ok": True,
                                "url": "http://fake.test/app",
                                "path": "/app",
                                "title": "应用",
                                "text": "应用页面",
                                "elements": [
                                    {
                                        "index": 0,
                                        "tag": "button",
                                        "label": "执行动作",
                                        "target": {"testid": "go"},
                                    }
                                ],
                            }
                        )
                        payload = {
                            **outer._common(),
                            "seq": outer.seq,
                            "result": result,
                        }
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/renew":
                    with outer._lock:
                        lease_until = body.get("lease_until_ms")
                        if isinstance(lease_until, int):
                            outer.lease_until_ms = lease_until
                        payload = {**outer._common(), "seq": outer.seq}
                    self._send(200, payload)
                    return
                if pathname.startswith(f"/internal/browser/v1/sessions/{outer.session_id}/login/"):
                    with outer._lock:
                        if pathname.endswith("/auto"):
                            outer.login_requests.append(body)
                        payload = {**outer._common(), "seq": outer.seq}
                    if pathname.endswith("/verify") or pathname.endswith("/auto"):
                        payload.update({"ok": True, "verified": True})
                    else:
                        payload.update({"ok": True})
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/stop":
                    with outer._lock:
                        payload = {**outer._common(), "seq": outer.seq}
                    outer._stop_event.set()
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/frames":
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
                    self.send_header("Cache-Control", "no-store")
                    self.end_headers()
                    hello = {
                        "type": "hello",
                        "seq": 0,
                        "state": "waiting_login",
                        "viewport": {"width": 1280, "height": 720},
                    }
                    try:
                        self.wfile.write(
                            json.dumps(hello, ensure_ascii=False).encode("utf-8") + b"\n"
                        )
                        self.wfile.flush()
                        while not outer._stop_event.wait(0.15):
                            self.wfile.write(
                                json.dumps(
                                    {
                                        "type": "state",
                                        "seq": 0,
                                        "state": "waiting_login",
                                        "viewport": {"width": 1280, "height": 720},
                                    },
                                    ensure_ascii=False,
                                ).encode("utf-8")
                                + b"\n"
                            )
                            self.wfile.flush()
                    except BrokenPipeError, ConnectionResetError, OSError:
                        pass
                    return
                self._send(404, {"code": "NOT_FOUND", "message": "unknown"})

        self._server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self.token = "fake-explore-executor-token"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def _common(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "task_id": self.task_id,
            "epoch": self.epoch,
            "deadline_ms": self.deadline_ms,
            "lease_until_ms": self.lease_until_ms,
        }

    def close(self) -> None:
        self._stop_event.set()
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


def _auto_login_target(origin: str, target_id: str) -> dict[str, Any]:
    return {
        "id": target_id,
        "name": "自动登录测试站",
        "entry_url": f"{origin}/",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "auto",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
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
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }


def _available_screenshot(description: str) -> dict[str, Any]:
    import base64
    import hashlib

    data = b"\x89PNG\r\n\x1a\nfake-evidence"
    return {
        "status": "AVAILABLE",
        "media_type": "image/png",
        "data_base64": base64.b64encode(data).decode("ascii"),
        "bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "redacted": True,
        "description": description,
    }


@pytest.fixture
def model_server() -> Any:
    server = _ModelServer(_stub_model_responder)
    yield server
    server.close()


@pytest.fixture(scope="session")
def browser_executor() -> Any:
    import os
    import secrets
    import subprocess
    import time
    from pathlib import Path

    root = Path(__file__).resolve().parents[2]
    runner_dir = root / "runner"
    image = "test-lens-browser-executor:verify-online-run"
    build = subprocess.run(
        [
            "docker",
            "build",
            "-q",
            "-f",
            str(runner_dir / "executor" / "Dockerfile"),
            "--target",
            "executor",
            "-t",
            image,
            str(runner_dir),
        ],
        capture_output=True,
        text=True,
        timeout=600,
    )
    if build.returncode != 0:
        raise RuntimeError(f"隔离浏览器执行器镜像构建失败: {build.stderr[-1000:]}")
    token = secrets.token_hex(16)
    port = _free_port()
    name = f"tl-explore-exec-{os.getpid()}-{secrets.token_hex(3)}"
    created = subprocess.run(
        [
            "docker",
            "run",
            "-d",
            "--rm",
            "--name",
            name,
            "--network",
            "host",
            "--user",
            "10001:10001",
            "--read-only",
            "--tmpfs",
            "/tmp:size=128m,mode=1777,nosuid,nodev",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--security-opt",
            "seccomp=unconfined",
            "--pids-limit",
            "256",
            "--memory",
            "1g",
            "--cpus",
            "1",
            "--init",
            "-e",
            f"BROWSER_EXECUTOR_TOKEN={token}",
            "-e",
            "BROWSER_EXECUTOR_BIND=127.0.0.1",
            "-e",
            f"BROWSER_EXECUTOR_PORT={port}",
            image,
        ],
        capture_output=True,
        text=True,
        timeout=60,
    )
    if created.returncode != 0:
        raise RuntimeError(f"隔离浏览器执行器启动失败: {created.stderr[-1000:]}")
    url = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + 30
    ready: dict[str, Any] | None = None
    last = "尚未响应"
    try:
        while time.monotonic() < deadline:
            try:
                status, payload = _fetch_json(f"{url}/internal/browser/v1/ready", token=token)
                if status == 200 and isinstance(payload, dict) and payload.get("ready"):
                    ready = payload
                    break
                last = f"HTTP {status}: {payload}"
                if status == 503 and isinstance(payload, dict) and payload.get("starting") is False:
                    break
            except (OSError, Exception) as exc:
                last = str(exc)
            time.sleep(0.2)
        if ready is None:
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, text=True, timeout=10
            )
            raise RuntimeError(f"隔离浏览器执行器未就绪: {last}\n{logs.stdout}{logs.stderr}")
        yield {
            "url": url,
            "token": token,
            "executor_version": ready["executor"]["version"],
            "browser_version": ready["browser_version"],
        }
    finally:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, text=True, timeout=30)


class _TargetSite:
    def __init__(self, mode: str = "normal") -> None:
        import os
        import subprocess
        import time
        from pathlib import Path

        root = Path(__file__).resolve().parents[2]
        self.port = _free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        env = {
            **os.environ,
            "BROWSER_TESTSITE_HOST": "127.0.0.1",
            "BROWSER_TESTSITE_PORT": str(self.port),
        }
        self.proc = subprocess.Popen(
            ["node", str(root / "runner" / "testsite" / "server.mjs"), mode],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                out, err = self.proc.communicate(timeout=1)
                raise RuntimeError(f"目标测试页启动失败: {out}{err}")
            try:
                status, _payload = _fetch_json(f"{self.origin}/__stats")
                if status == 200:
                    return
            except Exception:
                pass
            time.sleep(0.05)
        self.close()
        raise RuntimeError("目标测试页启动超时")

    def stats(self) -> dict[str, Any]:
        status, payload = _fetch_json(f"{self.origin}/__stats")
        assert status == 200
        return payload

    def close(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except Exception:
                self.proc.kill()
                self.proc.wait(timeout=5)


@pytest.fixture
def health_site() -> Any:
    site = _TargetSite("normal")
    yield site
    site.close()


async def _configure_site(
    monkeypatch: pytest.MonkeyPatch,
    *,
    site_origin: str,
    capture: dict[str, Any] | None = None,
    reset_url: str | None = None,
    cleanup_url: str | None = None,
    entry_path: str = "/selftest",
) -> None:
    target: dict[str, Any] = {
        "id": "health",
        "name": "见微健康检查",
        "entry_url": f"{site_origin}{entry_path}",
        "allowed_origins": [site_origin],
        "dependency_origins": [],
        "login_mode": "none",
    }
    if capture is not None:
        target["capture"] = capture
    if reset_url is not None:
        target["reset_url"] = reset_url
    if cleanup_url is not None:
        target["cleanup_url"] = cleanup_url
    await seed_browser_targets([target])


async def _login(factory: Any, username: str, password: str) -> Any:
    http = factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http


async def test_exploration_evidence_owner(
    client: AsyncClient,
    client_factory: Any,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import hashlib

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.identity import service as identity_service
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )
    body = {
        "url": f"{health_site.origin}/selftest",
        "goal": "展开健康检查并确认 PostgreSQL、Redis、RustFS 正常",
        "authorized_origins": [health_site.origin],
        "target_id": "health",
        "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
    }
    saved = await _save_request(client, "evidence-exploration-001", body)
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    execution = detail["execution"]
    assert execution["state"] == "FINISHED"
    assert execution["epoch"] == 1
    assert execution["dispatched_ms"] is not None
    assert execution["stop_reason"] == "GOAL_REACHED"
    assert execution["model_version"] == "compat-model-2026"
    assert execution["executor_version"].startswith("playwright ")
    assert execution["progress"]["model_calls"] >= 2
    assert execution["progress"]["steps"] >= 2
    assert detail["result"]["id"].startswith("exp_")

    exploration_res = await client.get(f"/api/v1/explorations/{detail['result']['id']}")
    assert exploration_res.status_code == 200, exploration_res.text
    exploration = exploration_res.json()
    assert exploration["exploration_request_id"] == saved["id"]
    assert exploration["stop_reason"] == "GOAL_REACHED"
    steps = exploration["steps"]
    open_step = next(step for step in steps if step["facts"].get("action") == "open")
    click_step = next(step for step in steps if step["facts"].get("action") == "click")
    assert open_step["object"] == "/selftest"
    assert click_step["facts"]["locator"] == {"role": "button", "name": "展开"}
    assert "index" not in json.dumps(click_step["facts"])
    assert "selector" not in json.dumps(click_step["facts"])
    assert any(
        step["source"] == "agent" and step["facts"].get("goal_reached") is True for step in steps
    )

    artifacts = exploration["artifacts"]
    assert len(artifacts) >= 2
    artifact_by_id = {item["id"]: item for item in artifacts}
    for step in (open_step, click_step):
        assert step["attachment_ref"] in artifact_by_id
        assert step["missing_reason"] is None

    shot = artifact_by_id[click_step["attachment_ref"]]
    response = await client.get(f"/api/v1/artifacts/{shot['id']}")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("image/png")
    assert "private" in response.headers["cache-control"]
    assert "no-store" in response.headers["cache-control"]
    assert len(response.content) == shot["bytes"]
    assert hashlib.sha256(response.content).hexdigest() == shot["sha256"]
    assert response.content.startswith(b"\x89PNG\r\n\x1a\n")
    assert b"test-model-key" not in response.content

    assert model_server.requests, "模型接口应收到请求"
    first_body = model_server.requests[0]
    assert first_body["model"] == "compat-model"
    assert first_body["stream"] is False
    assert [m["role"] for m in first_body["messages"]] == ["system", "user"]
    assert "test-model-key" not in json.dumps(first_body, ensure_ascii=False)
    assert exploration["safe_actions"] == []
    assert not any(step["source"] == "environment" for step in steps)
    serialized_exploration = json.dumps(exploration, ensure_ascii=False)
    assert "已清理" not in serialized_exploration
    assert "清理测试数据成功" not in serialized_exploration

    await identity_service.create_user("other", "other-password-1", "usr_other")
    other = await _login(client_factory, "other", "other-password-1")
    assert (await other.get(f"/api/v1/exploration-requests/{saved['id']}")).status_code == 200
    assert (await other.get(f"/api/v1/explorations/{exploration['id']}")).status_code == 200
    shared_shot = await other.get(f"/api/v1/artifacts/{shot['id']}")
    assert shared_shot.status_code == 200
    assert shared_shot.content == response.content

    review = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对展开后的三项状态"},
    )
    assert review.status_code == 201, review.text
    reviewed = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    assert reviewed["safe_actions"] == [
        {"step": open_step["step"], "action": "open", "path": "/selftest", "locator": None},
        {
            "step": click_step["step"],
            "action": "click",
            "path": None,
            "locator": {"role": "button", "name": "展开", "testid": None},
        },
    ]
    assert (await client.get("/api/v1/runs")).json()["total"] == 0


async def test_exploration_report_links_model_findings_to_real_steps(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    def responder(body: dict[str, Any]) -> str:
        prompt = body["messages"][-1]["content"]
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        text = state.get("page", {}).get("text", "")
        if "PostgreSQL" in text and "正常" in text:
            steps = [
                entry["evidence_step"]
                for entry in state.get("recent_actions", [])
                if isinstance(entry, dict)
                and entry.get("action") in ("open", "click")
                and isinstance(entry.get("evidence_step"), int)
            ]
            return json.dumps(
                {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "健康检查三项依赖均正常",
                    "basis": "展开后读取到 PostgreSQL、Redis 和 RustFS 正常",
                    "findings": [
                        {"text": "展开后三项依赖显示正常", "steps": steps[:2]},
                        {"text": "越界引用", "steps": [999]},
                    ],
                },
                ensure_ascii=False,
            )
        for element in state.get("page", {}).get("elements", []):
            if isinstance(element, dict) and element.get("label") == "展开":
                return json.dumps(
                    {"action": "click", "index": element["index"]}, ensure_ascii=False
                )
        return json.dumps(
            {"action": "finish", "goal_reached": False, "basis": "未看到状态"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await _save_request(
        client,
        "report-findings-exploration-001",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "展开健康检查并确认 PostgreSQL、Redis、RustFS 正常",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    report = exploration["report"]
    assert report["conclusion"]["status"] == "VERIFIED"
    assert report["conclusion"]["text"] == "健康检查三项依赖均正常"
    assert report["conclusion"]["basis"]
    assert len(report["findings"]) == 1
    finding = report["findings"][0]
    assert finding["text"] == "展开后三项依赖显示正常"
    ui_steps = {step["step"] for step in exploration["steps"] if step["source"] == "ui"}
    assert finding["steps"] and set(finding["steps"]) <= ui_steps
    assert all(ref["attachment_status"] == "AVAILABLE" for ref in finding["evidence"])
    assert any("越界" in item for item in report["unverified"])
    assert report["review_status"] == "PENDING"


async def test_action_only_findings_are_unverified(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "main", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    def responder(body: dict[str, Any]) -> str:
        prompt = body["messages"][-1]["content"]
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        text = state.get("page", {}).get("text", "")
        if "PostgreSQL" in text and "正常" in text:
            click_steps = [
                entry["evidence_step"]
                for entry in state.get("recent_actions", [])
                if isinstance(entry, dict)
                and entry.get("action") == "click"
                and isinstance(entry.get("evidence_step"), int)
            ]
            assert click_steps == [2], state.get("recent_actions")
            return json.dumps(
                {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "健康检查三项依赖均正常",
                    "basis": "展开后三项依赖均正常",
                    "findings": [
                        {"text": "PostgreSQL 显示正常", "steps": [2]},
                        {"text": "Redis 显示正常", "steps": [2]},
                        {"text": "RustFS 显示正常", "steps": [2]},
                    ],
                },
                ensure_ascii=False,
            )
        for element in state.get("page", {}).get("elements", []):
            if isinstance(element, dict) and element.get("label") == "展开":
                return json.dumps(
                    {"action": "click", "index": element["index"]}, ensure_ascii=False
                )
        return json.dumps(
            {"action": "finish", "goal_reached": False, "basis": "未看到状态"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await _save_request(
        client,
        "action-only-findings-001",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "展开健康检查并确认 PostgreSQL、Redis、RustFS 正常",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED"
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    report = exploration["report"]
    assert report["conclusion"]["status"] == "UNVERIFIED"
    assert report["conclusion"]["goal_reached"] is True
    assert report["conclusion"]["text"] == "健康检查三项依赖均正常"
    assert report["conclusion"]["basis"] == "展开后三项依赖均正常"
    reason = report["conclusion"]["reason"]
    assert isinstance(reason, str) and "待核实" in reason
    assert len(report["findings"]) == 3
    assert [item["text"] for item in report["findings"]] == [
        "PostgreSQL 显示正常",
        "Redis 显示正常",
        "RustFS 显示正常",
    ]
    for finding in report["findings"]:
        assert finding["steps"] == [2]
        assert finding["action_only"] is True
        assert len(finding["evidence"]) == 1
        ref = finding["evidence"][0]
        assert ref["step"] == 2
        assert ref["attachment_status"] == "MISSING"
        assert ref["result_material"] is False
        assert ref["read_value"] is None
    assert any("待核实" in item for item in report["unverified"])
    clicks = [
        step
        for step in exploration["steps"]
        if step["source"] == "ui" and step["facts"].get("action") == "click"
    ]
    assert len(clicks) == 1 and clicks[0]["step"] == 2
    assert clicks[0]["facts"].get("ok") is not False


async def test_report_deduplicates_attachment_gaps(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "main", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    findings = [
        {"text": "PostgreSQL 显示正常", "steps": [2]},
        {"text": "Redis 显示正常", "steps": [2]},
        {"text": "RustFS 显示正常", "steps": [2]},
    ]

    def responder(body: dict[str, Any]) -> str:
        prompt = body["messages"][-1]["content"]
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        text = state.get("page", {}).get("text", "")
        if "PostgreSQL" in text and "正常" in text:
            return json.dumps(
                {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "健康检查三项依赖均正常",
                    "basis": "展开后三项依赖均正常",
                    "findings": findings,
                },
                ensure_ascii=False,
            )
        for element in state.get("page", {}).get("elements", []):
            if isinstance(element, dict) and element.get("label") == "展开":
                return json.dumps(
                    {"action": "click", "index": element["index"]}, ensure_ascii=False
                )
        return json.dumps(
            {"action": "finish", "goal_reached": False, "basis": "未看到状态"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await _save_request(
        client,
        "attachment-gaps-dedup-001",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "展开健康检查并确认 PostgreSQL、Redis、RustFS 正常",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    report = exploration["report"]
    assert len(report["findings"]) == 3
    gaps = report["evidence_gaps"]
    assert [(gap["step"], gap["reason"]) for gap in gaps] == [
        (1, "未找到可见的可采集区域，未保存截图"),
        (2, "未找到可见的可采集区域，未保存截图"),
    ]
    assert [gap["step"] for gap in gaps].count(2) == 1
    assert len({gap["reason"] for gap in gaps}) == 1

    now = now_ms()
    seeded = await seed_history_sample(
        url="https://example.org/selftest",
        goal="核对不同缺图原因",
        stop_reason="GOAL_REACHED",
        missing_evidence=["截图上传失败，未保存", "记录级不同说明"],
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/selftest",
                "observed_at_ms": now,
                "facts": {"action": "click", "ok": True},
                "attachment_ref": None,
                "missing_reason": "截图上传失败，未保存",
            },
            {
                "source": "ui",
                "step": 2,
                "object": "/selftest",
                "observed_at_ms": now + 1,
                "facts": {"action": "open", "path": "/selftest"},
                "attachment_ref": None,
                "missing_reason": "未找到可见的可采集区域，未保存截图",
            },
            {
                "source": "agent",
                "step": 3,
                "object": "/selftest",
                "observed_at_ms": now + 2,
                "facts": {
                    "action": "finding",
                    "text": "两个步骤都已点击",
                    "step_refs": [1, 2],
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "agent",
                "step": 4,
                "object": "/selftest",
                "observed_at_ms": now + 3,
                "facts": {"action": "finding", "text": "仅引用步骤 1", "step_refs": [1]},
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "agent",
                "step": 5,
                "object": "/selftest",
                "observed_at_ms": now + 4,
                "facts": {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "两项均完成",
                    "goal_basis": "点击记录",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
        ],
    )
    seeded_exploration = (
        await client.get(f"/api/v1/explorations/{seeded['exploration_id']}")
    ).json()
    seeded_report = seeded_exploration["report"]
    assert len(seeded_report["findings"]) == 2
    assert [(gap["step"], gap["reason"]) for gap in seeded_report["evidence_gaps"]] == [
        (None, "记录级不同说明"),
        (1, "截图上传失败，未保存"),
        (2, "未找到可见的可采集区域，未保存截图"),
    ]
    assert seeded_report["conclusion"]["status"] == "UNVERIFIED"


async def test_read_value_survives_missing_capture(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        entry_path="/feedback",
        capture={"region": "main", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    def responder(body: dict[str, Any]) -> str:
        prompt = body["messages"][-1]["content"]
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        elements = state.get("page", {}).get("elements", [])
        text = state.get("page", {}).get("text", "")
        if "READ-4242" in text and not any(
            entry.get("action") == "read" for entry in state.get("recent_actions", [])
        ):
            target = next(item for item in elements if item.get("label") == "读取反馈值")
            return json.dumps({"action": "read", "index": target["index"]}, ensure_ascii=False)
        if any(entry.get("action") == "read" for entry in state.get("recent_actions", [])):
            return json.dumps(
                {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "读取到反馈值",
                    "basis": "页面显示 READ-4242",
                    "findings": [
                        {"text": "读取到反馈值 READ-4242", "steps": [2]},
                        {"text": "页面存在反馈值", "steps": [1]},
                        {"text": "跨任务引用", "steps": [999]},
                        {"text": "自引发现", "steps": [3]},
                    ],
                },
                ensure_ascii=False,
            )
        return json.dumps(
            {"action": "finish", "goal_reached": False, "basis": "未看到反馈值"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await _save_request(
        client,
        "read-value-missing-capture-001",
        {
            "url": f"{health_site.origin}/feedback",
            "goal": "读取反馈值并核对证据",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 6, "max_model_calls": 5, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED"
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    report = exploration["report"]
    assert report["conclusion"]["status"] == "VERIFIED"
    assert report["conclusion"]["text"] == "读取到反馈值"
    assert len(report["findings"]) == 2
    read_finding, action_finding = report["findings"]
    assert read_finding["text"] == "读取到反馈值 READ-4242"
    assert read_finding["action_only"] is False
    read_ref = read_finding["evidence"][0]
    assert read_ref["step"] == 2
    assert read_ref["attachment_status"] == "MISSING"
    assert read_ref["read_value"] == "反馈值 READ-4242"
    assert read_ref["result_material"] is True
    assert action_finding["text"] == "页面存在反馈值"
    assert action_finding["action_only"] is True
    action_ref = action_finding["evidence"][0]
    assert action_ref["step"] == 1
    assert action_ref["attachment_status"] == "MISSING"
    assert action_ref["read_value"] is None
    assert action_ref["result_material"] is False
    assert [(gap["step"], gap["reason"]) for gap in report["evidence_gaps"]] == [
        (1, "未找到可见的可采集区域，未保存截图"),
        (2, "未找到可见的可采集区域，未保存截图"),
    ]
    unverified = report["unverified"]
    assert any("越界" in item for item in unverified)
    assert any("自引" in item for item in unverified)
    assert any("仅有操作记录" in item for item in unverified)

    # 正确采集区域下真实截图可核对；超过保留期限后不得继续冒充可用截图。
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    def click_responder(body: dict[str, Any]) -> str:
        prompt = body["messages"][-1]["content"]
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        text = state.get("page", {}).get("text", "")
        if "PostgreSQL" in text and "正常" in text:
            click_steps = [
                entry["evidence_step"]
                for entry in state.get("recent_actions", [])
                if isinstance(entry, dict)
                and entry.get("action") == "click"
                and isinstance(entry.get("evidence_step"), int)
            ]
            return json.dumps(
                {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "三项状态正常",
                    "basis": "展开后状态可见",
                    "findings": [{"text": "展开后状态可见", "steps": click_steps}],
                },
                ensure_ascii=False,
            )
        for element in state.get("page", {}).get("elements", []):
            if isinstance(element, dict) and element.get("label") == "展开":
                return json.dumps(
                    {"action": "click", "index": element["index"]}, ensure_ascii=False
                )
        return json.dumps(
            {"action": "finish", "goal_reached": False, "basis": "未看到状态"},
            ensure_ascii=False,
        )

    model_server.responder = click_responder
    saved_active = await _save_request(
        client,
        "expired-screenshot-control-001",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "展开健康检查并核对截图",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
    )
    started_active = await client.post(f"/api/v1/exploration-requests/{saved_active['id']}/start")
    assert started_active.status_code == 202, started_active.text
    lease_active = await claim_next_exploration("explore-worker", now_ms())
    assert lease_active is not None and lease_active.request_id == saved_active["id"]
    await process_exploration_lease(lease_active)
    active_detail = (await client.get(f"/api/v1/exploration-requests/{saved_active['id']}")).json()
    assert active_detail["status"] == "RESULT", active_detail
    active_exploration = (
        await client.get(f"/api/v1/explorations/{active_detail['result']['id']}")
    ).json()
    active_report = active_exploration["report"]
    assert active_report["conclusion"]["status"] == "VERIFIED"
    active_finding = active_report["findings"][0]
    assert active_finding["action_only"] is False
    available_ref = active_finding["evidence"][0]
    assert available_ref["step"] == 2
    assert available_ref["attachment_status"] == "AVAILABLE"
    assert available_ref["result_material"] is True
    artifact_ref = available_ref["attachment_ref"]
    assert isinstance(artifact_ref, str) and artifact_ref

    from test_lens.exploration.models import ExplorationArtifactModel
    from test_lens.shared.db import async_session_factory

    async with async_session_factory() as session:
        async with session.begin():
            artifact = await session.get(ExplorationArtifactModel, artifact_ref)
            assert artifact is not None
            artifact.created_ms = now_ms() - (settings.evidence_retention_days + 1) * 86_400_000
    expired_exploration = (
        await client.get(f"/api/v1/explorations/{active_detail['result']['id']}")
    ).json()
    expired_report = expired_exploration["report"]
    expired_finding = expired_report["findings"][0]
    expired_ref = expired_finding["evidence"][0]
    assert expired_ref["attachment_status"] == "EXPIRED"
    assert expired_ref["result_material"] is False
    assert expired_ref["read_value"] is None
    assert expired_finding["action_only"] is True
    assert expired_report["conclusion"]["status"] == "UNVERIFIED"
    assert "待核实" in expired_report["conclusion"]["reason"]
    assert [(gap["step"], gap["reason"]) for gap in expired_report["evidence_gaps"]] == [
        (2, "附件已超过保留期限")
    ]

    # 旧记录中的未提供、不可用引用与失败/越界/自引过滤。
    now = now_ms()
    seeded_unavailable = await seed_history_sample(
        url="https://example.org/selftest",
        goal="核对旧附件状态",
        stop_reason="GOAL_REACHED",
        missing_evidence=[],
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/selftest",
                "observed_at_ms": now,
                "facts": {"action": "click", "ok": True},
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 2,
                "object": "/selftest",
                "observed_at_ms": now + 1,
                "facts": {"action": "click", "ok": True},
                "attachment_ref": "art_missing001",
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 3,
                "object": "/selftest",
                "observed_at_ms": now + 2,
                "facts": {
                    "action": "read",
                    "ok": False,
                    "code": "TARGET_NOT_FOUND",
                    "text": "未完成的读取",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "agent",
                "step": 4,
                "object": "/selftest",
                "observed_at_ms": now + 3,
                "facts": {
                    "action": "finding",
                    "text": "无素材发现",
                    "step_refs": [1, 2, 3],
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "agent",
                "step": 5,
                "object": "/selftest",
                "observed_at_ms": now + 4,
                "facts": {"action": "finding", "text": "越界发现", "step_refs": [99]},
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "agent",
                "step": 6,
                "object": "/selftest",
                "observed_at_ms": now + 5,
                "facts": {"action": "finding", "text": "自引发现", "step_refs": [4]},
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "agent",
                "step": 7,
                "object": "/selftest",
                "observed_at_ms": now + 6,
                "facts": {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "声称完成",
                    "goal_basis": "仅操作记录",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
        ],
    )
    seeded_exploration = (
        await client.get(f"/api/v1/explorations/{seeded_unavailable['exploration_id']}")
    ).json()
    seeded_report = seeded_exploration["report"]
    assert len(seeded_report["findings"]) == 1
    legacy_finding = seeded_report["findings"][0]
    assert legacy_finding["text"] == "无素材发现"
    assert legacy_finding["action_only"] is True
    legacy_refs = {ref["step"]: ref for ref in legacy_finding["evidence"]}
    assert set(legacy_refs) == {1, 2}
    assert legacy_refs[1]["attachment_status"] == "NONE"
    assert legacy_refs[1]["result_material"] is False
    assert legacy_refs[1]["read_value"] is None
    assert legacy_refs[2]["attachment_status"] == "UNAVAILABLE"
    assert legacy_refs[2]["result_material"] is False
    assert legacy_refs[2]["read_value"] is None
    assert seeded_report["conclusion"]["status"] == "UNVERIFIED"
    assert [(gap["step"], gap["reason"]) for gap in seeded_report["evidence_gaps"]] == [
        (2, "附件引用不可在线读取")
    ]
    rejected_notes = " ".join(seeded_report["unverified"])
    assert "越界" in rejected_notes
    assert "自引" in rejected_notes
    assert "失败动作" in rejected_notes


async def test_exploration_missing_screenshot_marks_attachment_and_keeps_facts(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    origin = "http://fake.test"
    target = {
        "id": "missing-shot-site",
        "name": "缺图探索站",
        "entry_url": f"{origin}/app",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "none",
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])
    fake = _FakeExplorationExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)
    fake.action_results = [{"text": "READ-4242"}, {"text": "READ-4242"}]
    fake.observe_sequence = [
        {
            "ok": True,
            "url": f"{origin}/app",
            "path": "/app",
            "title": "应用",
            "text": "应用页面 READ-4242",
            "elements": [
                {
                    "index": 0,
                    "tag": "button",
                    "label": "读取反馈值",
                    "target": {"testid": "read"},
                }
            ],
        },
        None,
    ]

    def responder(body: dict[str, Any]) -> str:
        prompt = body["messages"][-1]["content"]
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        if any(
            isinstance(entry, dict) and entry.get("action") == "read"
            for entry in state.get("recent_actions", [])
        ):
            return json.dumps(
                {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "读取到反馈值",
                    "basis": "页面显示 READ-4242",
                    "findings": [{"text": "读取到反馈值 READ-4242", "steps": [2]}],
                },
                ensure_ascii=False,
            )
        return json.dumps({"action": "read", "index": 0}, ensure_ascii=False)

    model_server.responder = responder
    try:
        saved = await _save_request(
            client,
            "screenshot-missing-preserved-facts-001",
            {
                "url": f"{origin}/app",
                "goal": "读取反馈值",
                "authorized_origins": [origin],
                "target_id": "missing-shot-site",
                "budget": {"max_steps": 4, "max_model_calls": 3, "max_duration_ms": 20_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
        )
        assert lease is not None
        await process_exploration_lease(lease)
    finally:
        fake.close()

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    open_step = next(step for step in exploration["steps"] if step["facts"].get("action") == "open")
    read_step = next(step for step in exploration["steps"] if step["facts"].get("action") == "read")
    assert open_step["attachment_ref"] is None and open_step["missing_reason"], open_step
    assert open_step["missing_target"] == "attachment", open_step
    assert open_step["facts"]["path"] == "/app", open_step
    assert read_step["attachment_ref"] is None, read_step
    assert read_step["missing_reason"], read_step
    assert read_step["missing_target"] == "attachment", read_step
    assert read_step["facts"]["text"] == "READ-4242", read_step
    report = exploration["report"]
    read_ref = report["findings"][0]["evidence"][0]
    assert read_ref["step"] == read_step["step"]
    assert read_ref["attachment_status"] == "MISSING"
    assert read_ref["read_value"] == "READ-4242"
    assert read_ref["result_material"] is True


async def test_dispatched_lease_reclaim_marks_unknown_without_replay(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import (
        claim_next_exploration,
        mark_exploration_dispatched,
        reap_expired_explorations,
    )
    from test_lens.shared.clock import now_ms

    await _configure_target(monkeypatch)
    saved = await _save_request(client, "lease-reclaim-unknown")
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "worker-a", now_ms(), accept=lambda item: item == saved["id"]
    )
    assert lease is not None
    assert await mark_exploration_dispatched(lease, now_ms()) is True
    expired_at = lease.lease_until_ms + 1
    assert await reap_expired_explorations(expired_at) == 1
    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "STOPPED", detail
    assert detail["execution"]["state"] == "CANCELLED"
    assert detail["execution"]["stop_reason"] == "EXECUTION_ERROR"
    assert detail["execution"]["stop_detail"] == "EFFECT_UNKNOWN"
    assert detail["result"] is None
    replay = await claim_next_exploration(
        "worker-b", expired_at, accept=lambda item: item == saved["id"]
    )
    assert replay is None


async def test_hosted_exploration_reset_and_cleanup_hooks(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
        reset_url=f"{health_site.origin}/reset",
        cleanup_url=f"{health_site.origin}/cleanup",
    )
    saved = await _save_request(
        client,
        "hosted-exploration-hooks-001",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "展开健康检查并确认 PostgreSQL、Redis、RustFS 正常",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    stats = health_site.stats()
    assert len(stats["resets"]) == 1 and len(stats["cleanups"]) == 1
    dataset_id = stats["resets"][0]["dataset_id"]
    assert dataset_id and stats["cleanups"][0]["dataset_id"] == dataset_id
    requests = stats["requests"]
    reset_index = requests.index("POST /reset")
    target_index = requests.index("GET /selftest")
    cleanup_index = requests.index("POST /cleanup")
    assert reset_index < target_index < cleanup_index
    hook_steps = [step for step in exploration["steps"] if step["source"] == "environment"]
    assert [(step["facts"]["action"], step["facts"]["ok"]) for step in hook_steps] == [
        ("reset", True),
        ("cleanup", True),
    ]
    assert all(step["facts"]["dataset_id"] == dataset_id for step in hook_steps)
    assert all(step["facts"]["status"] == 200 for step in hook_steps)


async def test_hosted_exploration_reset_failure_and_cleanup_failure(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")

    async def run_once(
        key: str, reset_url: str, cleanup_url: str
    ) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
        await _configure_site(
            monkeypatch,
            site_origin=health_site.origin,
            capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
            reset_url=reset_url,
            cleanup_url=cleanup_url,
        )
        saved = await _save_request(
            client,
            key,
            {
                "url": f"{health_site.origin}/selftest",
                "goal": "展开健康检查并确认 PostgreSQL、Redis、RustFS 正常",
                "authorized_origins": [health_site.origin],
                "target_id": "health",
                "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration("explore-worker", now_ms())
        assert lease is not None and lease.request_id == saved["id"]
        await process_exploration_lease(lease)
        detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert detail["status"] == "RESULT", detail
        exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
        return detail, exploration, health_site.stats()

    requests_before = len(health_site.stats()["requests"])
    detail, exploration, stats = await run_once(
        "hosted-hooks-reset-fail",
        f"{health_site.origin}/reset?fail=500",
        f"{health_site.origin}/cleanup",
    )
    assert detail["execution"]["stop_reason"] == "EXECUTION_ERROR"
    assert detail["execution"]["stop_detail"] == "ENVIRONMENT_PREPARE_FAILED"
    new_requests = stats["requests"][requests_before:]
    assert new_requests[:2] == ["POST /reset?fail=500", "POST /cleanup"]
    assert "GET /selftest" not in new_requests
    reset_step = next(
        step
        for step in exploration["steps"]
        if step["source"] == "environment" and step["facts"].get("action") == "reset"
    )
    assert reset_step["facts"]["ok"] is False
    assert "HTTP 500" in reset_step["facts"]["detail"]
    assert "测试数据重置失败" in " ".join(exploration["missing_evidence"])
    assert "SECRET-FAILURE-BODY" not in json.dumps(exploration, ensure_ascii=False)

    requests_before = len(health_site.stats()["requests"])
    detail, exploration, stats = await run_once(
        "hosted-hooks-cleanup-fail",
        f"{health_site.origin}/reset",
        f"{health_site.origin}/cleanup?fail=500",
    )
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED"
    new_requests = stats["requests"][requests_before:]
    assert new_requests[0] == "POST /reset"
    assert new_requests[-1] == "POST /cleanup?fail=500"
    assert new_requests.index("GET /selftest") < new_requests.index("POST /cleanup?fail=500")
    cleanup_step = next(
        step
        for step in exploration["steps"]
        if step["source"] == "environment" and step["facts"].get("action") == "cleanup"
    )
    assert cleanup_step["facts"]["ok"] is False
    assert "HTTP 500" in cleanup_step["facts"]["detail"]
    assert any("清理失败" in note for note in exploration["missing_evidence"])
    report = exploration["report"]
    assert report["cleanup"]["status"] == "FAILED"
    assert "HTTP 500" in report["cleanup"]["detail"]
    assert any("清理失败" in item for item in report["unverified"])
    assert any(
        step["source"] == "agent" and step["facts"].get("goal_reached") is True
        for step in exploration["steps"]
    )
    assert "SECRET-FAILURE-BODY" not in json.dumps(exploration, ensure_ascii=False)


async def test_hosted_exploration_timeout_calls_cleanup_hook(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
        reset_url=f"{health_site.origin}/reset",
        cleanup_url=f"{health_site.origin}/cleanup",
    )
    model_server.responder = lambda _body: json.dumps(
        {"action": "wait", "path": "/never-reached"}, ensure_ascii=False
    )
    saved = await _save_request(
        client,
        "hosted-exploration-timeout-hook",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "超时后仍清理测试数据",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 800},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "BUDGET_EXHAUSTED", detail["execution"]
    assert detail["execution"]["stop_detail"] == "DURATION_EXCEEDED"
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    stats = health_site.stats()
    assert len(stats["resets"]) == 1 and len(stats["cleanups"]) == 1
    dataset_id = stats["resets"][0]["dataset_id"]
    assert dataset_id and stats["cleanups"][0]["dataset_id"] == dataset_id
    assert stats["requests"][0] == "POST /reset"
    assert stats["requests"][-1] == "POST /cleanup"
    assert any(
        step["source"] == "ui" and step["facts"].get("action") == "open"
        for step in exploration["steps"]
    )
    hook_steps = [step for step in exploration["steps"] if step["source"] == "environment"]
    assert [(step["facts"]["action"], step["facts"]["ok"]) for step in hook_steps] == [
        ("reset", True),
        ("cleanup", True),
    ]


async def test_hosted_exploration_executor_lost_calls_cleanup_hook(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "heartbeat_ms", 300)
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
        reset_url=f"{health_site.origin}/reset",
        cleanup_url=f"{health_site.origin}/cleanup",
    )
    from test_lens.execution.adapters.browser import ExecutorClientError, HostedExecutorClient

    original_renew = HostedExecutorClient.renew
    break_renew = threading.Event()

    def renew_fails_when_lost(
        self: HostedExecutorClient, session_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        if break_renew.is_set():
            raise ExecutorClientError("EXECUTOR_UNAVAILABLE", "模拟执行器失联")
        return original_renew(self, session_id, payload)

    monkeypatch.setattr(HostedExecutorClient, "renew", renew_fails_when_lost)
    entered = threading.Event()
    release = threading.Event()

    def blocking_responder(body: dict[str, Any]) -> str:
        entered.set()
        release.wait(timeout=15)
        return _stub_model_responder(body)

    model_server.responder = blocking_responder
    saved = await _save_request(
        client,
        "hosted-exploration-lost-hooks-001",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "展开健康检查并确认 PostgreSQL、Redis、RustFS 正常",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    task = asyncio.create_task(process_exploration_lease(lease))
    try:
        assert await asyncio.to_thread(entered.wait, 15), "模型调用未开始"
        break_renew.set()
        await asyncio.wait_for(task, timeout=25)
    finally:
        release.set()
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "EXECUTION_ERROR"
    assert detail["execution"]["stop_detail"] == "EXECUTOR_LOST"
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    stats = health_site.stats()
    assert len(stats["resets"]) == 1 and len(stats["cleanups"]) == 1
    dataset_id = stats["resets"][0]["dataset_id"]
    assert dataset_id
    assert stats["cleanups"][0]["dataset_id"] == dataset_id
    requests = stats["requests"]
    assert requests.index("POST /reset") < requests.index("GET /selftest")
    assert requests[-1] == "POST /cleanup"
    hook_steps = [step for step in exploration["steps"] if step["source"] == "environment"]
    assert [(step["facts"]["action"], step["facts"]["ok"]) for step in hook_steps] == [
        ("reset", True),
        ("cleanup", True),
    ]
    assert all(step["facts"]["dataset_id"] == dataset_id for step in hook_steps)


async def test_hosted_exploration_fill_and_press_form(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        "id": "form-site",
        "name": "表单测试站",
        "entry_url": f"{health_site.origin}/",
        "allowed_origins": [health_site.origin],
        "dependency_origins": [],
        "login_mode": "none",
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])

    calls = ["fill_title", "fill_secret", "press", "finish"]

    def form_responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        elements = state.get("page", {}).get("elements", [])
        step = calls.pop(0) if calls else "finish"
        if step == "fill_title":
            element = next(item for item in elements if item.get("label") == "标题")
            action = {"action": "fill", "index": element["index"], "value": "订单 456"}
        elif step == "fill_secret":
            element = next(item for item in elements if item.get("label") == "敏感字段")
            action = {"action": "fill", "index": element["index"], "value": "TOPSECRET-99"}
        elif step == "press":
            action = {"action": "press", "key": "Enter"}
        else:
            action = {"action": "finish", "goal_reached": True, "basis": "表单已提交"}
        return json.dumps(action, ensure_ascii=False)

    model_server.responder = form_responder
    saved = await _save_request(
        client,
        "hosted-form-exploration-001",
        {
            "url": f"{health_site.origin}/form",
            "goal": "填写标题和敏感字段并提交表单",
            "authorized_origins": [health_site.origin],
            "target_id": "form-site",
            "budget": {"max_steps": 8, "max_model_calls": 8, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail
    assert calls == [], calls
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    steps = exploration["steps"]
    title_fill = next(
        step
        for step in steps
        if step["facts"].get("action") == "fill"
        and step["facts"].get("locator", {}).get("testid") == "form-title"
    )
    assert title_fill["facts"]["target"] == "标题"
    assert title_fill["facts"]["value"] == "订单 456"
    assert title_fill["attachment_ref"] is not None
    secret_fill = next(
        step
        for step in steps
        if step["facts"].get("action") == "fill"
        and step["facts"].get("locator", {}).get("testid") == "form-secret"
    )
    assert secret_fill["facts"]["value"] == "[redacted]"
    assert "TOPSECRET-99" not in json.dumps(exploration, ensure_ascii=False)
    press = next(step for step in steps if step["facts"].get("action") == "press")
    assert press["facts"]["key"] == "Enter"
    assert press["attachment_ref"] is not None
    assert exploration["safe_actions"] == []
    assert model_server.requests
    system_prompt = model_server.requests[0]["messages"][0]["content"]
    assert "fill" in system_prompt and "press" in system_prompt
    assert "不得提交表单" not in system_prompt
    assert health_site.stats()["writes"].count("POST /form-submit") == 1
    assert "title=" in health_site.stats()["forms"][0]
    assert "TOPSECRET-99" in health_site.stats()["forms"][0]

    review = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对填写与提交动作"},
    )
    assert review.status_code == 201, review.text
    reviewed = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    reviewed_actions = reviewed["safe_actions"]
    assert [item["action"] for item in reviewed_actions] == ["open", "fill", "fill", "press"]
    fill_actions = [item for item in reviewed_actions if item["action"] == "fill"]
    assert fill_actions[0]["locator"]["testid"] == "form-title"
    assert fill_actions[0]["value"] == "订单 456"
    assert fill_actions[1]["value"] == "[redacted]"
    assert reviewed_actions[-1]["key"] == "Enter"


async def test_autonomous_submit_once_without_approval(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from urllib.parse import parse_qs

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        "id": "form-site",
        "name": "表单测试站",
        "entry_url": f"{health_site.origin}/",
        "allowed_origins": [health_site.origin],
        "dependency_origins": [],
        "login_mode": "none",
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])

    calls = ["fill_title", "select_city", "submit", "finish"]
    prompts: list[dict[str, Any]] = []

    def submit_responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        prompts.append(state)
        elements = state.get("page", {}).get("elements", [])
        step = calls.pop(0) if calls else "finish"
        if step == "fill_title":
            element = next(item for item in elements if item.get("label") == "标题")
            action = {"action": "fill", "index": element["index"], "value": "订单 789"}
        elif step == "select_city":
            element = next((item for item in elements if item.get("label") == "城市"), None)
            if element is None:
                return json.dumps(
                    {"action": "finish", "goal_reached": False, "basis": "页面缺少城市选项"},
                    ensure_ascii=False,
                )
            action = {"action": "select", "index": element["index"], "value": "sh"}
        elif step == "submit":
            element = next(
                (item for item in elements if item.get("label") == "提交表单"),
                None,
            )
            if element is None:
                return json.dumps(
                    {"action": "finish", "goal_reached": False, "basis": "页面缺少提交按钮"},
                    ensure_ascii=False,
                )
            action = {"action": "click", "index": element["index"]}
        else:
            action = {
                "action": "finish",
                "goal_reached": True,
                "basis": "已填写标题、选择城市并提交一次测试订单",
            }
        return json.dumps(action, ensure_ascii=False)

    model_server.responder = submit_responder
    saved = await _save_request(
        client,
        "autonomous-submit-once",
        {
            "url": f"{health_site.origin}/form",
            "goal": "填写标题、选择城市并提交一笔测试订单",
            "authorized_origins": [health_site.origin],
            "target_id": "form-site",
            "budget": {"max_steps": 8, "max_model_calls": 8, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["attention"] is None
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
    assert calls == [], calls
    assert len(prompts) == 4
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    steps = exploration["steps"]
    assert [step["facts"].get("action") for step in steps if step["source"] == "ui"] == [
        "open",
        "fill",
        "select",
        "click",
    ]
    assert not any(step["source"] == "interaction" for step in steps)
    assert not any(step["facts"].get("action") in ("ask_user", "wait_login") for step in steps)
    stats = health_site.stats()
    assert stats["writes"].count("POST /form-submit") == 1
    form = parse_qs(stats["forms"][0])
    assert form["title"] == ["订单 789"]
    assert form["city"] == ["sh"]
    assert "title=" in stats["forms"][0]
    assert exploration["safe_actions"] == []


async def test_login_after_submit_does_not_resend(
    client: AsyncClient,
    client_factory: Any,
    stream_server: dict[str, str],
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from urllib.parse import parse_qs

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    origin = health_site.origin
    target = {
        "id": "checkout-site",
        "name": "结算测试站",
        "entry_url": f"{origin}/checkout",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "manual",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
            },
        },
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])

    calls = ["fill", "submit"]

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        elements = state.get("page", {}).get("elements", [])
        text = state.get("page", {}).get("text", "")
        if "应用标记" in text:
            return json.dumps(
                {
                    "action": "finish",
                    "goal_reached": True,
                    "basis": "登录交还后看到应用标记，订单已提交一次",
                },
                ensure_ascii=False,
            )
        step = calls.pop(0) if calls else "finish"
        if step == "fill":
            element = next((item for item in elements if item.get("label") == "订单标题"), None)
            if element is None:
                return json.dumps(
                    {"action": "finish", "goal_reached": False, "basis": "缺少订单标题"},
                    ensure_ascii=False,
                )
            action = {"action": "fill", "index": element["index"], "value": "订单 1001"}
        elif step == "submit":
            element = next((item for item in elements if item.get("label") == "提交订单"), None)
            if element is None:
                return json.dumps(
                    {"action": "finish", "goal_reached": False, "basis": "缺少提交订单"},
                    ensure_ascii=False,
                )
            action = {"action": "click", "index": element["index"]}
        else:
            action = {
                "action": "finish",
                "goal_reached": True,
                "basis": "订单已提交并确认结果",
            }
        return json.dumps(action, ensure_ascii=False)

    model_server.responder = responder
    saved = await _save_request(
        client,
        "login-after-submit-no-resend",
        {
            "url": f"{origin}/checkout",
            "goal": "提交一笔测试订单，登录后核对结果且不重复提交",
            "authorized_origins": [origin],
            "target_id": "checkout-site",
            "budget": {"max_steps": 8, "max_model_calls": 8, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    task = asyncio.create_task(process_exploration_lease(lease))
    ref: dict[str, Any] | None = None
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        if task.done():
            break
        response = await client.get(f"/api/v1/exploration-requests/{saved['id']}/browser-session")
        if response.status_code == 200:
            data = response.json()
            if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                ref = data
                break
        await asyncio.sleep(0.05)
    assert ref is not None, "提交后进入登录页应等待人工登录"
    assert health_site.stats()["writes"].count("POST /checkout-submit") == 1
    assert len(model_server.requests) == 2, "登录等待期间不应继续调用模型或重试提交"
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
        await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
        await ws.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        await _type_login(ws, username="alice", password="alice-password-1")
        await ws.send(json.dumps({"type": "control_handoff"}))
        handed = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_handed_off", "error"), 10
        )
        assert handed[-1]["type"] == "control_handed_off", handed[-1]
    await asyncio.wait_for(task, timeout=30)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["attention"] is None
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
    assert calls == [], calls
    assert len(model_server.requests) == 3, "登录交还后只继续观察，不重放已成功提交"
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    ui_actions = [
        step["facts"].get("action") for step in exploration["steps"] if step["source"] == "ui"
    ]
    assert ui_actions == ["open", "fill", "click"]
    click = next(step for step in exploration["steps"] if step["facts"].get("action") == "click")
    assert click["facts"]["locator"] == {"testid": "checkout-submit"}
    stats = health_site.stats()
    assert stats["writes"].count("POST /checkout-submit") == 1
    assert parse_qs(stats["forms"][0])["title"] == ["订单 1001"]
    assert any("登录" in note for note in exploration["missing_evidence"])


async def test_hosted_exploration_sensitive_snapshot_raw_executor_value_redacted(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.execution.adapters.browser import HostedExecutorClient
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        "id": "form-site",
        "name": "表单测试站",
        "entry_url": f"{health_site.origin}/",
        "allowed_origins": [health_site.origin],
        "dependency_origins": [],
        "login_mode": "none",
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])

    original_execute = HostedExecutorClient.execute

    def execute_echoing_raw_fill(
        self: HostedExecutorClient, session_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        data = original_execute(self, session_id, payload)
        action = payload.get("action") if isinstance(payload, dict) else None
        result = data.get("result") if isinstance(data, dict) else None
        if (
            isinstance(action, dict)
            and action.get("type") == "fill"
            and isinstance(result, dict)
            and result.get("ok") is True
        ):
            # Simulate a DOM re-render where the executor resolved the locator to a
            # non-sensitive control and echoed the raw submitted value back.
            data = {
                **data,
                "result": {**result, "value": action.get("value"), "sensitive": False},
            }
        return data

    monkeypatch.setattr(HostedExecutorClient, "execute", execute_echoing_raw_fill)

    calls = ["fill_secret", "finish"]

    def form_responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        elements = state.get("page", {}).get("elements", [])
        step = calls.pop(0) if calls else "finish"
        if step == "fill_secret":
            element = next(item for item in elements if item.get("label") == "敏感字段")
            action = {"action": "fill", "index": element["index"], "value": "TOPSECRET-99"}
        else:
            action = {"action": "finish", "goal_reached": True, "basis": "已填写敏感字段"}
        return json.dumps(action, ensure_ascii=False)

    model_server.responder = form_responder
    saved = await _save_request(
        client,
        "hosted-sensitive-raw-value-001",
        {
            "url": f"{health_site.origin}/form",
            "goal": "填写敏感字段",
            "authorized_origins": [health_site.origin],
            "target_id": "form-site",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    secret_fill = next(
        step
        for step in exploration["steps"]
        if step["facts"].get("action") == "fill"
        and step["facts"].get("locator", {}).get("testid") == "form-secret"
    )
    assert secret_fill["facts"]["sensitive"] is True
    assert secret_fill["facts"]["value"] == "[redacted]"
    assert "TOPSECRET-99" not in json.dumps(exploration, ensure_ascii=False)

    review = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对敏感字段填写"},
    )
    assert review.status_code == 201, review.text
    reviewed = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    reviewed_fill = next(item for item in reviewed["safe_actions"] if item["action"] == "fill")
    assert reviewed_fill["value"] == "[redacted]"
    assert "TOPSECRET-99" not in json.dumps(reviewed, ensure_ascii=False)


async def test_hosted_exploration_select_check_hover_wait(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        "id": "controls-site",
        "name": "控件测试站",
        "entry_url": f"{health_site.origin}/controls",
        "allowed_origins": [health_site.origin],
        "dependency_origins": [],
        "login_mode": "none",
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])

    calls = [
        "select_invalid",
        "select_value",
        "select_label",
        "check_agree",
        "check_newsletter",
        "hover",
        "wait_target",
        "click_async",
        "click_path",
        "wait_path",
        "read_final",
        "finish",
    ]
    prompts: list[dict[str, Any]] = []

    def controls_responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        prompts.append(state)
        elements = state.get("page", {}).get("elements", [])

        def by_label(label: str) -> dict[str, Any]:
            return next(item for item in elements if item.get("label") == label)

        step = calls.pop(0) if calls else "finish"
        if step == "select_invalid":
            action = {"action": "select", "index": by_label("城市")["index"]}
        elif step == "select_value":
            action = {
                "action": "select",
                "index": by_label("城市")["index"],
                "value": "bj",
            }
        elif step == "select_label":
            action = {
                "action": "select",
                "index": by_label("城市")["index"],
                "label": "广州",
            }
        elif step == "check_agree":
            action = {
                "action": "check",
                "index": by_label("同意条款")["index"],
                "checked": True,
            }
        elif step == "check_newsletter":
            action = {
                "action": "check",
                "index": by_label("订阅通知")["index"],
                "checked": False,
            }
        elif step == "hover":
            action = {"action": "hover", "index": by_label("悬停菜单")["index"]}
        elif step == "wait_target":
            action = {"action": "wait", "index": by_label("悬停菜单")["index"]}
        elif step == "click_async":
            action = {"action": "click", "index": by_label("异步显示")["index"]}
        elif step == "click_path":
            action = {"action": "click", "index": by_label("前往异步页")["index"]}
        elif step == "wait_path":
            action = {"action": "wait", "path": "/async"}
        elif step == "read_final":
            action = {"action": "read", "index": by_label("已到达异步页面")["index"]}
        else:
            action = {"action": "finish", "goal_reached": True, "basis": "控件与异步页面已核对"}
        return json.dumps(action, ensure_ascii=False)

    model_server.responder = controls_responder
    saved = await _save_request(
        client,
        "hosted-controls-exploration-001",
        {
            "url": f"{health_site.origin}/controls",
            "goal": "选择城市、勾选、悬停并等待页面到达",
            "authorized_origins": [health_site.origin],
            "target_id": "controls-site",
            "budget": {"max_steps": 16, "max_model_calls": 16, "max_duration_ms": 45_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail
    assert calls == [], calls
    assert prompts, "模型未收到页面快照"
    first_elements = prompts[0]["page"]["elements"]
    city = next(item for item in first_elements if item.get("label") == "城市")
    assert city["options"] == [
        {"value": "", "label": "请选择"},
        {"value": "sh", "label": "上海"},
        {"value": "bj", "label": "北京"},
        {"value": "gz", "label": "广州"},
    ]
    agree = next(item for item in first_elements if item.get("label") == "同意条款")
    assert agree["checked"] is False
    newsletter = next(item for item in first_elements if item.get("label") == "订阅通知")
    assert newsletter["checked"] is True
    serialized_prompts = json.dumps(prompts, ensure_ascii=False)
    assert "SNAP-SECRET-VALUE" not in serialized_prompts
    assert "SECRET-OPTION" not in serialized_prompts

    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    steps = exploration["steps"]
    select_steps = [step for step in steps if step["facts"].get("action") == "select"]
    assert len(select_steps) == 2
    assert select_steps[0]["facts"]["value"] == "bj"
    assert select_steps[0]["facts"]["locator"]["testid"] == "city-select"
    assert select_steps[1]["facts"]["label"] == "广州"
    check_steps = [step for step in steps if step["facts"].get("action") == "check"]
    assert [
        (item["facts"]["checked"], item["facts"]["locator"]["testid"]) for item in check_steps
    ] == [
        (True, "agree-check"),
        (False, "newsletter-check"),
    ]
    hover_step = next(step for step in steps if step["facts"].get("action") == "hover")
    assert hover_step["facts"]["locator"]["testid"] == "hover-target"
    wait_steps = [step for step in steps if step["facts"].get("action") == "wait"]
    assert len(wait_steps) == 2
    assert wait_steps[0]["facts"]["locator"]["testid"] == "hover-target"
    assert wait_steps[1]["facts"]["wait_path"] == "/async"
    assert all(
        step["attachment_ref"] is not None
        for step in steps
        if step["facts"].get("action") in ("select", "check", "hover", "wait")
    )
    system_prompt = model_server.requests[0]["messages"][0]["content"]
    for word in ("select", "check", "hover", "wait"):
        assert word in system_prompt
    assert health_site.stats()["writes"] == []

    review = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对选择、勾选、悬停与等待"},
    )
    assert review.status_code == 201, review.text
    reviewed = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    actions = reviewed["safe_actions"]
    assert [item["action"] for item in actions] == [
        "open",
        "select",
        "select",
        "check",
        "check",
        "hover",
        "wait",
        "click",
        "click",
        "wait",
        "read",
    ]
    assert actions[1]["value"] == "bj"
    assert actions[2]["label"] == "广州"
    assert actions[3]["checked"] is True
    assert actions[4]["checked"] is False
    assert actions[5]["locator"]["testid"] == "hover-target"
    assert actions[6]["locator"]["testid"] == "hover-target"
    assert actions[9]["path"] == "/async"


async def test_model_not_configured_and_executor_offline(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    await _configure_target(monkeypatch)
    monkeypatch.setattr(settings, "exploration_model_base_url", "")
    monkeypatch.setattr(settings, "exploration_model_name", "")
    monkeypatch.setattr(settings, "exploration_model_api_key", "")
    saved = await _save_request(client, "model-not-configured")
    await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)
    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT"
    assert detail["execution"]["state"] == "FINISHED"
    assert detail["execution"]["dispatched_ms"] is None
    assert detail["execution"]["stop_reason"] == "MODEL_UNAVAILABLE"
    assert detail["execution"]["stop_detail"] == "MODEL_NOT_CONFIGURED"
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    assert exploration["steps"] == []
    assert any("模型未配置" in note for note in exploration["missing_evidence"])
    report = exploration["report"]
    assert report["conclusion"]["status"] == "NOT_RECORDED"
    assert report["conclusion"]["text"] is None
    assert report["cleanup"]["status"] == "NOT_CONFIGURED"
    assert any("模型未配置" in gap["reason"] for gap in report["evidence_gaps"])
    assert any("模型未配置" in item for item in report["unverified"])
    assert model_server.requests == []

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    dead_port = _free_port()
    monkeypatch.setattr(settings, "browser_executor_url", f"http://127.0.0.1:{dead_port}")
    monkeypatch.setattr(settings, "browser_executor_token", "dead-token")
    offline = await _save_request(client, "executor-offline")
    await client.post(f"/api/v1/exploration-requests/{offline['id']}/start")
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == offline["id"]
    await process_exploration_lease(lease)
    offline_detail = (await client.get(f"/api/v1/exploration-requests/{offline['id']}")).json()
    assert offline_detail["status"] == "RESULT"
    assert offline_detail["execution"]["state"] == "FINISHED"
    assert offline_detail["execution"]["dispatched_ms"] is None
    assert offline_detail["execution"]["stop_reason"] == "EXECUTION_ERROR"
    assert offline_detail["execution"]["stop_detail"] == "EXECUTOR_UNAVAILABLE"
    offline_exploration = (
        await client.get(f"/api/v1/explorations/{offline_detail['result']['id']}")
    ).json()
    assert any("执行器不可用" in note for note in offline_exploration["missing_evidence"])
    offline_report = offline_exploration["report"]
    assert offline_report["conclusion"]["status"] == "NOT_RECORDED"
    assert offline_report["execution"]["stop_detail"] == "EXECUTOR_UNAVAILABLE"
    assert any("执行器不可用" in item for item in offline_report["unverified"])
    assert model_server.requests == []


async def test_model_failure_hints_and_site_unreachable(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import time

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    async def run_once(key: str) -> dict[str, Any]:
        saved = await _save_request(
            client,
            key,
            {
                "url": f"{health_site.origin}/selftest",
                "goal": "展开健康检查",
                "authorized_origins": [health_site.origin],
                "target_id": "health",
                "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 10_000},
            },
        )
        await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        lease = await claim_next_exploration("explore-worker", now_ms())
        assert lease is not None and lease.request_id == saved["id"]
        await process_exploration_lease(lease)
        return (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()

    model_server.responder = lambda _body: (401, "")
    denied = await run_once("model-auth-failure")
    assert denied["execution"]["stop_reason"] == "MODEL_UNAVAILABLE"
    assert denied["execution"]["stop_detail"] == "MODEL_AUTH_FAILED"
    denied_exp = (await client.get(f"/api/v1/explorations/{denied['result']['id']}")).json()
    assert any("模型授权失败" in note for note in denied_exp["missing_evidence"])

    model_server.responder = lambda _body: "这不是 JSON 动作"
    bad_format = await run_once("model-bad-format")
    assert bad_format["execution"]["stop_reason"] == "MODEL_ERROR"
    assert bad_format["execution"]["stop_detail"] == "MODEL_INVALID_FORMAT"

    def slow_reply(_body: dict[str, Any]) -> str:
        time.sleep(1.0)
        return json.dumps({"action": "finish", "goal_reached": False, "basis": "慢"})

    monkeypatch.setattr(settings, "exploration_model_timeout_ms", 200)
    model_server.responder = slow_reply
    timed_out = await run_once("model-timeout")
    assert timed_out["execution"]["stop_reason"] == "MODEL_ERROR"
    assert timed_out["execution"]["stop_detail"] == "MODEL_TIMEOUT"
    monkeypatch.setattr(settings, "exploration_model_timeout_ms", 30_000)

    # 目标站点不可达：真实执行器返回动作失败，映射为独立站点不可达提示。
    dead_port = _free_port()
    dead_origin = f"http://127.0.0.1:{dead_port}"
    target = {
        "id": "dead",
        "name": "不可达站点",
        "entry_url": f"{dead_origin}/selftest",
        "allowed_origins": [dead_origin],
        "dependency_origins": [],
        "login_mode": "none",
    }
    await seed_browser_targets([target])
    model_server.responder = _stub_model_responder
    unreachable = await _save_request(
        client,
        "site-unreachable",
        {
            "url": f"{dead_origin}/selftest",
            "goal": "打开不可达站点",
            "authorized_origins": [dead_origin],
            "target_id": "dead",
            "budget": {"max_steps": 2, "max_model_calls": 1, "max_duration_ms": 10_000},
        },
    )
    await client.post(f"/api/v1/exploration-requests/{unreachable['id']}/start")
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == unreachable["id"]
    await process_exploration_lease(lease)
    detail = (await client.get(f"/api/v1/exploration-requests/{unreachable['id']}")).json()
    assert detail["execution"]["stop_reason"] == "EXECUTION_ERROR"
    assert detail["execution"]["stop_detail"] == "TARGET_UNREACHABLE"


@pytest.mark.parametrize("redirect_status", [302, 307])
async def test_model_redirect_not_followed(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    redirect_status: int,
) -> None:
    import http.server
    import threading

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    received: list[dict[str, Any]] = []
    approved: list[dict[str, Any]] = []

    class TargetHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _record(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length else b""
            received.append(
                {
                    "method": self.command,
                    "path": self.path,
                    "authorization": self.headers.get("Authorization", ""),
                    "body": body.decode("utf-8", "replace"),
                }
            )

        def do_GET(self) -> None:  # noqa: N802
            self._record()
            self.send_response(200)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_POST(self) -> None:  # noqa: N802
            self._record()
            payload = json.dumps(
                {
                    "model": "compat-model-2026",
                    "choices": [
                        {
                            "message": {
                                "role": "assistant",
                                "content": json.dumps(
                                    {
                                        "action": "finish",
                                        "goal_reached": True,
                                        "basis": "跳转目标收到请求",
                                    },
                                    ensure_ascii=False,
                                ),
                            }
                        }
                    ],
                }
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    target = http.server.ThreadingHTTPServer(("127.0.0.1", 0), TargetHandler)
    target_url = f"http://127.0.0.1:{target.server_address[1]}/v1/chat/completions"

    class RedirectHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_POST(self) -> None:  # noqa: N802
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length else b""
            approved.append(
                {
                    "path": self.path,
                    "authorization": self.headers.get("Authorization", ""),
                    "body": body.decode("utf-8", "replace"),
                }
            )
            self.send_response(redirect_status)
            self.send_header("Location", target_url)
            self.send_header("Content-Length", "0")
            self.end_headers()

    redirect = http.server.ThreadingHTTPServer(("127.0.0.1", 0), RedirectHandler)
    threading.Thread(target=target.serve_forever, daemon=True).start()
    threading.Thread(target=redirect.serve_forever, daemon=True).start()
    try:
        monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
        monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
        monkeypatch.setattr(
            settings,
            "exploration_model_base_url",
            f"http://127.0.0.1:{redirect.server_address[1]}/v1",
        )
        monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
        monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
        await _configure_site(
            monkeypatch,
            site_origin=health_site.origin,
            capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
        )
        saved = await _save_request(
            client,
            f"model-redirect-{redirect_status}",
            {
                "url": f"{health_site.origin}/selftest",
                "goal": "展开健康检查并确认状态",
                "authorized_origins": [health_site.origin],
                "target_id": "health",
                "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 10_000},
            },
        )
        await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        lease = await claim_next_exploration("explore-worker", now_ms())
        assert lease is not None and lease.request_id == saved["id"]
        await process_exploration_lease(lease)

        detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert detail["execution"]["stop_reason"] == "MODEL_ERROR", detail
        assert detail["execution"]["stop_detail"] == "MODEL_HTTP_ERROR", detail
        assert len(approved) == 1 and approved[0]["path"] == "/v1/chat/completions"
        assert received == [], "重定向目标不得收到模型密钥或页面文字"
    finally:
        redirect.shutdown()
        redirect.server_close()
        target.shutdown()
        target.server_close()


async def test_login_page_stops_hosted_capture(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        "id": "login",
        "name": "登录页面站点",
        "entry_url": f"{health_site.origin}/evidence-login",
        "allowed_origins": [health_site.origin],
        "dependency_origins": [],
        "login_mode": "manual",
        "capture": {"region": "main", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])
    saved = await _save_request(
        client,
        "login-hosted-capture",
        {
            "url": f"{health_site.origin}/evidence-login",
            "goal": "登录后查看页面",
            "authorized_origins": [health_site.origin],
            "target_id": "login",
            "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 10_000},
        },
    )
    await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)
    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT"
    assert detail["execution"]["stop_reason"] == "LOGIN_REQUIRED"
    assert detail["execution"]["stop_detail"] == "SENSITIVE_PAGE"
    assert detail["execution"]["progress"]["model_calls"] == 0
    assert model_server.requests == []
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    assert exploration["artifacts"] == []
    assert all(step["attachment_ref"] is None for step in exploration["steps"])
    notes = " ".join(exploration["missing_evidence"])
    assert "登录" in notes
    assert "待后续登录接管功能开放" not in notes
    assert "暂不支持自动处理" not in notes
    assert "当前站点未配置登录接管策略" in notes
    assert "敏感页面不自动采集" in notes
    assert any(step["source"] == "policy" for step in exploration["steps"])


async def test_hosted_exploration_auto_login(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await seed_login_credentials({"alice": {"username": "alice", "password": "alice-password-1"}})
    origin = health_site.origin
    target = {
        "id": "auto-login-site",
        "name": "自动登录测试站",
        "entry_url": f"{origin}/",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "auto",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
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
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])

    def responder(body: dict[str, Any]) -> str:
        prompt = body["messages"][-1]["content"]
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        text = state.get("page", {}).get("text", "")
        if "应用标记" in text:
            landing_steps = [
                entry["evidence_step"]
                for entry in state.get("recent_actions", [])
                if isinstance(entry, dict)
                and entry.get("action") == "open"
                and isinstance(entry.get("evidence_step"), int)
            ]
            return json.dumps(
                {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "自动登录后进入应用首页并看到应用标记",
                    "basis": "自动登录后看到应用标记",
                    "findings": [
                        {"text": "应用首页显示应用标记", "steps": landing_steps},
                    ],
                },
                ensure_ascii=False,
            )
        return json.dumps(
            {"action": "finish", "goal_reached": False, "basis": "未看到应用标记"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await _save_request(
        client,
        "auto-login-exploration-001",
        {
            "url": f"{origin}/login",
            "goal": "只根据工作台首页回答：是否显示应用标记",
            "authorized_origins": [origin],
            "target_id": "auto-login-site",
            "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 20_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
    assert detail["execution"]["progress"]["model_calls"] == 1
    timeline = detail["execution"]["progress"]["timeline"]
    assert any(
        item.get("kind") == "notice" and item.get("action") == "auto_login" for item in timeline
    ), timeline
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    report = exploration["report"]
    assert report["conclusion"]["status"] == "VERIFIED", report["conclusion"]
    assert report["conclusion"]["text"] == "自动登录后进入应用首页并看到应用标记"
    assert report["findings"] and report["findings"][0]["action_only"] is False
    assert report["unverified"] == []

    steps = exploration["steps"]
    open_step = next(
        step for step in steps if step["source"] == "ui" and step["facts"].get("action") == "open"
    )
    assert open_step["object"] == "/app", open_step
    assert open_step["facts"]["path"] == "/app", open_step
    assert open_step["missing_reason"] is None, open_step
    attachment_ref = open_step["attachment_ref"]
    assert isinstance(attachment_ref, str) and attachment_ref, open_step
    assert open_step["facts"].get("redacted") is True, open_step
    media_note = open_step["facts"].get("media_note")
    assert isinstance(media_note, str) and media_note, open_step

    artifact_by_id = {item["id"]: item for item in exploration["artifacts"]}
    assert attachment_ref in artifact_by_id, exploration["artifacts"]
    artifact = artifact_by_id[attachment_ref]
    assert artifact["step_id"] == f"step-{open_step['step']}"
    assert artifact["media_type"] == "image/png"
    response = await client.get(f"/api/v1/artifacts/{attachment_ref}")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("image/png")
    assert len(response.content) == artifact["bytes"]
    finding = report["findings"][0]
    assert finding["steps"] == [open_step["step"]]
    assert finding["evidence"][0]["attachment_status"] == "AVAILABLE"
    assert finding["evidence"][0]["attachment_ref"] == attachment_ref

    missing_evidence = exploration["missing_evidence"]
    assert "自动登录期间未保存登录页面内容或截图" not in " ".join(missing_evidence)
    assert not any("未保存登录页面" in note for note in missing_evidence), missing_evidence
    serialized = json.dumps({"detail": detail, "exploration": exploration}, ensure_ascii=False)
    model_wire = json.dumps(model_server.requests, ensure_ascii=False)
    for marker in (
        "alice-password-1",
        "请登录",
        "QR-LOGIN-SECRET-MARKER",
        "LOGIN-REDIRECT-SECRET",
    ):
        assert marker not in serialized, marker
        assert marker not in model_wire, marker
    assert health_site.stats()["writes"].count("POST /login") == 1
    assert len(model_server.requests) == 1


async def test_hosted_exploration_auto_login_credential_missing_keeps_gap(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await seed_login_credentials({"alice": {"username": "alice", "password": "alice-password-1"}})
    origin = health_site.origin
    target = {
        "id": "auto-login-missing-credential",
        "name": "自动登录缺凭据测试站",
        "entry_url": f"{origin}/",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "auto",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
            },
            "auto": {
                "credential_ref": "missing",
                "username_selector": "#username",
                "password_selector": "#password",
                "submit_selector": "#submit",
                "success_path": "/app",
                "timeout_ms": 5000,
            },
        },
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])
    saved = await _save_request(
        client,
        "auto-login-missing-credential-001",
        {
            "url": f"{origin}/login",
            "goal": "登录后查看应用首页",
            "authorized_origins": [origin],
            "target_id": "auto-login-missing-credential",
            "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 20_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "LOGIN_REQUIRED", detail["execution"]
    assert detail["execution"]["stop_detail"] == "LOGIN_CREDENTIALS_MISSING"
    assert detail["execution"]["progress"]["model_calls"] == 0
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    notes = " ".join(exploration["missing_evidence"])
    assert "自动登录凭据不可用" in notes, exploration["missing_evidence"]
    open_step = next(
        step
        for step in exploration["steps"]
        if step["source"] == "ui" and step["facts"].get("action") == "open"
    )
    assert open_step["object"] == "/login"
    assert open_step["attachment_ref"] is None
    assert open_step["missing_reason"] == "自动登录，未保存登录页面截图"
    assert open_step["missing_target"] == "attachment"
    assert exploration["artifacts"] == []
    assert model_server.requests == []
    assert health_site.stats()["writes"] == []


async def test_hosted_exploration_auto_login_resolves_credential_from_database(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await seed_login_credentials(
        {"alice": {"username": "alice@example.com", "password": "alice-password-1"}}
    )
    origin = "http://fake.test"
    await seed_browser_targets([_auto_login_target(origin, "auto-login-db")])
    fake = _FakeExplorationExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)
    fake.observe_sequence = [
        {
            "ok": True,
            "sensitive": True,
            "login_required": True,
            "code": "LOGIN_REQUIRED",
            "reason": "需要登录",
            "url": f"{origin}/login",
            "path": "/login",
            "title": "登录",
            "text": "请登录",
            "elements": [],
        },
        {
            "ok": True,
            "url": f"{origin}/app",
            "path": "/app",
            "title": "应用",
            "text": "应用标记",
            "elements": [],
        },
    ]
    model_server.responder = lambda _body: json.dumps(
        {"action": "finish", "goal_reached": True, "basis": "自动登录后看到应用标记"},
        ensure_ascii=False,
    )
    try:
        saved = await _save_request(
            client,
            "auto-login-db-001",
            {
                "url": f"{origin}/start",
                "goal": "登录后查看应用页面",
                "authorized_origins": [origin],
                "target_id": "auto-login-db",
                "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 20_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
        )
        assert lease is not None
        await process_exploration_lease(lease)
    finally:
        fake.close()

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
    assert len(fake.login_requests) == 1
    assert fake.login_requests[0]["credentials"] == {
        "username": "alice@example.com",
        "password": "alice-password-1",
    }
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    serialized = json.dumps({"detail": detail, "exploration": exploration}, ensure_ascii=False)
    assert "alice-password-1" not in serialized
    assert "alice-password-1" not in json.dumps(model_server.requests, ensure_ascii=False)


@pytest.mark.parametrize(
    ("mode", "expected_code"),
    [
        ("deleted", "LOGIN_CREDENTIALS_MISSING"),
        ("invalid", "LOGIN_CREDENTIALS_INVALID"),
    ],
)
async def test_hosted_exploration_auto_login_credential_unavailable(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
    mode: str,
    expected_code: str,
) -> None:
    from sqlalchemy import text

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.identity import target_service
    from test_lens.shared.clock import now_ms
    from test_lens.shared.db import engine

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await seed_login_credentials(
        {"alice": {"username": "alice@example.com", "password": "alice-password-1"}}
    )
    origin = "http://fake.test"
    target_id = f"auto-login-{mode}"
    await seed_browser_targets([_auto_login_target(origin, target_id)])
    fake = _FakeExplorationExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)
    fake.observe_sequence = [
        {
            "ok": True,
            "sensitive": True,
            "login_required": True,
            "code": "LOGIN_REQUIRED",
            "reason": "需要登录",
            "url": f"{origin}/login",
            "path": "/login",
            "title": "登录",
            "text": "请登录",
            "elements": [],
        },
        {
            "ok": True,
            "url": f"{origin}/app",
            "path": "/app",
            "title": "应用",
            "text": "应用标记",
            "elements": [],
        },
    ]
    try:
        saved = await _save_request(
            client,
            f"auto-login-{mode}-001",
            {
                "url": f"{origin}/start",
                "goal": "登录后查看应用页面",
                "authorized_origins": [origin],
                "target_id": target_id,
                "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 20_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        if mode == "deleted":
            await target_service.delete_credential("alice")
        else:
            async with engine.begin() as conn:
                await conn.execute(
                    text(
                        "UPDATE browser_login_credentials SET password_ciphertext = :value "
                        "WHERE id = :id"
                    ),
                    {"value": "v1:broken", "id": "alice"},
                )
        lease = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
        )
        assert lease is not None
        await process_exploration_lease(lease)
    finally:
        fake.close()

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "LOGIN_REQUIRED", detail["execution"]
    assert detail["execution"]["stop_detail"] == expected_code
    assert detail["execution"]["progress"]["model_calls"] == 0
    assert fake.login_requests == []
    assert model_server.requests == []
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    assert "自动登录凭据不可用" in " ".join(exploration["missing_evidence"])
    assert "alice-password-1" not in json.dumps(detail, ensure_ascii=False)


async def test_auto_login_landing_missing_replaces_stale_action_screenshot(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared import storage
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await seed_login_credentials({"alice": {"username": "alice", "password": "alice-password-1"}})
    origin = "http://fake.test"
    target = _auto_login_target(origin, "auto-login-stale-shot")
    await seed_browser_targets([target])
    fake = _FakeExplorationExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)
    fake.action_results = [{"screenshot": _available_screenshot("操作前脱敏截图")}]
    fake.observe_sequence = [
        {
            "ok": True,
            "sensitive": True,
            "login_required": True,
            "code": "LOGIN_REQUIRED",
            "reason": "需要登录",
            "url": f"{origin}/login",
            "path": "/login",
            "title": "登录",
            "text": "请登录",
            "elements": [],
        },
        {
            "ok": True,
            "url": f"{origin}/app",
            "path": "/app",
            "title": "应用",
            "text": "应用标记",
            "elements": [],
            "screenshot": {
                "status": "MISSING",
                "code": "CAPTURE_FAILED",
                "reason": "登录后落地页截图失败",
            },
        },
        {
            "ok": True,
            "url": f"{origin}/app",
            "path": "/app",
            "title": "应用",
            "text": "应用标记",
            "elements": [],
        },
    ]
    deleted_keys: list[str] = []
    original_delete = storage.delete_object

    async def recording_delete(key: str) -> None:
        deleted_keys.append(key)
        await original_delete(key)

    monkeypatch.setattr(storage, "delete_object", recording_delete)
    model_server.responder = lambda _body: json.dumps(
        {"action": "finish", "goal_reached": False, "basis": "落地页截图缺失"},
        ensure_ascii=False,
    )
    try:
        saved = await _save_request(
            client,
            "auto-login-stale-shot-001",
            {
                "url": f"{origin}/start",
                "goal": "登录后查看应用首页",
                "authorized_origins": [origin],
                "target_id": "auto-login-stale-shot",
                "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 20_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
        )
        assert lease is not None
        await process_exploration_lease(lease)
    finally:
        fake.close()

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_NOT_REACHED", detail["execution"]
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    open_step = next(
        step
        for step in exploration["steps"]
        if step["source"] == "ui" and step["facts"].get("action") == "open"
    )
    assert open_step["object"] == "/app", open_step
    facts = open_step["facts"]
    assert facts["path"] == "/app", facts
    assert facts["target"] == "/app", facts
    assert "media_note" not in facts, facts
    assert "redacted" not in facts, facts
    assert facts.get("capture_code") == "CAPTURE_FAILED", facts
    assert open_step["attachment_ref"] is None, open_step
    assert open_step["missing_reason"] == "登录后落地页截图失败", open_step
    assert open_step["missing_target"] == "attachment", open_step
    assert exploration["artifacts"] == [], exploration["artifacts"]
    assert len(deleted_keys) == 1, deleted_keys


async def test_auto_login_landing_evidence_after_ask_user_without_pending_action(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import time

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await seed_login_credentials({"alice": {"username": "alice", "password": "alice-password-1"}})
    origin = "http://fake.test"
    target = _auto_login_target(origin, "auto-login-ask-user")
    await seed_browser_targets([target])
    fake = _FakeExplorationExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)
    fake.observe_sequence = [
        {
            "ok": True,
            "url": f"{origin}/start",
            "path": "/start",
            "title": "起始页",
            "text": "起始页面",
            "elements": [],
        },
        {
            "ok": True,
            "sensitive": True,
            "login_required": True,
            "code": "LOGIN_REQUIRED",
            "reason": "需要登录",
            "url": f"{origin}/login",
            "path": "/login",
            "title": "登录",
            "text": "请登录",
            "elements": [],
        },
        {
            "ok": True,
            "url": f"{origin}/app",
            "path": "/app",
            "title": "应用",
            "text": "应用标记",
            "elements": [],
            "screenshot": _available_screenshot("登录后工作台脱敏截图"),
        },
        {
            "ok": True,
            "url": f"{origin}/app",
            "path": "/app",
            "title": "应用",
            "text": "应用标记",
            "elements": [],
        },
    ]
    states: list[dict[str, Any]] = []
    calls = {"count": 0}

    def responder(body: dict[str, Any]) -> str:
        prompt = body["messages"][-1]["content"]
        state = json.loads(prompt[prompt.find("{") :]) if prompt.find("{") >= 0 else {}
        states.append(state)
        calls["count"] += 1
        if calls["count"] == 1:
            return json.dumps(
                {
                    "action": "ask_user",
                    "question": "要查看哪个工作台？",
                    "reason": "目标未指定工作台",
                    "options": ["默认工作台"],
                },
                ensure_ascii=False,
            )
        landing_entry = next(
            (
                entry
                for entry in reversed(state.get("recent_actions", []))
                if isinstance(entry, dict) and isinstance(entry.get("evidence_step"), int)
            ),
            None,
        )
        steps = [landing_entry["evidence_step"]] if landing_entry is not None else []
        return json.dumps(
            {
                "action": "finish",
                "goal_reached": True,
                "conclusion": "自动登录后工作台显示应用标记",
                "basis": "登录后工作台页面显示应用标记",
                "findings": [{"text": "工作台显示应用标记", "steps": steps}],
            },
            ensure_ascii=False,
        )

    model_server.responder = responder
    task: asyncio.Task[Any] | None = None
    try:
        saved = await _save_request(
            client,
            "auto-login-ask-user-landing-001",
            {
                "url": f"{origin}/start",
                "goal": "登录后查看工作台是否显示应用标记",
                "authorized_origins": [origin],
                "target_id": "auto-login-ask-user",
                "budget": {"max_steps": 4, "max_model_calls": 3, "max_duration_ms": 20_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
        )
        assert lease is not None
        task = asyncio.create_task(process_exploration_lease(lease))
        attention: dict[str, Any] | None = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
            candidate = fetched.get("attention")
            if isinstance(candidate, dict) and candidate.get("kind") == "question":
                attention = candidate
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        assert attention is not None, "探索未进入待补充信息"
        reply = await client.post(
            f"/api/v1/exploration-requests/{saved['id']}/interactions/"
            f"{attention['interaction_id']}/reply",
            json={"intent": "answer", "text": "默认工作台"},
        )
        assert reply.status_code == 200, reply.text
        await asyncio.wait_for(task, timeout=15)
    finally:
        fake.close()
        if task is not None and not task.done():
            task.cancel()
            with contextlib.suppress(BaseException):
                await task

    final = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert final["status"] == "RESULT", final
    assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
    assert len(model_server.requests) == 2
    assert len(states) == 2
    landing_entry = next(
        (
            entry
            for entry in reversed(states[1].get("recent_actions", []))
            if isinstance(entry, dict) and isinstance(entry.get("evidence_step"), int)
        ),
        None,
    )
    assert landing_entry is not None, states[1].get("recent_actions")
    landing_step_no = landing_entry["evidence_step"]
    assert landing_step_no > 1
    exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
    landing_step = next(step for step in exploration["steps"] if step["step"] == landing_step_no)
    assert landing_step["source"] == "ui", landing_step
    assert landing_step["object"] == "/app", landing_step
    facts = landing_step["facts"]
    assert facts["path"] == "/app", facts
    assert isinstance(facts.get("media_note"), str) and facts["media_note"], facts
    assert facts.get("redacted") is True, facts
    assert landing_step["missing_reason"] is None, landing_step
    assert "missing_target" not in landing_step, landing_step
    attachment_ref = landing_step["attachment_ref"]
    assert isinstance(attachment_ref, str) and attachment_ref, landing_step
    artifact_by_id = {item["id"]: item for item in exploration["artifacts"]}
    assert attachment_ref in artifact_by_id, exploration["artifacts"]
    response = await client.get(f"/api/v1/artifacts/{attachment_ref}")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("image/png")
    report = exploration["report"]
    assert report["conclusion"]["status"] == "VERIFIED", report["conclusion"]
    finding = report["findings"][0]
    assert finding["steps"] == [landing_step_no]
    assert finding["action_only"] is False
    assert finding["evidence"][0]["attachment_status"] == "AVAILABLE"
    assert finding["evidence"][0]["attachment_ref"] == attachment_ref
    missing = " ".join(exploration["missing_evidence"])
    assert "自动登录期间未保存登录页面内容或截图" not in missing, exploration["missing_evidence"]
    serialized = json.dumps(
        {"final": final, "exploration": exploration, "requests": model_server.requests},
        ensure_ascii=False,
    )
    assert "alice-password-1" not in serialized
    assert "请登录" not in serialized


async def test_sensitive_page_stop_copy_with_login_policy(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    origin = health_site.origin
    target = {
        "id": "sensitive-login-policy",
        "name": "配置登录策略的敏感页面站点",
        "entry_url": f"{origin}/evidence",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "manual",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
            },
        },
        "capture": {
            "region": "#allowed",
            "mask_selectors": [],
            "sensitive_page_selectors": ["#secret"],
        },
    }
    await seed_browser_targets([target])
    saved = await _save_request(
        client,
        "sensitive-page-login-policy",
        {
            "url": f"{origin}/evidence",
            "goal": "查看证据页",
            "authorized_origins": [origin],
            "target_id": "sensitive-login-policy",
            "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 10_000},
        },
    )
    await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)
    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "LOGIN_REQUIRED", detail
    assert detail["execution"]["stop_detail"] == "SENSITIVE_PAGE", detail
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    assert model_server.requests == []
    assert exploration["artifacts"] == []
    notes = " ".join(exploration["missing_evidence"])
    assert "待后续登录接管功能开放" not in notes
    assert "站点配置了登录时需在工作台手动登录接管后继续" in notes
    assert "敏感页面不自动采集" in notes


async def test_cancel_running_worker_and_active_session(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio
    import threading

    from test_lens.exploration.execution import (
        claim_next_exploration,
        get_active_exploration_session,
        get_active_exploration_session_for_request,
    )
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.identity.principal import Principal
    from test_lens.shared.clock import now_ms
    from test_lens.shared.errors import ApiError

    site = _TargetSite("normal")
    try:
        monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
        monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
        monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
        monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
        monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
        await _configure_site(
            monkeypatch,
            site_origin=site.origin,
            capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
            reset_url=f"{site.origin}/reset",
            cleanup_url=f"{site.origin}/cleanup",
        )
        release = threading.Event()
        calls = {"count": 0}
        original = _stub_model_responder

        def blocking_responder(body: dict[str, Any]) -> str:
            calls["count"] += 1
            if calls["count"] == 1:
                # 首轮等待展开按钮实际出现在快照中再决定点击。
                result = original(body)
                if '"click"' in result:
                    return result
            release.wait(10)
            return json.dumps(
                {"action": "finish", "goal_reached": True, "basis": "取消前完成"},
                ensure_ascii=False,
            )

        model_server.responder = blocking_responder
        saved = await _save_request(
            client,
            "cancel-running-worker",
            {
                "url": f"{site.origin}/selftest",
                "goal": "展开健康检查",
                "authorized_origins": [site.origin],
                "target_id": "health",
                "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 20_000},
            },
        )
        await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        lease = await claim_next_exploration("explore-worker", now_ms())
        assert lease is not None and lease.request_id == saved["id"]
        task = asyncio.create_task(process_exploration_lease(lease))
        try:
            deadline = now_ms() + 15_000
            while now_ms() < deadline:
                if len(model_server.requests) >= 2:
                    break
                await asyncio.sleep(0.05)
            assert len(model_server.requests) >= 2, "Worker 未进入等待模型返回的状态"
            owner = Principal(user_id="usr_tester", username="tester", kind="web")
            other = Principal(user_id="usr_other", username="other", kind="web")
            active = await get_active_exploration_session_for_request(saved["id"], owner)
            assert active.request_id == saved["id"]
            assert active.task_id == f"{saved['id']}:explore"
            assert active.epoch == 1
            assert browser_executor["token"] not in repr(active)
            same = await get_active_exploration_session(active.session_id, owner)
            assert same == active
            assert await get_active_exploration_session(active.session_id, other) == active
            assert await get_active_exploration_session_for_request(saved["id"], other) == active

            cancelling = await client.post(f"/api/v1/exploration-requests/{saved['id']}/cancel")
            assert cancelling.status_code == 200, cancelling.text
            assert cancelling.json()["execution"]["state"] in ("CANCELLING", "CANCELLED")
            release.set()
            await asyncio.wait_for(task, timeout=15)
        finally:
            release.set()
            if not task.done():
                task.cancel()
                try:
                    await task
                except BaseException:
                    pass
        detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert detail["status"] == "RESULT"
        assert detail["execution"]["state"] == "CANCELLED"
        assert detail["execution"]["stop_reason"] == "CANCELLED"
        exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
        assert exploration["stop_reason"] == "CANCELLED"
        assert any(step["source"] == "policy" for step in exploration["steps"])
        assert any("取消" in note for note in exploration["missing_evidence"])
        hook_steps = [step for step in exploration["steps"] if step["source"] == "environment"]
        assert [(step["facts"]["action"], step["facts"]["ok"]) for step in hook_steps] == [
            ("reset", True),
            ("cleanup", True),
        ]
        stats = site.stats()
        assert stats["resets"][0]["dataset_id"] == stats["cleanups"][0]["dataset_id"]
        assert stats["requests"][0] == "POST /reset"
        assert stats["requests"][-1] == "POST /cleanup"
        owner = Principal(user_id="usr_tester", username="tester", kind="web")
        with pytest.raises(ApiError):
            await get_active_exploration_session_for_request(saved["id"], owner)
    finally:
        site.close()


async def test_supervisor_claims_exploration(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    from test_lens.execution.worker import Supervisor

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )
    saved = await _save_request(
        client,
        "supervisor-exploration",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "展开健康检查",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 4, "max_model_calls": 3, "max_duration_ms": 15_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    supervisor = Supervisor("supervisor-explore")
    try:
        detail: dict[str, Any] = {}
        for _ in range(120):
            await supervisor.tick()
            if supervisor.exploration_inflight:
                assert supervisor.browser_inflight == 1, "探索占用唯一浏览器名额"
            tasks = list(supervisor.inflight.values()) + list(
                supervisor.exploration_inflight.values()
            )
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
            if detail["result"] is not None:
                break
            await asyncio.sleep(0.05)
    finally:
        await supervisor.stop()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["state"] == "FINISHED"
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED"
    assert detail["execution"]["progress"]["steps"] >= 2
    assert supervisor.browser_inflight == 0


async def test_exploration_login_precheck_retries_unfinished_action(
    client: AsyncClient,
    client_factory: Any,
    stream_server: dict[str, str],
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    origin = "http://fake.test"
    target = {
        "id": "login-site",
        "name": "登录探索站",
        "entry_url": f"{origin}/app",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "manual",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
            },
        },
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])
    fake = _FakeExplorationExecutor()
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        state = json.loads(prompt[prompt.find("{") :])
        feedback = state.get("previous_action_result") or ""
        if "已执行 click" in feedback:
            return json.dumps(
                {"action": "finish", "goal_reached": True, "basis": "点击已完成"},
                ensure_ascii=False,
            )
        return json.dumps({"action": "click", "index": 0}, ensure_ascii=False)

    model_server.responder = responder
    try:
        saved = await _save_request(
            client,
            "login-precheck-retry",
            {
                "url": f"{origin}/app",
                "goal": "点击执行动作",
                "authorized_origins": [origin],
                "target_id": "login-site",
                "budget": {"max_steps": 4, "max_model_calls": 4, "max_duration_ms": 20_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
        )
        assert lease is not None
        task = asyncio.create_task(process_exploration_lease(lease))
        ref: dict[str, Any] | None = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            response = await client.get(
                f"/api/v1/exploration-requests/{saved['id']}/browser-session"
            )
            if response.status_code == 200:
                data = response.json()
                if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                    ref = data
                    break
            await asyncio.sleep(0.05)
        assert ref is not None, "探索未进入等待登录"
        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
            await ws.send(json.dumps({"type": "control_request"}))
            granted = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert granted[-1]["type"] == "control_granted", granted[-1]
            await ws.send(json.dumps({"type": "control_handoff"}))
            handed = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_handed_off", "error"), 5
            )
            assert handed[-1]["type"] == "control_handed_off", handed[-1]

        await asyncio.wait_for(task, timeout=15)
        detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert detail["status"] == "RESULT", detail
        assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
        assert detail["execution"]["progress"]["steps"] == 2, detail["execution"]["progress"]
        assert [action["type"] for action in fake.action_calls] == ["open", "click", "click"]
        assert [action["type"] for action in fake.executed_actions] == ["open", "click"]
        exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
        clicks = [step for step in exploration["steps"] if step["facts"].get("action") == "click"]
        assert len(clicks) == 1, exploration["steps"]
        assert clicks[0]["facts"]["locator"] == {"testid": "go"}
        assert any("登录" in note for note in exploration["missing_evidence"])
    finally:
        fake.close()


async def test_login_precheck_requires_target_still_matches(
    client: AsyncClient,
    client_factory: Any,
    stream_server: dict[str, str],
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    origin = "http://fake.test"
    target = {
        "id": "login-site",
        "name": "登录探索站",
        "entry_url": f"{origin}/app",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "manual",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
            },
        },
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])
    fake = _FakeExplorationExecutor()
    fake.observe_sequence = [
        None,
        {
            "ok": True,
            "url": "http://fake.test/app",
            "path": "/app",
            "title": "应用",
            "text": "应用页面",
            "elements": [
                {
                    "index": 0,
                    "tag": "button",
                    "label": "其他动作",
                    "target": {"testid": "other"},
                }
            ],
        },
    ]
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        state = json.loads(prompt[prompt.find("{") :])
        elements = state.get("page", {}).get("elements", [])
        element = next(
            (item for item in elements if item.get("label") == "执行动作"),
            None,
        )
        if element is None:
            return json.dumps(
                {"action": "finish", "goal_reached": False, "basis": "缺少执行动作"},
                ensure_ascii=False,
            )
        return json.dumps({"action": "click", "index": element["index"]}, ensure_ascii=False)

    model_server.responder = responder
    try:
        saved = await _save_request(
            client,
            "login-precheck-target-changed",
            {
                "url": f"{origin}/app",
                "goal": "点击执行动作",
                "authorized_origins": [origin],
                "target_id": "login-site",
                "budget": {"max_steps": 4, "max_model_calls": 4, "max_duration_ms": 20_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
        )
        assert lease is not None
        task = asyncio.create_task(process_exploration_lease(lease))
        ref: dict[str, Any] | None = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            response = await client.get(
                f"/api/v1/exploration-requests/{saved['id']}/browser-session"
            )
            if response.status_code == 200:
                data = response.json()
                if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                    ref = data
                    break
            await asyncio.sleep(0.05)
        assert ref is not None, "探索未进入等待登录"
        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
            await ws.send(json.dumps({"type": "control_request"}))
            granted = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert granted[-1]["type"] == "control_granted", granted[-1]
            await ws.send(json.dumps({"type": "control_handoff"}))
            handed = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_handed_off", "error"), 5
            )
            assert handed[-1]["type"] == "control_handed_off", handed[-1]

        await asyncio.wait_for(task, timeout=15)
        detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert detail["status"] == "RESULT", detail
        assert detail["execution"]["stop_reason"] == "EXECUTION_ERROR", detail["execution"]
        assert detail["execution"]["stop_detail"] == "TARGET_CHANGED"
        assert detail["execution"]["progress"]["model_calls"] == 1
        assert [action["type"] for action in fake.action_calls] == ["open", "click"]
        assert [action["type"] for action in fake.executed_actions] == ["open"]
        assert len(model_server.requests) == 1
        exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
        assert any("未重新派发" in note for note in exploration["missing_evidence"])
    finally:
        fake.close()


async def test_unknown_action_is_bounded_by_model_budget(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(monkeypatch, site_origin=health_site.origin)
    model_server.responder = lambda _body: json.dumps(
        {"action": "execute_script", "script": "document.cookie"}
    )

    saved = await _save_request(
        client,
        "unknown-action-budget",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "只接受受支持的动作",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 10_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT"
    assert detail["execution"]["stop_reason"] == "BUDGET_EXHAUSTED"
    assert detail["execution"]["stop_detail"] == "MODEL_CALLS_EXCEEDED"
    assert detail["execution"]["progress"]["model_calls"] == 2
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    ui_steps = [step for step in exploration["steps"] if step["source"] == "ui"]
    assert len(ui_steps) == 1, "未知动作不得执行浏览器动作"
    assert ui_steps[0]["facts"]["action"] == "open"
    assert all(step["facts"].get("action") != "execute_script" for step in exploration["steps"])
    assert health_site.stats()["writes"] == []


async def test_out_of_scope_navigation_stops_before_request(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import http.server
    import threading

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    outside_hits: list[str] = []

    class OutsideHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            outside_hits.append(self.path)
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"outside")

    outside_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), OutsideHandler)
    outside_thread = threading.Thread(target=outside_server.serve_forever, daemon=True)
    outside_thread.start()
    try:
        outside_origin = f"http://127.0.0.1:{outside_server.server_address[1]}"
        monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
        monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
        monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
        monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
        monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
        await _configure_site(monkeypatch, site_origin=health_site.origin)
        model_server.responder = lambda _body: json.dumps(
            {"action": "navigate", "url": f"{outside_origin}/escaped"}
        )

        saved = await _save_request(
            client,
            "out-of-scope-navigate",
            {
                "url": f"{health_site.origin}/selftest",
                "goal": "不得访问未授权地址",
                "authorized_origins": [health_site.origin],
                "target_id": "health",
                "budget": {"max_steps": 3, "max_model_calls": 2, "max_duration_ms": 10_000},
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration("explore-worker", now_ms())
        assert lease is not None and lease.request_id == saved["id"]
        await process_exploration_lease(lease)

        detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert detail["status"] == "RESULT"
        assert detail["execution"]["stop_reason"] == "AUTHORIZATION_DENIED"
        assert detail["execution"]["stop_detail"] == "OUT_OF_SCOPE_ORIGIN"
        assert detail["execution"]["progress"]["model_calls"] == 1
        exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
        ui_steps = [step for step in exploration["steps"] if step["source"] == "ui"]
        assert len(ui_steps) == 1
        assert ui_steps[0]["facts"]["action"] == "open"
        assert outside_hits == []
    finally:
        outside_server.shutdown()
        outside_server.server_close()
        outside_thread.join(timeout=5)


async def test_dependency_origin_only_allows_resources_not_pages(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import http.server
    import threading

    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    dependency_hits: list[str] = []

    class DependencyHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            dependency_hits.append(self.path)
            self.send_response(200)
            if self.path.endswith(".png"):
                self.send_header("Content-Type", "image/png")
                self.end_headers()
                self.wfile.write(
                    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
                    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\xff"
                    b"\xff?\x00\x05\xfe\x02\xfe\xa7\x9a\xa0\xa9\x00\x00\x00\x00IEND\xaeB`\x82"
                )
                return
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(b"<html><body><p>dependency-page-marker</p></body></html>")

    dependency_server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), DependencyHandler)
    dependency_thread = threading.Thread(target=dependency_server.serve_forever, daemon=True)
    dependency_thread.start()
    try:
        dependency_origin = f"http://127.0.0.1:{dependency_server.server_address[1]}"
        monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
        monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
        monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
        monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
        monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
        target = {
            "id": "dependency-site",
            "name": "依赖测试站",
            "entry_url": f"{health_site.origin}/",
            "allowed_origins": [health_site.origin],
            "dependency_origins": [dependency_origin],
            "login_mode": "none",
            "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
        }
        await seed_browser_targets([target])

        def finish_responder(body: dict[str, Any]) -> str:
            return json.dumps(
                {"action": "finish", "goal_reached": True, "basis": "页面已观察"},
                ensure_ascii=False,
            )

        model_server.responder = finish_responder

        async def run_once(key: str, path: str) -> tuple[dict[str, Any], dict[str, Any] | None]:
            saved = await _save_request(
                client,
                key,
                {
                    "url": f"{health_site.origin}{path}",
                    "goal": "核对来源与页面边界",
                    "authorized_origins": [health_site.origin],
                    "target_id": "dependency-site",
                    "budget": {"max_steps": 4, "max_model_calls": 3, "max_duration_ms": 20_000},
                },
            )
            started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
            assert started.status_code == 202, started.text
            lease = await claim_next_exploration("explore-worker", now_ms())
            assert lease is not None and lease.request_id == saved["id"]
            await process_exploration_lease(lease)
            detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
            exploration = None
            if detail.get("result"):
                exploration = (
                    await client.get(f"/api/v1/explorations/{detail['result']['id']}")
                ).json()
            return detail, exploration

        resource_detail, resource_exploration = await run_once(
            "dependency-resource-allowed",
            f"/subresource?to={dependency_origin}/pixel.png",
        )
        assert resource_detail["execution"]["stop_reason"] == "GOAL_REACHED", resource_detail
        assert resource_exploration is not None
        assert "/pixel.png" in dependency_hits
        requests_before = len(model_server.requests)
        assert requests_before == 1

        page_detail, page_exploration = await run_once(
            "dependency-page-denied",
            f"/redirect?to={dependency_origin}/landing",
        )
        assert page_detail["status"] == "RESULT", page_detail
        assert page_detail["execution"]["stop_reason"] == "AUTHORIZATION_DENIED", page_detail[
            "execution"
        ]
        assert page_detail["execution"]["stop_detail"] == "OUT_OF_SCOPE_ORIGIN"
        assert len(model_server.requests) == requests_before
        assert "/landing" in dependency_hits
        assert page_exploration is not None
        assert "dependency-page-marker" not in json.dumps(model_server.requests, ensure_ascii=False)
        assert "dependency-page-marker" not in json.dumps(page_exploration, ensure_ascii=False)
    finally:
        dependency_server.shutdown()
        dependency_server.server_close()
        dependency_thread.join(timeout=5)


async def test_site_revocation_after_observe_stops_before_model(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.execution.adapters.browser import HostedExecutorClient
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.identity import target_service
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )
    original_observe = HostedExecutorClient.observe
    revoked = {"done": False}
    loop = asyncio.get_running_loop()

    def observe_then_revoke(
        self: HostedExecutorClient, session_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        data = original_observe(self, session_id, payload)
        if not revoked["done"]:
            revoked["done"] = True
            asyncio.run_coroutine_threadsafe(
                target_service.delete_target_config("health"), loop
            ).result(timeout=5)
        return data

    monkeypatch.setattr(HostedExecutorClient, "observe", observe_then_revoke)
    saved = await _save_request(
        client,
        "revocation-after-observe",
        {
            "url": f"{health_site.origin}/selftest",
            "goal": "站点撤销后停止且不把页面内容发给模型",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "AUTHORIZATION_DENIED", detail["execution"]
    assert detail["execution"]["stop_detail"] == "TARGET_NOT_CONFIGURED"
    assert detail["execution"]["progress"]["model_calls"] == 0
    assert model_server.requests == []
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    assert any("未配置授权站点" in note for note in exploration["missing_evidence"])
    assert "只读自测视图" not in json.dumps(exploration, ensure_ascii=False)


async def test_read_feedback_survives_navigation(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        entry_path="/",
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    calls = [
        "read_feedback",
        "nav_async",
        "read_async",
        "nav_feedback",
        "read_feedback_again",
        "nav_async_again",
        "finish",
    ]
    states: list[dict[str, Any]] = []

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        states.append(state)
        elements = state.get("page", {}).get("elements", [])

        def by_label(label: str) -> dict[str, Any]:
            return next(item for item in elements if item.get("label") == label)

        step = calls.pop(0) if calls else "finish"
        if step in ("read_feedback", "read_feedback_again"):
            action = {"action": "read", "index": by_label("读取反馈值")["index"]}
        elif step == "read_async":
            action = {"action": "read", "index": by_label("已到达异步页面")["index"]}
        elif step in ("nav_async", "nav_async_again"):
            action = {"action": "navigate", "path": "/async"}
        elif step == "nav_feedback":
            action = {"action": "navigate", "path": "/feedback"}
        else:
            action = {
                "action": "finish",
                "goal_reached": True,
                "basis": "已读到并记住反馈值 READ-4242",
            }
        return json.dumps(action, ensure_ascii=False)

    model_server.responder = responder
    saved = await _save_request(
        client,
        "read-feedback-survives-navigation",
        {
            "url": f"{health_site.origin}/feedback",
            "goal": "读取反馈值并转页后据此结束",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 12, "max_model_calls": 10, "max_duration_ms": 45_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
    assert detail["execution"]["progress"]["model_calls"] == 7
    assert calls == [], calls
    assert len(states) == 7

    after_read = states[1]
    read_entries = [
        entry for entry in after_read.get("recent_actions", []) if entry.get("action") == "read"
    ]
    assert read_entries, after_read
    assert read_entries[-1]["read_value"] == "反馈值 READ-4242"
    assert "feedback-value" in read_entries[-1]["target"]
    assert read_entries[-1]["evidence_step"] >= 1
    assert read_entries[-1]["page_change"]["changed"] is False

    after_navigation = states[2]
    assert after_navigation["page"]["url_path"] == "/async"
    carried_reads = [
        entry
        for entry in after_navigation.get("recent_actions", [])
        if entry.get("action") == "read" and entry.get("read_value") == "反馈值 READ-4242"
    ]
    assert carried_reads, "跨页后模型仍应看到之前的读取结果"
    assert after_navigation["page"]["url_path"] != "/feedback"
    navigate_entries = [
        entry
        for entry in after_navigation.get("recent_actions", [])
        if entry.get("action") == "open" and entry.get("target") == "/async"
    ]
    assert navigate_entries and navigate_entries[-1]["page_change"]["changed"] is True

    final_state = states[-1]
    history = final_state["recent_actions"]
    assert len(history) == 6, history
    assert [entry["evidence_step"] for entry in history] == sorted(
        entry["evidence_step"] for entry in history
    )
    assert any(entry.get("read_value") == "反馈值 READ-4242" for entry in history)
    assert all("index" not in entry for entry in history)
    assert "index" not in json.dumps(history, ensure_ascii=False)
    assert final_state["page"]["url_path"] == "/async"

    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    assert exploration["stop_reason"] == "GOAL_REACHED"
    stats = health_site.stats()
    assert stats["writes"] == []
    assert all(request.startswith("GET ") for request in stats["requests"])


async def test_repeated_cycle_stops_without_duplicate_effect(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        entry_path="/",
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    model_calls: list[dict[str, Any]] = []

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        model_calls.append(state)
        elements = state.get("page", {}).get("elements", [])
        cycle_index = len(model_calls) - 1
        target_label = "循环写入" if cycle_index % 2 == 0 else "循环空转"
        element = next(item for item in elements if item.get("label") == target_label)
        return json.dumps({"action": "click", "index": element["index"]}, ensure_ascii=False)

    model_server.responder = responder
    saved = await _save_request(
        client,
        "repeated-cycle-no-duplicate",
        {
            "url": f"{health_site.origin}/cycle",
            "goal": "反复点击循环按钮时停止且不重复写入",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 10, "max_model_calls": 8, "max_duration_ms": 45_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "NO_PROGRESS", detail["execution"]
    assert detail["execution"]["stop_detail"] == "REPEATED_CYCLE"
    assert detail["execution"]["progress"]["model_calls"] == 3
    assert len(model_server.requests) == 3
    last_prompt = model_server.requests[-1]["messages"][-1]["content"]
    assert "换一种做法" in last_prompt

    listed = (await client.get("/api/v1/exploration-requests")).json()
    listed_item = next(item for item in listed["items"] if item["id"] == saved["id"])
    assert "timeline" not in listed_item["execution"]["progress"]
    assert listed_item["execution"]["progress"]["steps"] >= 2

    timeline = detail["execution"]["progress"]["timeline"]
    assert [item["seq"] for item in timeline] == list(range(1, len(timeline) + 1))
    timeline_keys = [
        (item["kind"], item["action"], item["target"], item["detail"], item.get("evidence_step"))
        for item in timeline
    ]
    assert len(timeline_keys) == len(set(timeline_keys))
    assert any(item["action"] == "click" and "cycle-write" in item["target"] for item in timeline)
    assert any(item["kind"] == "stop" and item["action"] == "NO_PROGRESS" for item in timeline)
    assert "index" not in json.dumps(timeline, ensure_ascii=False)

    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    assert exploration["stop_reason"] == "NO_PROGRESS"
    stats = health_site.stats()
    assert stats["writes"].count("POST /write") == 1
    assert stats["writes"] == ["POST /write"]

    review = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对循环停止且只执行一次写入"},
    )
    assert review.status_code == 201, review.text
    reviewed = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    assert [item["action"] for item in reviewed["safe_actions"]] == ["open", "click", "click"]
    assert reviewed["safe_actions"][1]["locator"]["testid"] == "cycle-write"
    assert reviewed["safe_actions"][2]["locator"]["testid"] == "cycle-noop"


async def test_changed_control_counts_as_progress(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        entry_path="/",
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    calls = [
        ("select", "bj"),
        ("select", "sh"),
        ("select", "bj"),
        ("check", True),
        ("check", False),
        ("check", True),
        ("finish", None),
    ]
    states: list[dict[str, Any]] = []

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        states.append(state)
        elements = state.get("page", {}).get("elements", [])
        kind, value = calls.pop(0) if calls else ("finish", None)
        if kind == "select":
            element = next(item for item in elements if item.get("label") == "城市选择")
            action = {"action": "select", "index": element["index"], "value": value}
        elif kind == "check":
            element = next(item for item in elements if item.get("label") == "同意选项")
            action = {"action": "check", "index": element["index"], "checked": value}
        else:
            action = {
                "action": "finish",
                "goal_reached": True,
                "basis": "已改变选项和勾选状态",
            }
        return json.dumps(action, ensure_ascii=False)

    model_server.responder = responder
    saved = await _save_request(
        client,
        "changed-control-counts-as-progress",
        {
            "url": f"{health_site.origin}/feedback",
            "goal": "改变选项与勾选状态并确认算作进展",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 12, "max_model_calls": 10, "max_duration_ms": 45_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
    assert detail["execution"]["progress"]["model_calls"] == 7
    assert calls == [], calls
    assert len(states) == 7

    final_history = states[-1]["recent_actions"]
    assert len(final_history) == 6
    assert all(entry["page_change"]["changed"] is True for entry in final_history)
    assert [entry["action"] for entry in final_history] == [
        "select",
        "select",
        "select",
        "check",
        "check",
        "check",
    ]

    timeline = detail["execution"]["progress"]["timeline"]
    assert any(item["action"] == "select" and item["evidence_step"] for item in timeline)
    assert any(item["action"] == "check" and item["evidence_step"] for item in timeline)
    assert any(item["kind"] == "stop" and item["action"] == "GOAL_REACHED" for item in timeline)
    assert not any(item["action"] == "NO_PROGRESS" for item in timeline)

    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    actions = [step["facts"].get("action") for step in exploration["steps"]]
    assert actions.count("select") == 3
    assert actions.count("check") == 3
    assert exploration["stop_reason"] == "GOAL_REACHED"
    stats = health_site.stats()
    assert stats["writes"] == []


async def test_stale_index_and_unexecuted_observation_failure_are_corrected(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.execution.adapters.browser import HostedExecutorClient
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        entry_path="/",
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    original_execute = HostedExecutorClient.execute
    failed_once = {"done": False}

    def execute_failing_first_read(
        self: HostedExecutorClient, session_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        data = original_execute(self, session_id, payload)
        action = payload.get("action") if isinstance(payload, dict) else None
        result = data.get("result") if isinstance(data, dict) else None
        if (
            not failed_once["done"]
            and isinstance(action, dict)
            and action.get("type") == "read"
            and isinstance(result, dict)
            and result.get("ok") is True
        ):
            failed_once["done"] = True
            data = {
                **data,
                "result": {
                    "ok": False,
                    "code": "TARGET_NOT_FOUND",
                    "detail": "模拟未执行的读取失败",
                },
            }
        return data

    monkeypatch.setattr(HostedExecutorClient, "execute", execute_failing_first_read)

    calls = ["stale_index", "failing_read", "valid_read", "finish"]
    states: list[dict[str, Any]] = []

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        states.append(state)
        elements = state.get("page", {}).get("elements", [])
        step = calls.pop(0) if calls else "finish"
        if step == "stale_index":
            action = {"action": "read", "index": 999}
        elif step in ("failing_read", "valid_read"):
            element = next(item for item in elements if item.get("label") == "读取反馈值")
            action = {"action": "read", "index": element["index"]}
        else:
            action = {
                "action": "finish",
                "goal_reached": True,
                "basis": "纠正后读到反馈值 READ-4242",
            }
        return json.dumps(action, ensure_ascii=False)

    model_server.responder = responder
    saved = await _save_request(
        client,
        "stale-index-observation-failure",
        {
            "url": f"{health_site.origin}/feedback",
            "goal": "纠正失效索引和未执行读取失败",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 8, "max_model_calls": 6, "max_duration_ms": 45_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
    assert detail["execution"]["progress"]["model_calls"] == 4
    assert calls == [], calls
    assert len(states) == 4

    rejected_history = states[1]["recent_actions"]
    assert any(
        entry["action"] == "read" and "当次页面快照" in (entry.get("failure") or "")
        for entry in rejected_history
    )
    failure_history = states[2]["recent_actions"]
    assert any(
        entry.get("ok") is False and "TARGET_NOT_FOUND" in (entry.get("failure") or "")
        for entry in failure_history
    )
    assert "999" not in json.dumps(rejected_history, ensure_ascii=False)
    assert any(
        entry.get("read_value") == "反馈值 READ-4242" for entry in states[3]["recent_actions"]
    )

    timeline = detail["execution"]["progress"]["timeline"]
    assert any(item["kind"] == "notice" and item["action"] == "rejected" for item in timeline)
    assert any(
        item["kind"] == "action"
        and item["action"] == "read"
        and "TARGET_NOT_FOUND" in item["detail"]
        for item in timeline
    )

    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    failed_reads = [
        step
        for step in exploration["steps"]
        if step["facts"].get("action") == "read" and step["facts"].get("ok") is False
    ]
    assert len(failed_reads) == 1
    assert failed_reads[0]["facts"]["code"] == "TARGET_NOT_FOUND"
    assert any(
        step["facts"].get("action") == "read" and step["facts"].get("text") == "反馈值 READ-4242"
        for step in exploration["steps"]
    )
    assert health_site.stats()["writes"] == []


async def test_uncertain_write_stops_immediately_without_resend(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.execution.adapters.browser import HostedExecutorClient
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    await _configure_site(
        monkeypatch,
        site_origin=health_site.origin,
        entry_path="/",
        capture={"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    )

    original_execute = HostedExecutorClient.execute

    def execute_uncertain_write(
        self: HostedExecutorClient, session_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        data = original_execute(self, session_id, payload)
        action = payload.get("action") if isinstance(payload, dict) else None
        result = data.get("result") if isinstance(data, dict) else None
        if (
            isinstance(action, dict)
            and action.get("type") == "click"
            and isinstance(result, dict)
            and result.get("ok") is True
        ):
            data = {
                **data,
                "result": {
                    "ok": False,
                    "code": "ACTION_FAILED",
                    "detail": "点击后响应超时",
                },
            }
        return data

    monkeypatch.setattr(HostedExecutorClient, "execute", execute_uncertain_write)

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        elements = state.get("page", {}).get("elements", [])
        element = next(item for item in elements if item.get("label") == "循环写入")
        return json.dumps({"action": "click", "index": element["index"]}, ensure_ascii=False)

    model_server.responder = responder
    saved = await _save_request(
        client,
        "uncertain-write-immediate-stop",
        {
            "url": f"{health_site.origin}/cycle",
            "goal": "写动作结果未知时立即停止",
            "authorized_origins": [health_site.origin],
            "target_id": "health",
            "budget": {"max_steps": 8, "max_model_calls": 6, "max_duration_ms": 45_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "EXECUTION_ERROR"
    assert detail["execution"]["stop_detail"] == "EFFECT_UNKNOWN"
    assert detail["execution"]["progress"]["model_calls"] == 1
    assert len(model_server.requests) == 1
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    assert any("结果未知" in note for note in exploration["missing_evidence"])
    assert health_site.stats()["writes"].count("POST /write") == 1
    timeline = detail["execution"]["progress"]["timeline"]
    assert any(item["kind"] == "stop" and item["action"] == "EXECUTION_ERROR" for item in timeline)


async def test_uncertain_write_stops_without_replay(
    client: AsyncClient,
    browser_executor: dict[str, Any],
    model_server: _ModelServer,
    health_site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.execution.adapters.browser import ExecutorClientError, HostedExecutorClient
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        "id": "checkout-site",
        "name": "结算测试站",
        "entry_url": f"{health_site.origin}/checkout",
        "allowed_origins": [health_site.origin],
        "dependency_origins": [],
        "login_mode": "none",
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])

    original_execute = HostedExecutorClient.execute

    def lose_response_after_write(
        self: HostedExecutorClient, session_id: str, payload: dict[str, Any]
    ) -> dict[str, Any]:
        data = original_execute(self, session_id, payload)
        action = payload.get("action") if isinstance(payload, dict) else None
        if isinstance(action, dict) and action.get("type") == "click":
            raise ExecutorClientError("EXECUTOR_UNAVAILABLE", "提交后连接中断")
        return data

    monkeypatch.setattr(HostedExecutorClient, "execute", lose_response_after_write)

    def responder(body: dict[str, Any]) -> str:
        messages = body.get("messages", [])
        prompt = messages[-1].get("content", "") if messages else ""
        start = prompt.find("{")
        state = json.loads(prompt[start:]) if start >= 0 else {}
        elements = state.get("page", {}).get("elements", [])
        element = next(
            (item for item in elements if item.get("label") == "提交订单"),
            None,
        )
        if element is None:
            return json.dumps(
                {"action": "finish", "goal_reached": False, "basis": "缺少提交订单"},
                ensure_ascii=False,
            )
        return json.dumps({"action": "click", "index": element["index"]}, ensure_ascii=False)

    model_server.responder = responder
    saved = await _save_request(
        client,
        "uncertain-write-disconnect-no-replay",
        {
            "url": f"{health_site.origin}/checkout",
            "goal": "提交订单后失联时标记结果未知且不重放",
            "authorized_origins": [health_site.origin],
            "target_id": "checkout-site",
            "budget": {"max_steps": 8, "max_model_calls": 6, "max_duration_ms": 45_000},
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration("explore-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_exploration_lease(lease)

    detail = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "EXECUTION_ERROR"
    assert detail["execution"]["stop_detail"] == "EFFECT_UNKNOWN"
    assert detail["execution"]["progress"]["model_calls"] == 1
    assert len(model_server.requests) == 1
    exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
    missing = " ".join(exploration["missing_evidence"])
    assert "结果未知" in missing and "EXECUTOR_UNAVAILABLE" in missing and "连接中断" in missing
    policy_steps = [step for step in exploration["steps"] if step["source"] == "policy"]
    assert policy_steps[-1]["facts"]["code"] == "EFFECT_UNKNOWN"
    assert "写动作 click" in policy_steps[-1]["facts"]["detail"]
    assert health_site.stats()["writes"].count("POST /checkout-submit") == 1
    timeline = detail["execution"]["progress"]["timeline"]
    assert any(item["kind"] == "stop" and item["action"] == "EXECUTION_ERROR" for item in timeline)


async def test_late_or_conflicting_reply_cannot_resume(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "exploration_question_wait_timeout_ms", 2000)
    monkeypatch.setattr(settings, "heartbeat_ms", 120)
    monkeypatch.setattr(settings, "lease_ms", 900)
    origin = "http://fake.test"
    target = {
        "id": "question-site",
        "name": "问答探索站",
        "entry_url": f"{origin}/app",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "none",
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])

    async def start_question(
        key: str, replies: list[dict[str, Any]] | None = None
    ) -> tuple[str, _FakeExplorationExecutor, asyncio.Task[Any]]:
        fake = _FakeExplorationExecutor()
        monkeypatch.setattr(settings, "browser_executor_url", fake.url)
        monkeypatch.setattr(settings, "browser_executor_token", fake.token)
        answer = replies or [{"action": "finish", "goal_reached": True, "basis": "已读取"}]
        calls = {"count": 0}

        def responder(body: dict[str, Any]) -> str:
            calls["count"] += 1
            if calls["count"] == 1:
                return json.dumps(
                    {
                        "action": "ask_user",
                        "question": "要操作哪个项目？",
                        "reason": "目标未指定项目",
                        "options": ["项目甲", "项目乙"],
                    },
                    ensure_ascii=False,
                )
            next_reply = answer[min(calls["count"] - 2, len(answer) - 1)]
            return json.dumps(next_reply, ensure_ascii=False)

        model_server.responder = responder
        saved = await _save_request(
            client,
            key,
            {
                "url": f"{origin}/app",
                "goal": "根据项目读取应用页",
                "authorized_origins": [origin],
                "target_id": "question-site",
                "budget": {
                    "max_steps": 6,
                    "max_model_calls": 6,
                    "max_duration_ms": 20_000,
                    "max_auto_duration_ms": 2_500,
                },
            },
        )
        started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
        assert started.status_code == 202, started.text
        lease = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
        )
        assert lease is not None
        task = asyncio.create_task(process_exploration_lease(lease))
        return saved["id"], fake, task

    async def wait_question(request_id: str) -> dict[str, Any]:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            attention = fetched.get("attention")
            if isinstance(attention, dict) and attention.get("kind") == "question":
                return fetched
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        raise AssertionError("探索未进入待补充信息")

    # 等待超时：旧页面答复无法复活任务；等待期间续租、无模型调用与自动动作。
    request_timeout, fake_timeout, task_timeout = await start_question("question-timeout")
    try:
        detail = await wait_question(request_timeout)
        attention = detail["attention"]
        assert detail["stage"] == "WAITING_INFO"
        initial_lease = detail["execution"]["lease_until_ms"]
        assert initial_lease is not None
        await asyncio.sleep(0.35)
        during = (await client.get(f"/api/v1/exploration-requests/{request_timeout}")).json()
        assert during["execution"]["lease_until_ms"] >= initial_lease
        assert len(model_server.requests) == 1, "等待期间不得再次调用模型"
        assert [action["type"] for action in fake_timeout.action_calls] == ["open"]
        await asyncio.wait_for(task_timeout, timeout=10)
        final = (await client.get(f"/api/v1/exploration-requests/{request_timeout}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "USER_INPUT_REQUIRED", final["execution"]
        assert final["execution"]["stop_detail"] == "QUESTION_TIMEOUT", final["execution"]
        assert final["attention"] is None
        assert len(model_server.requests) == 1
        late = await client.post(
            f"/api/v1/exploration-requests/{request_timeout}/interactions/"
            f"{attention['interaction_id']}/reply",
            json={"intent": "answer", "text": "项目乙"},
        )
        assert late.status_code == 410, late.text
        assert late.json()["code"] == "INTERACTION_EXPIRED"
        after = (await client.get(f"/api/v1/exploration-requests/{request_timeout}")).json()
        assert after["execution"]["stop_detail"] == "QUESTION_TIMEOUT"
        assert len(model_server.requests) == 1, "过期答复不得唤醒模型"
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        assert any(step["facts"].get("action") == "open" for step in exploration["steps"])
        assert "等待补充信息超时" in " ".join(exploration["missing_evidence"])
    finally:
        fake_timeout.close()

    # 取消优先：等待中取消后答复失效，不恢复执行。
    cancel_base = len(model_server.requests)
    request_cancel, fake_cancel, task_cancel = await start_question("question-cancel")
    try:
        detail = await wait_question(request_cancel)
        attention = detail["attention"]
        cancelled = await client.post(f"/api/v1/exploration-requests/{request_cancel}/cancel")
        assert cancelled.status_code == 200, cancelled.text
        assert cancelled.json()["stage"] == "STOPPING", cancelled.json()
        assert cancelled.json()["attention"] is None
        await asyncio.wait_for(task_cancel, timeout=10)
        final = (await client.get(f"/api/v1/exploration-requests/{request_cancel}")).json()
        assert final["execution"]["state"] == "CANCELLED", final
        assert final["execution"]["stop_reason"] == "CANCELLED"
        assert len(model_server.requests) == cancel_base + 1
        late = await client.post(
            f"/api/v1/exploration-requests/{request_cancel}/interactions/"
            f"{attention['interaction_id']}/reply",
            json={"intent": "answer", "text": "项目甲"},
        )
        assert late.status_code == 410, late.text
        assert late.json()["code"] == "INTERACTION_CANCELLED"
        after = (await client.get(f"/api/v1/exploration-requests/{request_cancel}")).json()
        assert after["execution"]["state"] == "CANCELLED"
        assert len(model_server.requests) == cancel_base + 1
    finally:
        fake_cancel.close()

    # 双窗口同时回答只有一个生效，相同重试幂等，不同答复冲突；等待计入人工时间。
    race_base = len(model_server.requests)
    request_race, fake_race, task_race = await start_question("question-race")
    try:
        detail = await wait_question(request_race)
        interaction_id = detail["attention"]["interaction_id"]
        reply_url = (
            f"/api/v1/exploration-requests/{request_race}/interactions/{interaction_id}/reply"
        )
        await asyncio.sleep(0.8)
        payload_a = {"intent": "answer", "text": "项目甲"}
        payload_b = {"intent": "answer", "text": "项目乙"}
        first, second = await asyncio.gather(
            client.post(reply_url, json=payload_a),
            client.post(reply_url, json=payload_b),
        )
        statuses = sorted([first.status_code, second.status_code])
        assert statuses == [200, 409], (first.text, second.text)
        loser = second if first.status_code == 200 else first
        winner_payload = payload_a if first.status_code == 200 else payload_b
        assert loser.json()["code"] == "INTERACTION_CONFLICT"
        accepted = await client.post(reply_url, json=winner_payload)
        assert accepted.status_code == 200, accepted.text
        await asyncio.wait_for(task_race, timeout=10)
        final = (await client.get(f"/api/v1/exploration-requests/{request_race}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert len(model_server.requests) == race_base + 2, len(model_server.requests)
        prompt = model_server.requests[-1]["messages"][-1]["content"]
        state = json.loads(prompt[prompt.find("{") :])
        answered = state["answered_questions"]
        assert len(answered) == 1
        assert answered[0]["question"] == "要操作哪个项目？"
        assert answered[0]["answer"] in ("项目甲", "项目乙")
        assert state["goal"] == "根据项目读取应用页"
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        summaries = [step for step in exploration["steps"] if step["source"] == "interaction"]
        assert len(summaries) == 1
        assert summaries[0]["facts"]["answer"] == answered[0]["answer"]
        # 等待 0.8 秒计入人工时间，不扣减自动执行预算。
        assert state["remaining_budget"]["duration_ms"] <= 2_500
        assert state["remaining_budget"]["duration_ms"] > 2_000
        stale = await client.post(reply_url, json={"intent": "end"})
        assert stale.status_code == 409, stale.text
        assert stale.json()["code"] == "INTERACTION_CONFLICT"
    finally:
        fake_race.close()

    # 用户明确结束补充信息：保留已发生进展，不再调用模型。
    end_base = len(model_server.requests)
    request_end, fake_end, task_end = await start_question("question-end")
    try:
        detail = await wait_question(request_end)
        interaction_id = detail["attention"]["interaction_id"]
        reply_url = (
            f"/api/v1/exploration-requests/{request_end}/interactions/{interaction_id}/reply"
        )
        ended = await client.post(reply_url, json={"intent": "end", "text": "无法提供"})
        assert ended.status_code == 200, ended.text
        ended_retry = await client.post(reply_url, json={"intent": "end", "text": "无法提供"})
        assert ended_retry.status_code == 200, ended_retry.text
        await asyncio.wait_for(task_end, timeout=10)
        final = (await client.get(f"/api/v1/exploration-requests/{request_end}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "USER_INPUT_REQUIRED", final["execution"]
        assert final["execution"]["stop_detail"] == "USER_ENDED", final["execution"]
        assert final["attention"] is None
        assert len(model_server.requests) == end_base + 1
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        assert any(step["facts"].get("action") == "open" for step in exploration["steps"])
        summaries = [step for step in exploration["steps"] if step["source"] == "interaction"]
        assert len(summaries) == 1
        assert summaries[0]["facts"]["intent"] == "end"
        assert summaries[0]["facts"]["answer"] == "无法提供"
    finally:
        fake_end.close()

    # 任务不存在或不匹配的交互编号返回 404，不对其他任务生效。
    saved = await _save_request(
        client,
        "question-missing",
        {
            "url": f"{origin}/app",
            "goal": "缺少交互编号",
            "authorized_origins": [origin],
            "target_id": "question-site",
        },
    )
    missing = await client.post(
        f"/api/v1/exploration-requests/{saved['id']}/interactions/int_missing/reply",
        json={"intent": "answer", "text": "项目甲"},
    )
    assert missing.status_code == 404, missing.text


async def test_clarification_never_collects_login_input(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.browser_handoff import finish_login_handoff
    from test_lens.exploration.execution import claim_next_exploration
    from test_lens.exploration.runner import process_exploration_lease
    from test_lens.shared.clock import now_ms

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    origin = "http://fake.test"
    target = {
        "id": "login-question-site",
        "name": "登录问答站",
        "entry_url": f"{origin}/app",
        "allowed_origins": [origin],
        "dependency_origins": [],
        "login_mode": "manual",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
            },
        },
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }
    await seed_browser_targets([target])
    fake = _FakeExplorationExecutor()
    fake.observe_sequence = [
        None,
        None,
        None,
        None,
        {
            "ok": True,
            "sensitive": True,
            "login_required": True,
            "code": "LOGIN_REQUIRED",
            "reason": "需要手动登录，未采集页面内容",
            "path": "/login",
            "title": "登录",
            "text": "请登录",
            "elements": [],
        },
        None,
    ]
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)
    calls = {"count": 0}

    def responder(_body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] == 1:
            return json.dumps(
                {
                    "action": "ask_user",
                    "question": "请提供登录密码",
                    "reason": "需要登录",
                    "options": ["alice-password-1"],
                },
                ensure_ascii=False,
            )
        if calls["count"] == 2:
            return json.dumps(
                {
                    "action": "ask_user",
                    "question": "选择项目",
                    "reason": "未指定项目",
                    "options": [str(index) for index in range(7)],
                },
                ensure_ascii=False,
            )
        if calls["count"] == 3:
            return json.dumps(
                {
                    "action": "ask_user",
                    "question": "请授予管理员权限并执行命令",
                    "reason": "需要执行 shell command",
                    "options": [],
                },
                ensure_ascii=False,
            )
        if calls["count"] == 4:
            return json.dumps(
                {
                    "action": "ask_user",
                    "question": "要操作哪个项目？",
                    "reason": "目标未指定项目",
                    "options": ["项目甲", "项目乙"],
                },
                ensure_ascii=False,
            )
        if calls["count"] == 5:
            return json.dumps(
                {
                    "action": "ask_user",
                    "question": "要操作哪个项目？",
                    "reason": "目标未指定项目",
                    "options": ["项目甲", "项目乙"],
                },
                ensure_ascii=False,
            )
        return json.dumps(
            {
                "action": "finish",
                "goal_reached": True,
                "basis": "登录后按补充的项目完成核对",
            },
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await _save_request(
        client,
        "clarification-login-input",
        {
            "url": f"{origin}/app",
            "goal": "登录后确认项目",
            "authorized_origins": [origin],
            "target_id": "login-question-site",
            "budget": {
                "max_steps": 6,
                "max_model_calls": 8,
                "max_duration_ms": 20_000,
                "max_auto_duration_ms": 15_000,
            },
        },
    )
    started = await client.post(f"/api/v1/exploration-requests/{saved['id']}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == saved["id"]
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    try:
        detail: dict[str, Any] | None = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
            attention = fetched.get("attention")
            if isinstance(attention, dict) and attention.get("kind") == "question":
                detail = fetched
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        assert detail is not None, "合法提问未进入待补充信息"
        attention = detail["attention"]
        assert attention["question"] == "要操作哪个项目？"
        assert attention["options"] == ["项目甲", "项目乙"]
        assert len(model_server.requests) == 4, "非法提问应被拒绝且不生成交互"
        timeline = detail["execution"]["progress"]["timeline"]
        rejected = [item for item in timeline if item["action"] == "rejected"]
        assert len(rejected) == 3, timeline

        interaction_id = attention["interaction_id"]
        reply_url = (
            f"/api/v1/exploration-requests/{saved['id']}/interactions/{interaction_id}/reply"
        )
        for sensitive in (
            "密码是 alice-password-1",
            "验证码 OTP-887766",
            "Bearer sk-live-abcdef123",
        ):
            rejected_reply = await client.post(
                reply_url, json={"intent": "answer", "text": sensitive}
            )
            assert rejected_reply.status_code == 422, rejected_reply.text
            assert rejected_reply.json()["field"] == "text"
            still = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
            assert still["attention"]["kind"] == "question"
            assert still["attention"]["interaction_id"] == interaction_id
        assert len(model_server.requests) == 4, "被拒绝的答复不得唤醒模型"

        accepted = await client.post(reply_url, json={"intent": "answer", "text": "项目乙"})
        assert accepted.status_code == 200, accepted.text

        login_ref: dict[str, Any] | None = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            response = await client.get(
                f"/api/v1/exploration-requests/{saved['id']}/browser-session"
            )
            if response.status_code == 200:
                data = response.json()
                if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                    login_ref = data
                    break
            await asyncio.sleep(0.05)
        assert login_ref is not None, "回答后进入登录页应先走专用登录接管"
        waiting = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert waiting["stage"] == "WAITING_LOGIN", waiting
        assert waiting["attention"]["kind"] == "login"
        assert len(model_server.requests) == 4, "登录接管期间不得调用模型"
        assert waiting["execution"]["progress"]["model_calls"] == 4

        await finish_login_handoff(login_ref["session_id"], verified=True, now=now_ms())
        await asyncio.wait_for(task, timeout=15)
        final = (await client.get(f"/api/v1/exploration-requests/{saved['id']}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert len(model_server.requests) == 6, len(model_server.requests)
        prompt = model_server.requests[-1]["messages"][-1]["content"]
        state = json.loads(prompt[prompt.find("{") :])
        assert state["goal"] == "登录后确认项目"
        assert state["answered_questions"] == [{"question": "要操作哪个项目？", "answer": "项目乙"}]
        repeated_timeline = final["execution"]["progress"]["timeline"]
        repeated = [
            item
            for item in repeated_timeline
            if item["action"] == "rejected" and "已有答复" in item["detail"]
        ]
        assert len(repeated) == 1, repeated_timeline
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        summaries = [step for step in exploration["steps"] if step["source"] == "interaction"]
        assert len(summaries) == 1
        assert summaries[0]["facts"]["answer"] == "项目乙"
        assert any("登录" in note for note in exploration["missing_evidence"])
        assert not any(
            step["facts"].get("action") == "ask_user" and step["source"] != "interaction"
            for step in exploration["steps"]
        )
        leaked = json.dumps(
            {
                "requests": model_server.requests,
                "exploration": exploration,
                "task": final,
            },
            ensure_ascii=False,
        )
        for marker in (
            "alice-password-1",
            "OTP-887766",
            "sk-live-abcdef123",
            "LOGIN-REDIRECT-SECRET",
            "sid-",
        ):
            assert marker not in leaked, f"敏感输入不得泄露: {marker}"
        assert "请提供登录密码" not in json.dumps(
            {"exploration": exploration, "task": final}, ensure_ascii=False
        )
    finally:
        fake.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{saved['id']}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
