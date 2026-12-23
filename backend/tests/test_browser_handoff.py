"""Manual login handoff: single controller, reconnect generations, identity and timeout."""

from __future__ import annotations

import asyncio
import contextlib
import http.server
import json
import os
import secrets
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

import pytest
import uvicorn
import websockets
from conftest import create_build, create_environment, create_system, save_suite
from httpx import AsyncClient
from sqlalchemy import text
from websockets.exceptions import ConnectionClosed, InvalidStatus

from test_lens.config import settings
from test_lens.execution.scheduler import claim_next
from test_lens.execution.worker import process_lease
from test_lens.exploration.execution import claim_next_exploration
from test_lens.exploration.runner import process_exploration_lease
from test_lens.identity import service as identity_service
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory

ROOT = Path(__file__).resolve().parents[2]
RUNNER_DIR = ROOT / "runner"
EXECUTOR_IMAGE = "test-lens-browser-executor:verify-online-run"


def _free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


def _fetch_json(url: str, *, token: str | None = None, timeout: float = 2.0) -> tuple[int, Any]:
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


def _post_json(
    url: str, payload: dict[str, Any], *, token: str | None = None, timeout: float = 10.0
) -> tuple[int, Any]:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {"Accept": "application/json", "Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, data=data, method="POST", headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read().decode("utf-8")
            return response.status, json.loads(body) if body else None
    except urllib.error.HTTPError as exc:
        body = exc.read().decode("utf-8")
        try:
            parsed = json.loads(body) if body else None
        except json.JSONDecodeError:
            parsed = body
        return exc.code, parsed


@pytest.fixture(scope="session")
def browser_executor() -> Any:
    build = subprocess.run(
        [
            "docker",
            "build",
            "-q",
            "-f",
            str(RUNNER_DIR / "executor" / "Dockerfile"),
            "--target",
            "executor",
            "-t",
            EXECUTOR_IMAGE,
            str(RUNNER_DIR),
        ],
        capture_output=True,
        text=True,
        timeout=600,
    )
    if build.returncode != 0:
        raise RuntimeError(f"隔离浏览器执行器镜像构建失败: {build.stderr[-1000:]}")
    token = secrets.token_hex(16)
    port = _free_port()
    name = f"tl-handoff-exec-{os.getpid()}-{secrets.token_hex(3)}"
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
            EXECUTOR_IMAGE,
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
            except Exception as exc:  # noqa: BLE001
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
    def __init__(self) -> None:
        self.port = _free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        env = {
            **os.environ,
            "BROWSER_TESTSITE_HOST": "127.0.0.1",
            "BROWSER_TESTSITE_PORT": str(self.port),
        }
        self.proc = subprocess.Popen(
            ["node", str(RUNNER_DIR / "testsite" / "server.mjs"), "normal"],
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
            except Exception:  # noqa: BLE001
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
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)


@pytest.fixture
def site() -> Any:
    served = _TargetSite()
    yield served
    served.close()


class _ModelServer:
    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        self.request_times: list[int] = []
        self.responder: Any = None
        self.states: list[dict[str, Any]] = []
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                outer.requests.append(body)
                outer.request_times.append(now_ms())
                prompt = ""
                messages = body.get("messages", [])
                if messages:
                    prompt = messages[-1].get("content", "")
                start = prompt.find("{")
                state = json.loads(prompt[start:]) if start >= 0 else {}
                outer.states.append(state)
                if outer.responder is not None:
                    content = outer.responder(state, body)
                else:
                    page = state.get("page", {})
                    elements = page.get("elements", [])
                    picked = next(
                        (
                            element
                            for element in elements
                            if isinstance(element, dict)
                            and isinstance(element.get("label"), str)
                            and element["label"].startswith("tab-")
                        ),
                        None,
                    )
                    feedback = state.get("previous_action_result") or ""
                    if picked is not None and "read" not in feedback:
                        content = json.dumps(
                            {"action": "read", "index": picked["index"]}, ensure_ascii=False
                        )
                    elif "应用标记" in (page.get("text") or ""):
                        content = json.dumps(
                            {
                                "action": "finish",
                                "goal_reached": True,
                                "basis": "已读到登录后同一标签页标记",
                            },
                            ensure_ascii=False,
                        )
                    else:
                        content = json.dumps(
                            {"action": "finish", "goal_reached": False, "basis": "未看到应用页"},
                            ensure_ascii=False,
                        )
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
        self._server.daemon_threads = True
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)
        self._thread.start()

    def close(self) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)


@pytest.fixture
def model_server() -> Any:
    server = _ModelServer()
    yield server
    server.close()


@pytest.fixture
def browser_runtime(
    browser_executor: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> dict[str, Any]:
    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    return browser_executor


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


def _login_target(
    site_origin: str, *, account: str = "alice", workspace: str = "测试空间"
) -> dict[str, Any]:
    return {
        "id": "login-site",
        "name": "隔离登录站",
        "entry_url": f"{site_origin}/login",
        "allowed_origins": [site_origin],
        "dependency_origins": [],
        "login_mode": "manual",
        "system_id": "test-lens",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [site_origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": account,
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": workspace,
            },
        },
    }


def _suite(tag: str) -> dict[str, Any]:
    return {
        "name": "登录后核对标记",
        "goal": "同页登录后核对同一标签页标记与应用标记。",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "login",
                "name": "登录流程",
                "rows": [
                    {
                        "id": "flow",
                        "values": {
                            "path": f"/login?tag={tag}",
                            "tag": tag,
                            "expected": "应用标记",
                        },
                    }
                ],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": {"$": "row.path"}},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "tag",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "tab-tag"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "marker",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "app-marker"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "tag_text",
                        "actual": "facts.tag.text",
                        "op": "eq",
                        "expected": {"$": "row.tag"},
                        "block": True,
                    },
                    {
                        "id": "marker_text",
                        "actual": "facts.marker.text",
                        "op": "eq",
                        "expected": {"$": "row.expected"},
                        "block": True,
                    },
                ],
            }
        ],
    }


async def _login_web(client_factory: Any, username: str, password: str) -> tuple[AsyncClient, str]:
    http = client_factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    cookie = response.headers["set-cookie"].split(";", 1)[0]
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http, cookie


def _deadline_suite() -> dict[str, Any]:
    return {
        "name": "登录等待后的总期限",
        "goal": "登录后读取标记。",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "login",
                "name": "登录期限",
                "rows": [
                    {
                        "id": "flow",
                        "values": {"path": "/login?tag=deadline", "expected": "ok"},
                    }
                ],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": {"$": "row.path"}},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "marker",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "marker"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "marker_text",
                        "actual": "facts.marker.text",
                        "op": "eq",
                        "expected": {"$": "row.expected"},
                        "block": True,
                    }
                ],
            }
        ],
    }


class _FakeBrowserExecutor:
    """Deterministic private-executor boundary for deadline tests."""

    def __init__(self, *, slow_read_s: float = 0.0) -> None:
        self.slow_read_s = slow_read_s
        self.session_id = "fake_session_1"
        self.task_id: str | None = None
        self.epoch: int | None = None
        self.deadline_ms: int | None = None
        self.lease_until_ms: int | None = None
        self.seq = 0
        self.prepare_deadline_ms: int | None = None
        self.prepare_lease_until_ms: int | None = None
        self.renew_deadlines: list[int] = []
        self.action_log: list[dict[str, Any]] = []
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
                except BrokenPipeError:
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
                        outer.prepare_deadline_ms = outer.deadline_ms
                        outer.prepare_lease_until_ms = outer.lease_until_ms
                        outer.seq = 0
                        payload = {
                            **outer._common(),
                            "seq": 0,
                            "executor": {"version": "fake-executor-1"},
                            "browser_version": "fake-browser-1",
                        }
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/actions":
                    action = body.get("action") or {}
                    with outer._lock:
                        outer.action_log.append(action)
                        call_index = len(outer.action_log)
                        if call_index == 1:
                            outer.seq += 1
                            payload = {
                                **outer._common(),
                                "seq": outer.seq,
                                "result": {
                                    "ok": True,
                                    "login_required": True,
                                    "url": "http://fake.test/login",
                                    "screenshot": {
                                        "status": "MISSING",
                                        "code": "LOGIN_REQUIRED",
                                        "reason": "需要手动登录，未保存截图",
                                    },
                                },
                            }
                        else:
                            slow = outer.slow_read_s
                        # sleep outside lock below
                    if call_index != 1:
                        if slow > 0:
                            time.sleep(slow)
                        with outer._lock:
                            outer.seq += 1
                            payload = {
                                **outer._common(),
                                "seq": outer.seq,
                                "result": {
                                    "ok": True,
                                    "url": "http://fake.test/app",
                                    "text": "ok",
                                    "screenshot": {
                                        "status": "MISSING",
                                        "code": "CAPTURE_UNAVAILABLE",
                                        "reason": "未保存截图",
                                    },
                                },
                            }
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/observe":
                    with outer._lock:
                        outer.seq += 1
                        payload = {
                            **outer._common(),
                            "seq": outer.seq,
                            "result": {
                                "ok": True,
                                "url": "http://fake.test/app",
                                "path": "/app",
                                "title": "应用",
                                "text": "ok",
                                "elements": [],
                            },
                        }
                    self._send(200, payload)
                    return
                if pathname == f"/internal/browser/v1/sessions/{outer.session_id}/renew":
                    with outer._lock:
                        outer.renew_deadlines.append(int(body.get("deadline_ms") or 0))
                        payload = {**outer._common(), "seq": outer.seq}
                    self._send(200, payload)
                    return
                if pathname.startswith(f"/internal/browser/v1/sessions/{outer.session_id}/login/"):
                    with outer._lock:
                        payload = {**outer._common(), "seq": outer.seq}
                    if pathname.endswith("/verify"):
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
        self.url = f"http://127.0.0.1:{self._server.server_address[1]}"
        self.token = "fake-executor-token"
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


def _second_login_suite(tag: str) -> dict[str, Any]:
    return {
        "name": "两次登录核对标记",
        "goal": "同一标签页两次遇到登录页并分别接管后核对应用标记。",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "login",
                "name": "两次登录流程",
                "rows": [
                    {
                        "id": "flow",
                        "values": {
                            "path": f"/login?tag={tag}",
                            "expected": "应用标记",
                        },
                    }
                ],
                "steps": [
                    {
                        "id": "open1",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": {"$": "row.path"}},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "open2",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": {"$": "row.path"}},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "marker",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "app-marker"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "marker_text",
                        "actual": "facts.marker.text",
                        "op": "eq",
                        "expected": {"$": "row.expected"},
                        "block": True,
                    },
                ],
            }
        ],
    }


async def _seed_login_run(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    site_origin: str,
    *,
    tag: str,
    account: str = "alice",
    workspace: str = "测试空间",
    spec: dict[str, Any] | None = None,
) -> dict[str, Any]:
    await create_system(client, "test-lens", "见微测试部署")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(
        client, "browser-login", "登录浏览器", "browser", {"target_id": "login-site"}
    )
    await save_suite(client, "login-check", spec if spec is not None else _suite(tag))
    monkeypatch.setattr(
        settings,
        "browser_targets",
        json.dumps(
            [_login_target(site_origin, account=account, workspace=workspace)], ensure_ascii=False
        ),
    )
    return build


async def _wait_active_session(
    client: AsyncClient,
    run_id: str,
    timeout: float = 15,
    task: asyncio.Task[Any] | None = None,
) -> dict[str, Any]:
    deadline = time.monotonic() + timeout
    last: Any = None
    while time.monotonic() < deadline:
        if task is not None and task.done():
            raise AssertionError(f"任务在进入等待登录前已结束: {last}")
        response = await client.get(f"/api/v1/runs/{run_id}/browser-session")
        if response.status_code == 200:
            data = response.json()
            if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                return data
            last = data
        if response.status_code not in (200, 404):
            last = response.text
        await asyncio.sleep(0.1)
    raise AssertionError(f"未进入等待登录状态: {last}")


async def _start_run(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    site_origin: str,
    *,
    tag: str,
    key: str,
    build_id: str | None = None,
    spec: dict[str, Any] | None = None,
) -> dict[str, Any]:
    if build_id is None:
        build = await _seed_login_run(client, monkeypatch, site_origin, tag=tag, spec=spec)
        build_id = build["id"]
    created = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "test-lens",
            "build_id": build_id,
            "environment_id": "browser-login",
            "suite": {"id": "login-check", "version": 1},
            "repeats": 1,
            "selection": {"kind": "selected", "pairs": [{"case_id": "login", "row_id": "flow"}]},
        },
        headers={"Idempotency-Key": key},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    lease = await claim_next("worker-handoff", now_ms(), accept=lambda item: item.run_id == run_id)
    assert lease is not None
    task = asyncio.create_task(process_lease(lease))
    active = await _wait_active_session(client, run_id)
    return {"run_id": run_id, "task": task, "session": active, "build_id": build_id}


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


async def _expect_closed_or_rejected(
    url: str, headers: dict[str, str], timeout: float = 5.0
) -> None:
    try:
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=timeout)
    except TimeoutError, InvalidStatus, ConnectionClosed, OSError, Exception:
        return
    try:
        raw = await asyncio.wait_for(ws.recv(), timeout=1.5)
    except ConnectionClosed, TimeoutError:
        return
    await ws.close()
    raise AssertionError(f"不应接受连接或发送数据: {raw!r}")


def _input_message(kind: str, seq: int, **fields: Any) -> dict[str, Any]:
    return {"type": "input", "kind": kind, "seq": seq, **fields}


async def _send_input(ws: Any, message: dict[str, Any]) -> None:
    await ws.send(json.dumps(message))
    replies = await _receive_until(ws, lambda m, _all: m.get("type") in ("input_ack", "error"), 5)
    last = replies[-1]
    assert last.get("type") == "input_ack" and last.get("seq") == message["seq"], last


async def _type_login(ws: Any, *, username: str, password: str, start_seq: int = 1) -> int:
    seq = start_seq

    async def click(x: int, y: int) -> None:
        nonlocal seq
        await _send_input(ws, _input_message("click", seq, x=x, y=y))
        seq += 1

    async def text(value: str) -> None:
        nonlocal seq
        await _send_input(ws, _input_message("text", seq, text=value))
        seq += 1

    await click(210, 115)
    await text(username)
    await click(210, 165)
    await text(password)
    await click(160, 268)
    await asyncio.sleep(0.35)
    return seq


async def _cancel_run(client: AsyncClient, run_id: str, task: asyncio.Task[Any]) -> None:
    with contextlib.suppress(Exception):
        await client.post(f"/api/v1/runs/{run_id}/cancel")
    with contextlib.suppress(TimeoutError, asyncio.CancelledError, Exception):
        await asyncio.wait_for(task, timeout=20)
    if not task.done():
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task


async def test_single_controller(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    tag = f"tab-{secrets.token_hex(4)}"
    started = await _start_run(client, monkeypatch, site.origin, tag=tag, key="handoff-single-01")
    owner_http, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    session_id = started["session"]["session_id"]
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    second = None
    try:
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
            # 普通观看连接不能输入。
            await ws.send(json.dumps(_input_message("click", 1, x=10, y=10)))
            err = await _receive_until(ws, lambda m, _all: m.get("type") == "error", 3)
            assert err[-1]["code"] == "READ_ONLY"
            await ws.send(json.dumps({"type": "control_request"}))
            granted = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert granted[-1]["type"] == "control_granted", granted[-1]
            assert granted[-1]["role"] == "controller"
            assert granted[-1]["can_input"] is True
            assert granted[-1]["generation"] == 1

            # 第二连接即使同一发起人也不能同时输入。
            second = await websockets.connect(url, additional_headers=headers, open_timeout=5)
            await _receive_until(second, lambda m, _all: m.get("type") == "hello", 5)
            await second.send(json.dumps({"type": "control_request"}))
            busy = await _receive_until(
                second, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert busy[-1]["type"] == "error" and busy[-1]["code"] == "CONTROLLER_BUSY"

            # 其他登录用户也可以只读观看，但当前控制权仍归第一连接。
            await identity_service.create_user("other", "other-password-1", "usr_other")
            other_http, other_cookie = await _login_web(client_factory, "other", "other-password-1")
            other_ws = await websockets.connect(
                url,
                additional_headers={
                    "Cookie": other_cookie,
                    "Origin": stream_server["origin"],
                },
                open_timeout=5,
            )
            try:
                await _receive_until(other_ws, lambda m, _all: m.get("type") == "hello", 5)
                await other_ws.send(json.dumps({"type": "control_request"}))
                blocked = await _receive_until(
                    other_ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
                )
                assert blocked[-1]["type"] == "error"
                assert blocked[-1]["code"] == "CONTROLLER_BUSY"
            finally:
                await other_ws.close()
            assert (
                await other_http.get(f"/api/v1/runs/{started['run_id']}/browser-session")
            ).status_code == 200

            # 非法序号与越界坐标被拒绝。
            await ws.send(json.dumps(_input_message("click", 5, x=10, y=10)))
            bad_seq = await _receive_until(ws, lambda m, _all: m.get("type") == "error", 3)
            assert bad_seq[-1]["code"] == "INPUT_SEQ_MISMATCH"
            assert bad_seq[-1]["input_seq"] == 0
            await ws.send(json.dumps(_input_message("click", 1, x=5000, y=10)))
            bad_xy = await _receive_until(ws, lambda m, _all: m.get("type") == "error", 3)
            assert bad_xy[-1]["code"] == "INVALID_INPUT"
            assert bad_xy[-1]["input_seq"] == 0

            next_seq = await _type_login(ws, username="alice", password="alice-password-1")
            await ws.send(json.dumps({"type": "control_handoff"}))
            handed = await _receive_until(
                ws,
                lambda m, _all: m.get("type") in ("control_handed_off", "error"),
                10,
            )
            assert handed[-1]["type"] == "control_handed_off", handed[-1]

        finished = await asyncio.wait_for(started["task"], timeout=30)
        assert finished is None
        run = (await client.get(f"/api/v1/runs/{started['run_id']}")).json()
        assert run["state"] == "FINISHED", run
        trials = (await client.get(f"/api/v1/runs/{started['run_id']}/trials")).json()["items"]
        assert trials[0]["verdict"] == "PASS", trials
        stats = site.stats()
        assert stats["writes"] == ["POST /login"], stats
        assert next_seq == 6
        detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
        persisted = json.dumps(detail, ensure_ascii=False)
        for marker in ("alice-password-1", "LOGIN-REDIRECT-SECRET", "sid-"):
            assert marker not in persisted, f"登录数据不得进入试验证据: {marker}"
    finally:
        if second is not None:
            await second.close()
        await _cancel_run(client, started["run_id"], started["task"])


async def test_second_login_wait_takeover(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    tag = f"tab-{secrets.token_hex(4)}"
    started = await _start_run(
        client,
        monkeypatch,
        site.origin,
        tag=tag,
        key="handoff-second-01",
        spec=_second_login_suite(tag),
    )
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    session_id = started["session"]["session_id"]
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    try:
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
            await ws.send(json.dumps({"type": "control_request"}))
            first = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert first[-1]["type"] == "control_granted", first[-1]
            await _type_login(ws, username="alice", password="alice-password-1")
            await ws.send(json.dumps({"type": "control_handoff"}))
            handed = await _receive_until(
                ws,
                lambda m, _all: m.get("type") in ("control_handed_off", "error"),
                10,
            )
            assert handed[-1]["type"] == "control_handed_off", handed[-1]

            # 同一浏览器会话再次进入登录页时必须重新等待并允许再次接管。
            second = await _wait_active_session(client, started["run_id"], task=started["task"])
            assert second["login"]["state"] == "waiting"
            await ws.send(json.dumps({"type": "control_request"}))
            granted = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert granted[-1]["type"] == "control_granted", granted[-1]
            await _type_login(ws, username="alice", password="alice-password-1")
            await ws.send(json.dumps({"type": "control_handoff"}))
            handed_again = await _receive_until(
                ws,
                lambda m, _all: m.get("type") in ("control_handed_off", "error"),
                10,
            )
            assert handed_again[-1]["type"] == "control_handed_off", handed_again[-1]

        finished = await asyncio.wait_for(started["task"], timeout=30)
        assert finished is None
        trial = (await client.get(f"/api/v1/runs/{started['run_id']}/trials")).json()["items"][0]
        assert trial["verdict"] == "PASS", trial
        assert site.stats()["writes"] == ["POST /login", "POST /login"]
    finally:
        await _cancel_run(client, started["run_id"], started["task"])


async def test_previous_controller_cannot_resume(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    tag = f"tab-{secrets.token_hex(4)}"
    started = await _start_run(client, monkeypatch, site.origin, tag=tag, key="handoff-prev-01")
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    session_id = started["session"]["session_id"]
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    try:
        old_ws = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        try:
            await _receive_until(old_ws, lambda m, _all: m.get("type") == "hello", 5)
            await old_ws.send(json.dumps({"type": "control_request"}))
            first = await _receive_until(
                old_ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert first[-1]["type"] == "control_granted" and first[-1]["generation"] == 1
            await _send_input(old_ws, _input_message("click", 1, x=210, y=115))
            await old_ws.send(json.dumps({"type": "control_release"}))
            released = await _receive_until(
                old_ws, lambda m, _all: m.get("type") in ("control_released", "error"), 5
            )
            assert released[-1]["type"] == "control_released"

            async with websockets.connect(
                url, additional_headers=headers, open_timeout=5
            ) as new_ws:
                await _receive_until(new_ws, lambda m, _all: m.get("type") == "hello", 5)
                await new_ws.send(json.dumps({"type": "control_request"}))
                second = await _receive_until(
                    new_ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
                )
                assert second[-1]["type"] == "control_granted"
                assert second[-1]["generation"] == 2

                # 前一代连接不能再输入，也不能继续使用旧序号。
                await old_ws.send(json.dumps(_input_message("click", 2, x=210, y=115)))
                old_reply = await _receive_until(
                    old_ws, lambda m, _all: m.get("type") in ("error", "input_ack"), 3
                )
                assert old_reply[-1]["type"] == "error"
                assert old_reply[-1]["code"] in ("READ_ONLY", "CONTROL_GENERATION_CONFLICT")

                # 断开新控制连接后，同一用户在宽限内重连会再换代。
                await new_ws.close()
            await asyncio.sleep(0.3)
            async with websockets.connect(
                url, additional_headers=headers, open_timeout=5
            ) as reconnect_ws:
                await _receive_until(reconnect_ws, lambda m, _all: m.get("type") == "hello", 5)
                await reconnect_ws.send(json.dumps({"type": "control_reconnect"}))
                reconnected = await _receive_until(
                    reconnect_ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
                )
                assert reconnected[-1]["type"] == "control_granted", reconnected[-1]
                assert reconnected[-1]["generation"] == 3
                assert reconnected[-1]["reconnected"] is True
                next_seq = await _type_login(
                    reconnect_ws, username="alice", password="alice-password-1"
                )
                await reconnect_ws.send(json.dumps({"type": "control_handoff"}))
                handed = await _receive_until(
                    reconnect_ws,
                    lambda m, _all: m.get("type") in ("control_handed_off", "error"),
                    10,
                )
                assert handed[-1]["type"] == "control_handed_off", handed[-1]
                assert next_seq == 6
        finally:
            await old_ws.close()
        finished = await asyncio.wait_for(started["task"], timeout=30)
        assert finished is None
        trials = (await client.get(f"/api/v1/runs/{started['run_id']}/trials")).json()["items"]
        assert trials[0]["verdict"] == "PASS", trials
        assert site.stats()["writes"] == ["POST /login"]
    finally:
        await _cancel_run(client, started["run_id"], started["task"])


async def test_wrong_identity_stays_paused(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    tag = f"tab-{secrets.token_hex(4)}"
    started = await _start_run(client, monkeypatch, site.origin, tag=tag, key="handoff-wrong-01")
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    session_id = started["session"]["session_id"]
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    try:
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
            await ws.send(json.dumps({"type": "control_request"}))
            granted = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert granted[-1]["type"] == "control_granted"
            await _type_login(ws, username="bob", password="bob-password-1")
            await ws.send(json.dumps({"type": "control_handoff"}))
            rejected = await _receive_until(
                ws,
                lambda m, _all: m.get("type") in ("control_handed_off", "error"),
                10,
            )
            assert rejected[-1]["type"] == "error"
            assert rejected[-1]["code"] in ("IDENTITY_MISMATCH", "WORKSPACE_MISMATCH")

            await asyncio.sleep(0.5)
            assert not started["task"].done(), "身份不符不得恢复执行"
            ref = (await client.get(f"/api/v1/runs/{started['run_id']}/browser-session")).json()
            assert ref["login"]["state"] == "waiting"
            assert ref["login"]["reason"] in ("IDENTITY_MISMATCH", "WORKSPACE_MISMATCH")
            run = (await client.get(f"/api/v1/runs/{started['run_id']}")).json()
            assert run["state"] == "RUNNING"
            trials = (await client.get(f"/api/v1/runs/{started['run_id']}/trials")).json()["items"]
            assert trials[0]["state"] == "RUNNING"
            # 交还失败已撤销输入，旧连接不能继续输入。
            await ws.send(json.dumps(_input_message("text", 1, text="x")))
            reply = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("error", "input_ack"), 3
            )
            assert reply[-1]["type"] == "error"
    finally:
        await _cancel_run(client, started["run_id"], started["task"])


async def test_control_expiry_state_persists(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "browser_login_control_timeout_ms", 400)
    tag = f"tab-{secrets.token_hex(4)}"
    started = await _start_run(client, monkeypatch, site.origin, tag=tag, key="handoff-expire-01")
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    session_id = started["session"]["session_id"]
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    try:
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
            await ws.send(json.dumps({"type": "control_request"}))
            granted = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert granted[-1]["type"] == "control_granted", granted[-1]
            expires = granted[-1]["control_expires_ms"]
            await asyncio.sleep(max(0, expires - now_ms()) / 1000 + 0.2)
            await ws.send(json.dumps(_input_message("text", 1, text="x")))
            reply = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("input_ack", "error"), 3
            )
            assert reply[-1]["type"] == "error", reply[-1]
            assert reply[-1]["code"] == "CONTROL_EXPIRED", reply[-1]
        status = await client.get(f"/api/v1/runs/{started['run_id']}/browser-session")
        assert status.status_code == 200, status.text
        login = status.json()["login"]
        assert login["state"] == "waiting", login
        assert login["control_expires_ms"] is None, login
        assert login["reason"] == "CONTROL_EXPIRED", login
        assert login["can_take_over"] is True, login
    finally:
        await _cancel_run(client, started["run_id"], started["task"])


async def test_input_activity_extends_control_window(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "browser_login_control_timeout_ms", 800)
    tag = f"tab-{secrets.token_hex(4)}"
    started = await _start_run(client, monkeypatch, site.origin, tag=tag, key="handoff-slide-01")
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    session_id = started["session"]["session_id"]
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    try:
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
            await ws.send(json.dumps({"type": "control_request"}))
            granted = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert granted[-1]["type"] == "control_granted", granted[-1]
            initial_expires = granted[-1]["control_expires_ms"]
            await asyncio.sleep(0.45)
            await ws.send(json.dumps(_input_message("click", 1, x=210, y=115)))
            ack = await _receive_until(ws, lambda m, _all: m.get("type") == "input_ack", 3)
            assert ack[-1]["input_seq"] == 1, ack[-1]
            extended_expires = ack[-1]["control_expires_ms"]
            assert extended_expires > initial_expires, ack[-1]
            # 超过最初的固定窗口后仍可继续输入，因为输入活动顺延了控制期限。
            await asyncio.sleep(0.45)
            await _send_input(ws, _input_message("click", 2, x=210, y=165))
    finally:
        await _cancel_run(client, started["run_id"], started["task"])


async def test_timeout_frees_slot(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_login_wait_timeout_ms", 600)
    tag = f"tab-{secrets.token_hex(4)}"
    started = await _start_run(client, monkeypatch, site.origin, tag=tag, key="handoff-timeout-01")
    finished = await asyncio.wait_for(started["task"], timeout=20)
    assert finished is None
    run = (await client.get(f"/api/v1/runs/{started['run_id']}")).json()
    assert run["state"] == "FINISHED", run
    trials = (await client.get(f"/api/v1/runs/{started['run_id']}/trials")).json()["items"]
    assert trials[0]["verdict"] == "UNKNOWN", trials
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert detail["result"]["checks"][-1]["reason"] in ("LOGIN_TIMEOUT", "LOGIN_REQUIRED")
    async with async_session_factory() as session:
        row = (
            await session.execute(
                text(
                    "SELECT state, reason FROM browser_login_sessions "
                    "WHERE session_id = :session_id"
                ),
                {"session_id": started["session"]["session_id"]},
            )
        ).first()
    assert row is not None and row.state == "expired" and row.reason == "LOGIN_TIMEOUT"
    status, ready = _fetch_json(
        f"{browser_runtime['url']}/internal/browser/v1/ready",
        token=browser_runtime["token"],
    )
    assert status == 200 and ready.get("slot_available") is True, ready
    # 名额已释放，可以再次建立浏览器会话。
    again = await _start_run(
        client,
        monkeypatch,
        site.origin,
        tag=f"tab-{secrets.token_hex(4)}",
        key="handoff-timeout-02",
        build_id=started["build_id"],
    )
    try:
        assert again["session"]["session_id"] != started["session"]["session_id"]
    finally:
        await _cancel_run(client, again["run_id"], again["task"])


async def test_login_wait_does_not_extend_total_deadline(
    client: AsyncClient,
    client_factory: Any,
    stream_server: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "trial_timeout_ms", 5000)
    monkeypatch.setattr(settings, "browser_login_wait_timeout_ms", 4000)
    fake = _FakeBrowserExecutor(slow_read_s=3.2)
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)
    try:
        build = await _seed_login_run(
            client,
            monkeypatch,
            "http://127.0.0.1:9",
            tag="deadline",
            spec=_deadline_suite(),
        )
        created = await client.post(
            "/api/v1/runs",
            json={
                "system_id": "test-lens",
                "build_id": build["id"],
                "environment_id": "browser-login",
                "suite": {"id": "login-check", "version": 1},
                "repeats": 1,
                "selection": {
                    "kind": "selected",
                    "pairs": [{"case_id": "login", "row_id": "flow"}],
                },
            },
            headers={"Idempotency-Key": "handoff-deadline-01"},
        )
        assert created.status_code == 202, created.text
        run_id = created.json()["id"]
        lease = await claim_next(
            "worker-handoff", now_ms(), accept=lambda item: item.run_id == run_id
        )
        assert lease is not None
        task = asyncio.create_task(process_lease(lease))
        active = await _wait_active_session(client, run_id, task=task)
        deadline_ms = active["deadline_ms"]
        assert active["login"]["total_deadline_ms"] == deadline_ms
        assert fake.prepare_deadline_ms == deadline_ms
        assert fake.prepare_lease_until_ms is not None
        assert fake.prepare_lease_until_ms <= deadline_ms

        # 登录等待占用总期限的一部分；交还后剩余时间只能按原总期限计算。
        await asyncio.sleep(2.4)
        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{active['session_id']}/stream"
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
        run = (await client.get(f"/api/v1/runs/{run_id}")).json()
        assert run["state"] == "FINISHED", run
        trial = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"][0]
        assert trial["verdict"] == "UNKNOWN", trial
        assert trial["reason"] in ("TIMEOUT", "PROTOCOL_ERROR"), trial
        async with async_session_factory() as session:
            row = (
                await session.execute(
                    text("SELECT deadline_ms FROM browser_sessions WHERE session_id = :sid"),
                    {"sid": active["session_id"]},
                )
            ).first()
        assert row is not None and row.deadline_ms == deadline_ms
    finally:
        fake.close()


async def test_login_wait_renewal_keeps_total_deadline(
    client: AsyncClient,
    client_factory: Any,
    stream_server: dict[str, str],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "heartbeat_ms", 200)
    monkeypatch.setattr(settings, "trial_timeout_ms", 5000)
    monkeypatch.setattr(settings, "browser_login_wait_timeout_ms", 4000)
    fake = _FakeBrowserExecutor(slow_read_s=0.4)
    monkeypatch.setattr(settings, "browser_executor_url", fake.url)
    monkeypatch.setattr(settings, "browser_executor_token", fake.token)
    try:
        build = await _seed_login_run(
            client,
            monkeypatch,
            "http://127.0.0.1:9",
            tag="deadline",
            spec=_deadline_suite(),
        )
        created = await client.post(
            "/api/v1/runs",
            json={
                "system_id": "test-lens",
                "build_id": build["id"],
                "environment_id": "browser-login",
                "suite": {"id": "login-check", "version": 1},
                "repeats": 1,
                "selection": {
                    "kind": "selected",
                    "pairs": [{"case_id": "login", "row_id": "flow"}],
                },
            },
            headers={"Idempotency-Key": "handoff-deadline-renew-01"},
        )
        assert created.status_code == 202, created.text
        run_id = created.json()["id"]
        lease = await claim_next(
            "worker-handoff", now_ms(), accept=lambda item: item.run_id == run_id
        )
        assert lease is not None
        task = asyncio.create_task(process_lease(lease))
        active = await _wait_active_session(client, run_id, task=task)
        deadline_ms = active["deadline_ms"]
        assert active["login"]["total_deadline_ms"] == deadline_ms
        assert fake.prepare_deadline_ms == deadline_ms

        await asyncio.sleep(0.5)
        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{active['session_id']}/stream"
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
        run = (await client.get(f"/api/v1/runs/{run_id}")).json()
        assert run["state"] == "FINISHED", run
        trial = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"][0]
        assert trial["verdict"] == "PASS", trial
        assert fake.renew_deadlines, "等待期间与交还后应续租浏览器会话"
        assert set(fake.renew_deadlines) == {deadline_ms}
        async with async_session_factory() as session:
            row = (
                await session.execute(
                    text("SELECT deadline_ms FROM browser_sessions WHERE session_id = :sid"),
                    {"sid": active["session_id"]},
                )
            ).first()
        assert row is not None and row.deadline_ms == deadline_ms
    finally:
        fake.close()


async def test_revoked_exploration_browser_session_reference_rejected(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = _login_target(site.origin)
    monkeypatch.setattr(settings, "browser_targets", json.dumps([target], ensure_ascii=False))
    tag = f"tab-{secrets.token_hex(4)}"
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/login?tag={tag}",
            "goal": "登录后读取应用页的标签页标记",
            "authorized_origins": [site.origin],
            "target_id": "login-site",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
        headers={"Idempotency-Key": "handoff-explore-revoke-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    try:
        ref: dict[str, Any] | None = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            response = await client.get(
                f"/api/v1/exploration-requests/{request_id}/browser-session"
            )
            if response.status_code == 200:
                data = response.json()
                if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                    ref = data
                    break
            await asyncio.sleep(0.05)
        assert ref is not None, "探索未进入等待登录"
        # 真实撤站后，已打开的浏览器会话引用不再可解析。
        monkeypatch.setattr(settings, "browser_targets", "[]")
        revoked = await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        assert revoked.status_code == 404, revoked.text
    finally:
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_exploration_handoff_resumes_same_tab(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(
        settings,
        "browser_targets",
        json.dumps([_login_target(site.origin)], ensure_ascii=False),
    )
    tag = f"tab-{secrets.token_hex(4)}"
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/login?tag={tag}",
            "goal": "登录后读取应用页的标签页标记",
            "authorized_origins": [site.origin],
            "target_id": "login-site",
            "budget": {"max_steps": 5, "max_model_calls": 4, "max_duration_ms": 30_000},
        },
        headers={"Idempotency-Key": "handoff-explore-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    ref: dict[str, Any] | None = None
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        response = await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        if response.status_code == 200:
            data = response.json()
            if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                ref = data
                break
        await asyncio.sleep(0.1)
    assert ref is not None, "探索未进入等待登录"
    assert ref["deadline_ms"] == ref["login"]["total_deadline_ms"]
    assert model_server.requests == [], "等待登录期间不得调用模型"
    # 登录等待消耗的是同一个总期限，交还后模型看到的剩余时长不能把等待时间加回来。
    await asyncio.sleep(1.2)
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    session_id = ref["session_id"]
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    try:
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
            await ws.send(json.dumps({"type": "control_request"}))
            granted = await _receive_until(
                ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
            )
            assert granted[-1]["type"] == "control_granted"
            await _type_login(ws, username="alice", password="alice-password-1")
            assert model_server.requests == [], "登录控制期间不得调用模型"
            await ws.send(json.dumps({"type": "control_handoff"}))
            handed = await _receive_until(
                ws,
                lambda m, _all: m.get("type") in ("control_handed_off", "error"),
                10,
            )
            assert handed[-1]["type"] == "control_handed_off", handed[-1]
        await asyncio.wait_for(task, timeout=30)
        detail = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert detail["status"] == "RESULT", detail
        assert detail["execution"]["state"] == "FINISHED"
        assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
        exploration = (await client.get(f"/api/v1/explorations/{detail['result']['id']}")).json()
        assert any(
            step["facts"].get("action") == "read" and step["facts"].get("text") == tag
            for step in exploration["steps"]
        ), exploration["steps"]
        assert any("登录" in note for note in exploration["missing_evidence"])
        assert model_server.requests, "交还后应恢复模型调用"
        first_prompt = model_server.requests[0]["messages"][-1]["content"]
        state = json.loads(first_prompt[first_prompt.find("{") :])
        remaining_budget = state["remaining_budget"]["duration_ms"]
        assert remaining_budget <= ref["deadline_ms"] - model_server.request_times[0] + 300
        async with async_session_factory() as session:
            session_row = (
                await session.execute(
                    text(
                        "SELECT deadline_ms FROM exploration_browser_sessions "
                        "WHERE session_id = :session_id"
                    ),
                    {"session_id": session_id},
                )
            ).first()
        assert session_row is not None and session_row.deadline_ms == ref["deadline_ms"]
        model_payloads = json.dumps(model_server.requests, ensure_ascii=False)
        for marker in ("alice-password-1", "LOGIN-REDIRECT-SECRET", "sid-"):
            assert marker not in model_payloads, f"登录数据不得发送给模型: {marker}"
        traversal = json.dumps(
            {"steps": exploration["steps"], "missing": exploration["missing_evidence"]},
            ensure_ascii=False,
        )
        for marker in ("alice-password-1", "LOGIN-REDIRECT-SECRET", "sid-"):
            assert marker not in traversal, f"登录数据不得进入探索证据: {marker}"
        assert site.stats()["writes"] == ["POST /login"]
    finally:
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_login_visible_in_task_list(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(
        settings,
        "browser_targets",
        json.dumps([_login_target(site.origin)], ensure_ascii=False),
    )
    tag = f"tab-{secrets.token_hex(4)}"
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/login?tag={tag}",
            "goal": "登录后读取应用页的标签页标记",
            "authorized_origins": [site.origin],
            "target_id": "login-site",
            "budget": {
                "max_steps": 5,
                "max_model_calls": 4,
                "max_duration_ms": 30_000,
                "max_auto_duration_ms": 20_000,
            },
        },
        headers={"Idempotency-Key": "handoff-explore-visible-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    assert saved.json()["budget"]["max_auto_duration_ms"] == 20_000
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    try:
        ref: dict[str, Any] | None = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            response = await client.get(
                f"/api/v1/exploration-requests/{request_id}/browser-session"
            )
            if response.status_code == 200:
                data = response.json()
                if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                    ref = data
                    break
            await asyncio.sleep(0.1)
        assert ref is not None, "探索未进入等待登录"
        detail = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert detail["stage"] == "WAITING_LOGIN", detail
        attention = detail["attention"]
        assert attention is not None
        assert attention["kind"] == "login"
        assert attention["action"]
        assert attention["expires_ms"] == ref["login"]["wait_expires_ms"]
        assert attention["remaining_ms"] > 0
        listed = (await client.get("/api/v1/exploration-requests")).json()
        item = next(entry for entry in listed["items"] if entry["id"] == request_id)
        assert item["stage"] == "WAITING_LOGIN"
        assert item["attention"]["kind"] == "login"
        assert item["attention"]["expires_ms"] == attention["expires_ms"]
    finally:
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_exploration_wait_spares_active_time_without_extending_deadline(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(
        settings,
        "browser_targets",
        json.dumps([_login_target(site.origin)], ensure_ascii=False),
    )
    tag = f"tab-{secrets.token_hex(4)}"
    login_path = f"/login?tag={tag}"
    calls = {"count": 0}

    def responder(state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        page = state.get("page", {})
        if calls["count"] == 1:
            picked = next(
                element
                for element in page.get("elements", [])
                if isinstance(element, dict)
                and isinstance(element.get("label"), str)
                and element["label"].startswith("tab-")
            )
            return json.dumps({"action": "read", "index": picked["index"]}, ensure_ascii=False)
        if calls["count"] == 2:
            return json.dumps({"action": "navigate", "path": login_path}, ensure_ascii=False)
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "两次登录后核对同一标签页"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    started_ms = now_ms()
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}{login_path}",
            "goal": "两次登录后读取标签页标记",
            "authorized_origins": [site.origin],
            "target_id": "login-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 14_000,
                "max_auto_duration_ms": 6_000,
            },
        },
        headers={"Idempotency-Key": "handoff-explore-time-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    websockets_to_close: list[Any] = []

    async def wait_login_ref() -> dict[str, Any]:
        deadline = time.monotonic() + 15
        last: Any = None
        while time.monotonic() < deadline:
            response = await client.get(
                f"/api/v1/exploration-requests/{request_id}/browser-session"
            )
            if response.status_code == 200:
                data = response.json()
                if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                    return data
                last = data
            await asyncio.sleep(0.05)
        raise AssertionError(f"探索未进入等待登录: {last}")

    async def handoff(ws: Any) -> None:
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

    try:
        first_ref = await wait_login_ref()
        assert first_ref["deadline_ms"] == first_ref["login"]["total_deadline_ms"]
        first_detail = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        first_attention = first_detail["attention"]
        assert first_detail["stage"] == "WAITING_LOGIN"
        assert first_attention["kind"] == "login"
        assert first_attention["remaining_ms"] <= 8_000, first_attention
        assert first_attention["expires_ms"] <= first_ref["deadline_ms"]
        assert first_ref["login"]["wait_expires_ms"] <= first_ref["deadline_ms"]
        assert model_server.requests == []

        # 第一次等待 3 秒后同一标签页完成登录并交还。
        await asyncio.sleep(3.0)
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{first_ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        websockets_to_close.append(ws)
        await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
        await handoff(ws)
        assert model_server.requests == []

        # 第二次进入登录页，人工剩余时间从原预算继续扣减，硬截止保持不变。
        second_ref = await wait_login_ref()
        assert second_ref["session_id"] == first_ref["session_id"]
        assert second_ref["deadline_ms"] == first_ref["deadline_ms"]
        assert second_ref["login"]["total_deadline_ms"] == first_ref["deadline_ms"]
        second_detail = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        second_attention = second_detail["attention"]
        assert second_detail["stage"] == "WAITING_LOGIN"
        assert second_attention["kind"] == "login"
        assert 0 < second_attention["remaining_ms"] <= 6_000, second_attention
        assert second_attention["expires_ms"] <= first_ref["deadline_ms"]
        assert model_server.requests, "首次交还后应恢复模型调用"

        await asyncio.sleep(3.0)
        await handoff(ws)
        await asyncio.wait_for(task, timeout=20)
        detail = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert detail["status"] == "RESULT", detail
        assert detail["execution"]["stop_reason"] == "GOAL_REACHED", detail["execution"]
        assert detail["stage"] == "FINISHED"
        assert detail["attention"] is None
        assert len(model_server.requests) == 3, len(model_server.requests)
        # 自动可用时长只看自动预算与硬截止较小值，不把等待时间算回自动时间。
        for state in model_server.states:
            assert state["remaining_budget"]["duration_ms"] <= 6_000, state["remaining_budget"]
        wall_elapsed = model_server.request_times[-1] - started_ms
        assert wall_elapsed > 6_000, "两次等待应让总墙钟时间超过自动预算以验证暂停计时"
        async with async_session_factory() as session:
            session_row = (
                await session.execute(
                    text(
                        "SELECT deadline_ms FROM exploration_browser_sessions "
                        "WHERE session_id = :session_id"
                    ),
                    {"session_id": first_ref["session_id"]},
                )
            ).first()
        assert session_row is not None and session_row.deadline_ms == first_ref["deadline_ms"]
        assert site.stats()["writes"] == ["POST /login", "POST /login"]
    finally:
        for ws in websockets_to_close:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_exploration_wait_timeout_releases_slot(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(
        settings,
        "browser_targets",
        json.dumps([_login_target(site.origin)], ensure_ascii=False),
    )
    tag = f"tab-{secrets.token_hex(4)}"
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/login?tag={tag}",
            "goal": "登录等待超时",
            "authorized_origins": [site.origin],
            "target_id": "login-site",
            "budget": {
                "max_steps": 5,
                "max_model_calls": 4,
                "max_duration_ms": 20_000,
                "max_auto_duration_ms": 18_500,
            },
        },
        headers={"Idempotency-Key": "handoff-explore-timeout-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    started_at = time.monotonic()
    task = asyncio.create_task(process_exploration_lease(lease))
    await asyncio.wait_for(task, timeout=8)
    assert time.monotonic() - started_at < 10_000
    detail = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
    assert detail["status"] == "RESULT", detail
    assert detail["execution"]["stop_reason"] == "LOGIN_REQUIRED", detail["execution"]
    assert detail["execution"]["stop_detail"] == "LOGIN_TIMEOUT", detail["execution"]
    assert detail["result"]["stop_reason"] == "LOGIN_REQUIRED"
    assert detail["stage"] == "FINISHED"
    assert detail["attention"] is None
    ref = await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
    assert ref.status_code == 404, ref.text
    status, ready = _fetch_json(
        f"{browser_runtime['url']}/internal/browser/v1/ready",
        token=browser_runtime["token"],
    )
    assert status == 200 and ready.get("slot_available") is True, ready


async def test_clarification_resumes_same_session_once(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(
        settings,
        "browser_targets",
        json.dumps([_login_target(site.origin)], ensure_ascii=False),
    )
    tag = f"tab-{secrets.token_hex(4)}"
    calls = {"count": 0}

    def responder(state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        page = state.get("page", {})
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
        if calls["count"] == 2:
            picked = next(
                element
                for element in page.get("elements", [])
                if isinstance(element, dict)
                and isinstance(element.get("label"), str)
                and element["label"].startswith("tab-")
            )
            return json.dumps({"action": "read", "index": picked["index"]}, ensure_ascii=False)
        return json.dumps(
            {
                "action": "finish",
                "goal_reached": True,
                "basis": "已按补充的项目读取同一标签页标记",
            },
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/login?tag={tag}",
            "goal": "登录后确认项目并读取标签页标记",
            "authorized_origins": [site.origin],
            "target_id": "login-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 8,
                "max_duration_ms": 40_000,
                "max_auto_duration_ms": 20_000,
            },
        },
        headers={"Idempotency-Key": "clarification-resume-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    try:
        ref: dict[str, Any] | None = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            response = await client.get(
                f"/api/v1/exploration-requests/{request_id}/browser-session"
            )
            if response.status_code == 200:
                data = response.json()
                if isinstance(data.get("login"), dict) and data["login"].get("state") == "waiting":
                    ref = data
                    break
            await asyncio.sleep(0.05)
        assert ref is not None, "探索未进入等待登录"
        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        session_id = ref["session_id"]
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{session_id}/stream"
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

        detail: dict[str, Any] | None = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            attention = fetched.get("attention")
            if isinstance(attention, dict) and attention.get("kind") == "question":
                detail = fetched
                break
            assert fetched["result"] is None, f"任务提前结束: {fetched}"
            await asyncio.sleep(0.05)
        assert detail is not None, "探索未进入待补充信息"
        assert detail["stage"] == "WAITING_INFO", detail
        attention = detail["attention"]
        assert attention["interaction_id"].startswith("int_")
        assert attention["expires_ms"] > now_ms()
        assert attention["remaining_ms"] > 0
        assert attention["question"] == "要操作哪个项目？"
        assert attention["reason"] == "目标未指定项目"
        assert attention["options"] == ["项目甲", "项目乙"]
        listed = (await client.get("/api/v1/exploration-requests")).json()
        item = next(entry for entry in listed["items"] if entry["id"] == request_id)
        assert item["stage"] == "WAITING_INFO"
        assert item["attention"]["kind"] == "question"
        assert item["attention"]["interaction_id"] == attention["interaction_id"]

        assert len(model_server.requests) == 1, "提问前只调用过一次模型"
        writes_before = list(site.stats()["writes"])
        await asyncio.sleep(0.8)
        assert len(model_server.requests) == 1, "等待补充信息期间不得调用模型"
        assert site.stats()["writes"] == writes_before, "等待补充信息期间不得自动操作页面"

        interaction_id = attention["interaction_id"]
        reply_url = f"/api/v1/exploration-requests/{request_id}/interactions/{interaction_id}/reply"
        first = await client.post(reply_url, json={"intent": "answer", "text": "项目乙"})
        assert first.status_code == 200, first.text
        assert first.json()["id"] == request_id
        assert first.json()["attention"] is None
        retried = await client.post(reply_url, json={"intent": "answer", "text": "项目乙"})
        assert retried.status_code == 200, retried.text
        conflict = await client.post(reply_url, json={"intent": "answer", "text": "项目甲"})
        assert conflict.status_code == 409, conflict.text
        assert conflict.json()["code"] == "INTERACTION_CONFLICT"

        await asyncio.wait_for(task, timeout=30)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert final["stage"] == "FINISHED"
        assert final["attention"] is None
        assert len(model_server.requests) == 3, len(model_server.requests)
        for state in model_server.states[1:]:
            assert state["goal"] == "登录后确认项目并读取标签页标记"
            answered = state.get("answered_questions") or []
            assert any(
                entry.get("question") == "要操作哪个项目？" and entry.get("answer") == "项目乙"
                for entry in answered
            ), state

        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        assert any(
            step["facts"].get("action") == "read" and step["facts"].get("text") == tag
            for step in exploration["steps"]
        ), exploration["steps"]
        summaries = [step for step in exploration["steps"] if step["source"] == "interaction"]
        assert len(summaries) == 1, exploration["steps"]
        assert summaries[0]["facts"]["intent"] == "answer"
        assert summaries[0]["facts"]["question"] == "要操作哪个项目？"
        assert summaries[0]["facts"]["answer"] == "项目乙"
        assert site.stats()["writes"] == ["POST /login"]

        leaked = json.dumps(
            {
                "requests": model_server.requests,
                "exploration": exploration,
                "task": final,
            },
            ensure_ascii=False,
        )
        for marker in ("alice-password-1", "LOGIN-REDIRECT-SECRET", "sid-"):
            assert marker not in leaked, f"敏感标记不得泄露: {marker}"
    finally:
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


def _open_target(site_origin: str) -> dict[str, Any]:
    return {
        "id": "open-site",
        "name": "普通页面站",
        "entry_url": f"{site_origin}/",
        "allowed_origins": [site_origin],
        "dependency_origins": [],
        "login_mode": "none",
        "capture": {"region": "body", "mask_selectors": [], "sensitive_page_selectors": []},
    }


async def test_manual_takeover_after_inflight_action(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))
    calls = {"count": 0}

    def responder(state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] == 1:
            return json.dumps({"action": "wait", "path": "/never"}, ensure_ascii=False)
        return json.dumps(
            {
                "action": "finish",
                "goal_reached": True,
                "basis": "人工交还后在展开页面继续核对",
            },
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "核对展开后的页面并继续",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 40_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-takeover-inflight-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(model_server.requests) < 1:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 1, "模型未返回首个动作"
        await asyncio.sleep(0.4)
        paused_at = time.monotonic()
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        paused_body = paused.json()
        assert paused_body["stage"] == "PAUSING", paused_body
        assert paused_body["execution"]["state"] == "PAUSING", paused_body
        assert paused_body["attention"] is None, paused_body

        ref: dict[str, Any] | None = None
        detail: dict[str, Any] | None = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            attention = fetched.get("attention")
            if isinstance(attention, dict) and attention.get("kind") == "manual":
                detail = fetched
                break
            assert fetched["result"] is None, f"任务提前结束: {fetched}"
            await asyncio.sleep(0.05)
        assert detail is not None, "暂停后未进入人工接管状态"
        assert time.monotonic() - paused_at >= 3.5, "暂停应在已派发动作返回后才授予人工控制"
        assert detail["stage"] == "PAUSING", detail
        assert detail["attention"]["interaction_id"].startswith("int_")
        assert detail["attention"]["action"] == "takeover_page", detail["attention"]
        assert len(model_server.requests) == 1, "暂停等待期间不得调用模型"
        assert site.stats()["writes"] == []

        response = await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        assert response.status_code == 200, response.text
        ref = response.json()
        assert ref["login_supported"] is False, ref
        assert isinstance(ref.get("manual"), dict) and ref["manual"]["state"] == "waiting", ref

        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        controller = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        viewer = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.extend([controller, viewer])
        await _receive_until(controller, lambda m, _all: m.get("type") == "hello", 5)
        await _receive_until(viewer, lambda m, _all: m.get("type") == "hello", 5)

        await controller.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            controller, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        assert granted[-1]["role"] == "controller"
        assert granted[-1]["can_input"] is True
        assert granted[-1]["generation"] == 1
        assert granted[-1].get("mode") == "manual", granted[-1]

        await viewer.send(json.dumps({"type": "control_request"}))
        busy = await _receive_until(
            viewer, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert busy[-1]["type"] == "error" and busy[-1]["code"] == "CONTROLLER_BUSY"
        await viewer.send(json.dumps(_input_message("key", 1, key="Tab")))
        readonly = await _receive_until(viewer, lambda m, _all: m.get("type") == "error", 3)
        assert readonly[-1]["code"] == "READ_ONLY", readonly[-1]

        await _send_input(controller, _input_message("key", 1, key="Tab"))
        await _send_input(controller, _input_message("key", 2, key="Enter"))
        await asyncio.sleep(0.3)
        assert site.stats()["writes"] == [], "人工控制期间不应产生自动写入"
        assert len(model_server.requests) == 1, "人工控制期间不得调用模型"
        await controller.send(json.dumps({"type": "control_handoff"}))
        handed = await _receive_until(
            controller,
            lambda m, _all: m.get("type") in ("control_handed_off", "error"),
            10,
        )
        assert handed[-1]["type"] == "control_handed_off", handed[-1]
        assert handed[-1].get("mode") == "manual", handed[-1]

        await asyncio.wait_for(task, timeout=30)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert final["stage"] == "FINISHED"
        assert final["attention"] is None
        assert len(model_server.requests) == 2, len(model_server.requests)
        second_state = model_server.states[1]
        assert "已展开标记" in (second_state["page"].get("text") or ""), second_state
        assert site.stats()["writes"] == [], "交还后不应重复或新增自动写入"
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 1, exploration["steps"]
        facts = manual_steps[0]["facts"]
        assert facts["action"] == "manual_intervention"
        assert facts["result"] == "handed_back"
        assert facts["started_ms"] < facts["ended_ms"]
        assert facts["duration_ms"] == facts["ended_ms"] - facts["started_ms"]
        serialized = json.dumps(facts, ensure_ascii=False)
        assert "Tab" not in serialized and "Enter" not in serialized
        assert not any(
            step["source"] == "ui" and step["facts"].get("action") in ("manual", "key")
            for step in exploration["steps"]
        )
    finally:
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_manual_takeover_then_continue_via_reply(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        **_open_target(site.origin),
        "id": "login-open-site",
        "name": "普通入口登录站",
        "login_mode": "manual",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [site.origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=marker]",
                "account": "并非当前账号",
            },
        },
    }
    monkeypatch.setattr(settings, "browser_targets", json.dumps([target], ensure_ascii=False))

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        time.sleep(1.2)
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "接管后通过工作台答复继续",
            "authorized_origins": [site.origin],
            "target_id": "login-open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 40_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-takeover-reply-continue-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(model_server.requests) < 1:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 1
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        detail: dict[str, Any] | None = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            attention = fetched.get("attention")
            if isinstance(attention, dict) and attention.get("kind") == "manual":
                detail = fetched
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        assert detail is not None, "未进入人工暂停"

        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        assert ref["login_supported"] is True
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(ws)
        await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
        await ws.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        assert granted[-1]["generation"] == 1

        interaction_id = detail["attention"]["interaction_id"]
        continued = await client.post(
            f"/api/v1/exploration-requests/{request_id}/interactions/{interaction_id}/reply",
            json={"intent": "answer"},
        )
        assert continued.status_code == 200, continued.text

        await asyncio.wait_for(task, timeout=30)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "LOGIN_REQUIRED", final["execution"]
        assert final["execution"]["stop_detail"] == "IDENTITY_MISMATCH", final["execution"]
        assert len(model_server.requests) == 1, "身份核验未通过时不得继续调用模型"
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 1, exploration["steps"]
        facts = manual_steps[0]["facts"]
        assert facts["result"] == "IDENTITY_MISMATCH", facts
        assert facts.get("control_used") is True, facts
        assert facts.get("control_generation") == 1, facts
        assert site.stats()["writes"] == []
    finally:
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_old_controller_cannot_input_after_resume(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))
    calls = {"count": 0}

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] <= 2:
            time.sleep(1.5)
            return json.dumps(
                {"action": "finish", "goal_reached": True, "basis": "暂停前的旧建议"},
                ensure_ascii=False,
            )
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "第二次交还后完成"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "验证旧控制连接不能继续输入",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 40_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-old-controller-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    try:
        await _login_web(client_factory, "tester", "tester-password-1")
        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")

        async def wait_manual(pause_before: int, timeout: float = 12) -> dict[str, Any]:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline and len(model_server.requests) < pause_before:
                await asyncio.sleep(0.05)
            assert len(model_server.requests) == pause_before, "模型请求未到达"
            paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
            assert paused.status_code == 200, paused.text
            assert paused.json()["stage"] == "PAUSING"
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
                if (
                    isinstance(fetched.get("attention"), dict)
                    and fetched["attention"]["kind"] == "manual"
                ):
                    # 暂停前未执行的模型建议必须被丢弃，不能直接结束任务。
                    assert fetched["result"] is None, fetched
                    return fetched
                assert fetched["result"] is None, f"任务提前结束: {fetched}"
                await asyncio.sleep(0.05)
            raise AssertionError("未进入人工暂停")

        first = await wait_manual(1)
        assert len(model_server.requests) == 1
        ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        old = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(old)
        await _receive_until(old, lambda m, _all: m.get("type") == "hello", 5)
        await old.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            old, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        assert granted[-1]["generation"] == 1
        await _send_input(old, _input_message("key", 1, key="Tab"))
        await old.send(json.dumps({"type": "control_handoff"}))
        handed = await _receive_until(
            old, lambda m, _all: m.get("type") in ("control_handed_off", "error"), 10
        )
        assert handed[-1]["type"] == "control_handed_off", handed[-1]
        assert first["attention"]["interaction_id"].startswith("int_")

        second = await wait_manual(2)
        assert second["stage"] == "PAUSING"
        before_grant = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        assert before_grant["manual"]["state"] == "waiting", before_grant
        new = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(new)
        await _receive_until(new, lambda m, _all: m.get("type") == "hello", 5)
        await new.send(json.dumps({"type": "control_request"}))
        new_granted = await _receive_until(
            new, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert new_granted[-1]["type"] == "control_granted", new_granted[-1]
        assert new_granted[-1]["generation"] == 2, new_granted[-1]
        ref2 = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()

        # 旧连接交还后仍连接着，但旧控制代次和旧连接都不能再输入或再次交还。
        await old.send(json.dumps(_input_message("key", 2, key="Enter")))
        rejected = await _receive_until(old, lambda m, _all: m.get("type") == "error", 5)
        assert rejected[-1]["code"] == "READ_ONLY", rejected[-1]
        await old.send(json.dumps({"type": "control_handoff"}))
        stale_handoff = await _receive_until(old, lambda m, _all: m.get("type") == "error", 5)
        assert stale_handoff[-1]["code"] == "CONTROLLER_NOT_ACTIVE", stale_handoff[-1]
        assert ref2["manual"]["state"] == "controlling", ref2

        await _send_input(new, _input_message("key", 1, key="Tab"))
        await new.send(json.dumps({"type": "control_handoff"}))
        new_handed = await _receive_until(
            new, lambda m, _all: m.get("type") in ("control_handed_off", "error"), 10
        )
        assert new_handed[-1]["type"] == "control_handed_off", new_handed[-1]

        await asyncio.wait_for(task, timeout=30)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert len(model_server.requests) == 3, len(model_server.requests)
        final_state = model_server.states[-1]
        assert "已展开标记" not in (final_state["page"].get("text") or ""), "旧控制连接输入不应生效"
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 2, exploration["steps"]
        assert all(step["facts"]["action"] == "manual_intervention" for step in manual_steps)
        assert all(step["facts"]["result"] == "handed_back" for step in manual_steps)
        assert all(step["facts"].get("control_used") is True for step in manual_steps)
    finally:
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_manual_to_login_requires_verification(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        **_open_target(site.origin),
        "id": "login-open-site",
        "name": "普通入口登录站",
        "login_mode": "manual",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [site.origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
            },
        },
    }
    monkeypatch.setattr(settings, "browser_targets", json.dumps([target], ensure_ascii=False))
    calls = {"count": 0}

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] == 1:
            time.sleep(1.5)
            return json.dumps(
                {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
                ensure_ascii=False,
            )
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "登录核验后在应用页继续"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/checkout",
            "goal": "接管期间进入登录页，核验后继续",
            "authorized_origins": [site.origin],
            "target_id": "login-open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 45_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-to-login-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(model_server.requests) < 1:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 1
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            if (
                isinstance(fetched.get("attention"), dict)
                and fetched["attention"]["kind"] == "manual"
            ):
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        else:
            raise AssertionError("未进入人工暂停")

        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        assert ref["login_supported"] is True
        assert ref["manual"]["state"] == "waiting"
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(ws)
        await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
        await ws.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        assert granted[-1]["mode"] == "manual"

        # 在普通页面接管中通过 Tab/Enter 提交订单页表单，跳转进入登录页。
        await _send_input(ws, _input_message("key", 1, key="Tab"))
        await _send_input(ws, _input_message("key", 2, key="Tab"))
        await ws.send(json.dumps(_input_message("key", 3, key="Enter")))
        entered = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("input_ack", "error"), 8
        )
        assert entered[-1]["type"] == "error", entered[-1]
        assert entered[-1]["code"] == "LOGIN_REQUIRED", entered[-1]

        login_attention = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            attention = fetched.get("attention")
            if isinstance(attention, dict) and attention.get("kind") == "login":
                login_attention = fetched
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        assert login_attention is not None, "进入登录页后应转入受保护的登录流程"
        assert login_attention["stage"] == "WAITING_LOGIN", login_attention
        assert login_attention["attention"]["action"] == "takeover_login"
        assert len(model_server.requests) == 1, "登录接管期间不得调用模型"
        login_ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        assert login_ref["login"]["state"] == "waiting", login_ref
        assert login_ref.get("manual") is None, login_ref

        await ws.send(json.dumps({"type": "control_handoff"}))
        stale = await _receive_until(ws, lambda m, _all: m.get("type") == "error", 5)
        assert stale[-1]["code"] == "CONTROLLER_NOT_ACTIVE", stale[-1]

        await ws.send(json.dumps({"type": "control_request"}))
        login_granted = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert login_granted[-1]["type"] == "control_granted", login_granted[-1]
        assert login_granted[-1]["mode"] == "login"
        assert login_granted[-1]["generation"] == 2
        # 未登录直接交还不得通过身份核验，也不能恢复自动执行。
        await ws.send(json.dumps({"type": "control_handoff"}))
        unverified = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_handed_off", "error"), 10
        )
        assert unverified[-1]["type"] == "error", unverified[-1]
        assert unverified[-1]["code"] == "LOGIN_INCOMPLETE", unverified[-1]
        still_waiting = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert still_waiting["result"] is None
        assert still_waiting["stage"] == "WAITING_LOGIN"
        assert len(model_server.requests) == 1

        await ws.send(json.dumps({"type": "control_request"}))
        regranted = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert regranted[-1]["type"] == "control_granted", regranted[-1]
        await _type_login(ws, username="alice", password="alice-password-1")
        await ws.send(json.dumps({"type": "control_handoff"}))
        handed = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_handed_off", "error"), 10
        )
        assert handed[-1]["type"] == "control_handed_off", handed[-1]
        assert handed[-1]["mode"] == "login"

        await asyncio.wait_for(task, timeout=30)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert final["stage"] == "FINISHED"
        assert len(model_server.requests) == 2, len(model_server.requests)
        second_state = model_server.states[1]
        assert second_state["page"]["url_path"] == "/app", second_state
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 1, exploration["steps"]
        assert manual_steps[0]["facts"]["result"] == "login_verified"
        assert manual_steps[0]["facts"].get("control_used") is True
        assert site.stats()["writes"] == ["POST /checkout-submit", "POST /login"]
        leaked = json.dumps(
            {"requests": model_server.requests, "exploration": exploration, "task": final},
            ensure_ascii=False,
        )
        for marker in ("alice-password-1", "LOGIN-REDIRECT-SECRET", "sid-"):
            assert marker not in leaked, f"敏感标记不得泄露: {marker}"
    finally:
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_manual_login_switch_failure_stops_without_login_wait(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    target = {
        **_open_target(site.origin),
        "id": "login-switch-failure-site",
        "name": "登录切换失败站",
        "login_mode": "manual",
        "login": {
            "page_paths": ["/login"],
            "page_selectors": ["[data-testid=login-form]"],
            "allowed_origins": [site.origin],
            "allowed_requests": [{"method": "POST", "path": "/login"}],
            "identity": {
                "account_selector": "[data-testid=identity-account]",
                "account": "alice",
                "workspace_selector": "[data-testid=identity-workspace]",
                "workspace": "测试空间",
            },
        },
    }
    monkeypatch.setattr(settings, "browser_targets", json.dumps([target], ensure_ascii=False))

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        time.sleep(1.2)
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/checkout",
            "goal": "人工进入登录页时切换登录等待失败",
            "authorized_origins": [site.origin],
            "target_id": "login-switch-failure-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 45_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-login-switch-failure-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    trigger_installed = False
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(model_server.requests) < 1:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 1
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            if (
                isinstance(fetched.get("attention"), dict)
                and fetched["attention"]["kind"] == "manual"
            ):
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        else:
            raise AssertionError("未进入人工暂停")

        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(ws)
        await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
        await ws.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        assert granted[-1]["mode"] == "manual"

        # 在数据库边界注入真实的写入失败：人工控制切入登录等待时更新被拒绝。
        async with async_session_factory() as session:
            await session.execute(
                text(
                    "CREATE OR REPLACE FUNCTION test_fail_manual_login_switch() "
                    "RETURNS trigger AS $$ BEGIN "
                    "IF OLD.mode = 'manual' AND NEW.mode = 'login' THEN "
                    "RAISE EXCEPTION 'injected manual login switch failure'; "
                    "END IF; RETURN NEW; END; $$ LANGUAGE plpgsql"
                )
            )
            await session.execute(
                text(
                    "DROP TRIGGER IF EXISTS test_fail_manual_login_switch ON browser_login_sessions"
                )
            )
            await session.execute(
                text(
                    "CREATE TRIGGER test_fail_manual_login_switch "
                    "BEFORE UPDATE ON browser_login_sessions "
                    "FOR EACH ROW EXECUTE FUNCTION test_fail_manual_login_switch()"
                )
            )
            await session.commit()
        trigger_installed = True

        await _send_input(ws, _input_message("key", 1, key="Tab"))
        await _send_input(ws, _input_message("key", 2, key="Tab"))
        await ws.send(json.dumps(_input_message("key", 3, key="Enter")))
        failed = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("input_ack", "error"), 8
        )
        assert failed[-1]["type"] == "error", failed[-1]
        assert failed[-1]["code"] == "LOGIN_SWITCH_FAILED", failed[-1]
        assert failed[-1]["code"] != "LOGIN_REQUIRED", failed[-1]

        async with async_session_factory() as session:
            row = (
                await session.execute(
                    text(
                        "SELECT mode, state, reason, ended_ms FROM browser_login_sessions "
                        "WHERE session_id = :session_id"
                    ),
                    {"session_id": ref["session_id"]},
                )
            ).first()
        assert row is not None
        assert row.mode == "manual" and row.state == "cancelled", row
        assert row.reason == "LOGIN_SWITCH_FAILED" and row.ended_ms is not None, row

        await asyncio.wait_for(task, timeout=20)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["stage"] == "FINISHED", final
        assert final["attention"] is None, final
        assert final["execution"]["stop_detail"] == "LOGIN_SWITCH_FAILED", final["execution"]
        session_ref = await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        assert session_ref.status_code == 404, session_ref.text
    finally:
        if trigger_installed:
            async with async_session_factory() as session:
                await session.execute(
                    text(
                        "DROP TRIGGER IF EXISTS test_fail_manual_login_switch "
                        "ON browser_login_sessions"
                    )
                )
                await session.execute(
                    text("DROP FUNCTION IF EXISTS test_fail_manual_login_switch()")
                )
                await session.commit()
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_login_revoke_during_manual_control_revokes_executor(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        time.sleep(1.2)
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "人工控制期间撤销登录接口",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 45_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-login-revoke-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    started = await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    assert started.status_code == 202, started.text
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(model_server.requests) < 1:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 1
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            if (
                isinstance(fetched.get("attention"), dict)
                and fetched["attention"]["kind"] == "manual"
            ):
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        else:
            raise AssertionError("未进入人工暂停")

        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(ws)
        await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
        await ws.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        assert granted[-1]["mode"] == "manual"

        observe_url = (
            f"{browser_runtime['url']}/internal/browser/v1/sessions/{ref['session_id']}/observe"
        )
        observe_payload = {"task_id": ref["task_id"], "epoch": ref["epoch"]}
        baseline, baseline_body = _post_json(
            observe_url, observe_payload, token=browser_runtime["token"]
        )
        assert baseline == 409, baseline_body
        assert baseline_body["code"] == "MANUAL_CONTROL_ACTIVE", baseline_body

        revoked = await client.post(f"/api/v1/browser-sessions/{ref['session_id']}/login/revoke")
        assert revoked.status_code == 200, revoked.text
        body = revoked.json()
        assert body["login"] is not None, body
        assert body["login"]["mode"] == "manual", body
        assert body["login"]["state"] == "waiting", body
        assert body["login"]["reason"] == "REVOKED", body
        assert body["login"]["can_take_over"] is True, body

        after, after_body = _post_json(observe_url, observe_payload, token=browser_runtime["token"])
        assert after == 200, after_body

        async with async_session_factory() as session:
            row = (
                await session.execute(
                    text(
                        "SELECT mode, state, reason, controller_connection "
                        "FROM browser_login_sessions WHERE session_id = :session_id"
                    ),
                    {"session_id": ref["session_id"]},
                )
            ).first()
        assert row is not None
        assert row.mode == "manual" and row.state == "waiting", row
        assert row.reason == "REVOKED" and row.controller_connection is None, row
    finally:
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_manual_pause_continue_and_supplement_preserve_context(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))
    calls = {"count": 0}

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] <= 2:
            time.sleep(1.2)
            return json.dumps(
                {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
                ensure_ascii=False,
            )
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "按补充方向完成"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "核对订单状态并保留原始目标",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 40_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-continue-supplement-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    try:

        async def pause_and_attention(after: int) -> dict[str, Any]:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline and len(model_server.requests) < after:
                await asyncio.sleep(0.05)
            assert len(model_server.requests) == after
            paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
            assert paused.status_code == 200, paused.text
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
                if (
                    isinstance(fetched.get("attention"), dict)
                    and fetched["attention"]["kind"] == "manual"
                ):
                    return fetched
                assert fetched["result"] is None, fetched
                await asyncio.sleep(0.05)
            raise AssertionError("未进入人工暂停")

        first = await pause_and_attention(1)
        interaction_id = first["attention"]["interaction_id"]
        reply_url = f"/api/v1/exploration-requests/{request_id}/interactions/{interaction_id}/reply"
        replied = await client.post(
            reply_url, json={"intent": "answer", "text": "重点检查订单状态"}
        )
        assert replied.status_code == 200, replied.text
        assert replied.json()["attention"] is None
        retried = await client.post(
            reply_url, json={"intent": "answer", "text": "重点检查订单状态"}
        )
        assert retried.status_code == 200, retried.text
        conflict = await client.post(reply_url, json={"intent": "answer", "text": "其他方向"})
        assert conflict.status_code == 409
        assert conflict.json()["code"] == "INTERACTION_CONFLICT"

        second = await pause_and_attention(2)
        second_id = second["attention"]["interaction_id"]
        continued = await client.post(
            f"/api/v1/exploration-requests/{request_id}/interactions/{second_id}/reply",
            json={"intent": "answer"},
        )
        assert continued.status_code == 200, continued.text
        assert continued.json()["attention"] is None

        await asyncio.wait_for(task, timeout=30)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert len(model_server.requests) == 3, len(model_server.requests)
        for state in model_server.states[1:]:
            assert state["goal"] == "核对订单状态并保留原始目标"
            assert state["authorized_origins"] == [site.origin]
            answered = state.get("answered_questions") or []
            assert any(entry.get("answer") == "重点检查订单状态" for entry in answered), answered
        assert any(
            item.get("action") == "open"
            for item in model_server.states[1].get("recent_actions", [])
        ), model_server.states[1].get("recent_actions")
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert [step["facts"]["result"] for step in manual_steps] == ["supplement", "continued"]
        assert manual_steps[0]["facts"]["duration_ms"] > 0
        assert "重点检查订单状态" in manual_steps[0]["facts"].get("direction", "")
    finally:
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_pause_does_not_replace_pending_question(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))
    calls = {"count": 0}

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] == 1:
            return json.dumps(
                {
                    "action": "ask_user",
                    "question": "要核对哪个项目？",
                    "reason": "目标未指定项目",
                    "options": ["项目甲", "项目乙"],
                },
                ensure_ascii=False,
            )
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "已回答项目"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "核对指定项目",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 30_000,
                "max_auto_duration_ms": 20_000,
            },
        },
        headers={"Idempotency-Key": "manual-pending-question-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    try:
        detail: dict[str, Any] | None = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            if (
                isinstance(fetched.get("attention"), dict)
                and fetched["attention"]["kind"] == "question"
            ):
                detail = fetched
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        assert detail is not None
        interaction_id = detail["attention"]["interaction_id"]
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 409, paused.text
        assert paused.json()["code"] == "INTERACTION_PENDING"
        after = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert after["stage"] == "WAITING_INFO"
        assert after["attention"]["kind"] == "question"
        assert after["attention"]["interaction_id"] == interaction_id
        assert len(model_server.requests) == 1
        replied = await client.post(
            f"/api/v1/exploration-requests/{request_id}/interactions/{interaction_id}/reply",
            json={"intent": "answer", "text": "项目乙"},
        )
        assert replied.status_code == 200, replied.text
        await asyncio.wait_for(task, timeout=20)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
    finally:
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_manual_sensitive_page_without_login_policy_stops_safely(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))
    calls = {"count": 0}

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] == 1:
            time.sleep(1.2)
            return json.dumps(
                {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
                ensure_ascii=False,
            )
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "不应在敏感页继续"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/checkout",
            "goal": "人工进入未配置策略的登录敏感页",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 6,
                "max_model_calls": 4,
                "max_duration_ms": 30_000,
                "max_auto_duration_ms": 20_000,
            },
        },
        headers={"Idempotency-Key": "manual-sensitive-stop-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(model_server.requests) < 1:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 1
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            if (
                isinstance(fetched.get("attention"), dict)
                and fetched["attention"]["kind"] == "manual"
            ):
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        else:
            raise AssertionError("未进入人工暂停")
        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(ws)
        await _receive_until(ws, lambda m, _all: m.get("type") == "hello", 5)
        await ws.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        await _send_input(ws, _input_message("key", 1, key="Tab"))
        await _send_input(ws, _input_message("key", 2, key="Tab"))
        await ws.send(json.dumps(_input_message("key", 3, key="Enter")))
        stopped_error = await _receive_until(
            ws, lambda m, _all: m.get("type") in ("input_ack", "error"), 8
        )
        assert stopped_error[-1]["type"] == "error", stopped_error[-1]
        assert stopped_error[-1]["code"] == "SENSITIVE_PAGE", stopped_error[-1]

        await asyncio.wait_for(task, timeout=20)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "LOGIN_REQUIRED", final["execution"]
        assert final["execution"]["stop_detail"] == "SENSITIVE_PAGE", final["execution"]
        assert final["stage"] == "FINISHED"
        assert final["attention"] is None
        assert len(model_server.requests) == 1, "敏感页停止后不得继续调用模型"
        assert site.stats()["writes"] == ["POST /checkout-submit"]
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        policy_steps = [step for step in exploration["steps"] if step["source"] == "policy"]
        assert policy_steps[-1]["facts"]["code"] == "SENSITIVE_PAGE", policy_steps
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 1
        assert manual_steps[0]["facts"]["result"] == "SENSITIVE_PAGE"
        leaked = json.dumps({"steps": exploration["steps"], "task": final}, ensure_ascii=False)
        assert "key" not in json.dumps(manual_steps[0]["facts"], ensure_ascii=False)
        assert "Tab" not in leaked
    finally:
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_manual_control_disconnect_freezes_and_reconnects(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))
    calls = {"count": 0}

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] == 1:
            time.sleep(1.2)
            return json.dumps(
                {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
                ensure_ascii=False,
            )
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "重连后交还继续"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "验证人工控制断线冻结与重连换代",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 40_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-reconnect-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(model_server.requests) < 1:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 1
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            if (
                isinstance(fetched.get("attention"), dict)
                and fetched["attention"]["kind"] == "manual"
            ):
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        else:
            raise AssertionError("未进入人工暂停")
        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        first = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(first)
        await _receive_until(first, lambda m, _all: m.get("type") == "hello", 5)
        await first.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            first, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        assert granted[-1]["generation"] == 1
        await _send_input(first, _input_message("key", 1, key="Tab"))
        await first.close()

        frozen: dict[str, Any] | None = None
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            current = (
                await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
            ).json()
            if current["manual"]["state"] == "frozen":
                frozen = current
                break
            await asyncio.sleep(0.05)
        assert frozen is not None, "人工控制断线后应冻结输入并等待限时重连"
        during = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert during["execution"]["state"] == "PAUSING"
        assert during["attention"]["kind"] == "manual"
        assert len(model_server.requests) == 1

        second = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(second)
        await _receive_until(second, lambda m, _all: m.get("type") == "hello", 5)
        await second.send(json.dumps({"type": "control_reconnect"}))
        reconnected = await _receive_until(
            second, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert reconnected[-1]["type"] == "control_granted", reconnected[-1]
        assert reconnected[-1]["reconnected"] is True
        assert reconnected[-1]["mode"] == "manual"
        assert reconnected[-1]["generation"] == 2
        await _send_input(second, _input_message("key", 1, key="Enter"))
        await second.send(json.dumps({"type": "control_handoff"}))
        handed = await _receive_until(
            second, lambda m, _all: m.get("type") in ("control_handed_off", "error"), 10
        )
        assert handed[-1]["type"] == "control_handed_off", handed[-1]
        assert handed[-1]["mode"] == "manual"

        await asyncio.wait_for(task, timeout=30)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert len(model_server.requests) == 2
        assert "已展开标记" in (model_server.states[-1]["page"].get("text") or "")
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 1
        assert manual_steps[0]["facts"]["control_generation"] == 2
    finally:
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_pause_before_dispatch_enters_manual_pause(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))
    model_server.responder = lambda _state, _body: json.dumps(
        {"action": "finish", "goal_reached": True, "basis": "暂停后继续完成"},
        ensure_ascii=False,
    )
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "派发前已请求暂停仍可人工继续",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 6,
                "max_model_calls": 4,
                "max_duration_ms": 25_000,
                "max_auto_duration_ms": 15_000,
            },
        },
        headers={"Idempotency-Key": "manual-pause-before-dispatch-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
    assert paused.status_code == 200, paused.text
    assert paused.json()["stage"] == "PAUSING"
    task = asyncio.create_task(process_exploration_lease(lease))
    try:
        detail: dict[str, Any] | None = None
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            if (
                isinstance(fetched.get("attention"), dict)
                and fetched["attention"]["kind"] == "manual"
            ):
                detail = fetched
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        assert detail is not None, "派发前暂停应在启动后进入人工暂停"
        assert model_server.requests == [], "暂停期间不得调用模型"
        assert site.stats()["total"] == 0, "派发前已暂停时不应执行初始打开"
        interaction_id = detail["attention"]["interaction_id"]
        continued = await client.post(
            f"/api/v1/exploration-requests/{request_id}/interactions/{interaction_id}/reply",
            json={"intent": "answer"},
        )
        assert continued.status_code == 200, continued.text
        await asyncio.wait_for(task, timeout=20)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["stop_reason"] == "GOAL_REACHED", final["execution"]
        assert len(model_server.requests) == 1
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 1
        assert manual_steps[0]["facts"]["result"] == "continued"
    finally:
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task


async def test_manual_pause_cancel_takes_priority(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))

    def responder(_state: dict[str, Any], _body: dict[str, Any]) -> str:
        time.sleep(1.5)
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "取消优先于人工暂停",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 6,
                "max_model_calls": 4,
                "max_duration_ms": 25_000,
                "max_auto_duration_ms": 15_000,
            },
        },
        headers={"Idempotency-Key": "manual-cancel-priority-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    task2: asyncio.Task[Any] | None = None
    second_id: str | None = None
    try:
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline and len(model_server.requests) < 1:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 1
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        detail: dict[str, Any] | None = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            if (
                isinstance(fetched.get("attention"), dict)
                and fetched["attention"]["kind"] == "manual"
            ):
                detail = fetched
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        assert detail is not None
        interaction_id = detail["attention"]["interaction_id"]
        cancelled = await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
        assert cancelled.status_code == 200, cancelled.text
        assert cancelled.json()["stage"] == "STOPPING"
        assert cancelled.json()["attention"] is None
        duplicate = await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
        assert duplicate.status_code == 200, duplicate.text
        assert duplicate.json()["execution"]["state"] in ("CANCELLING", "CANCELLED")
        await asyncio.wait_for(task, timeout=20)
        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["execution"]["state"] == "CANCELLED", final
        assert final["execution"]["stop_reason"] == "CANCELLED", final
        assert len(model_server.requests) == 1
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        report = exploration["report"]
        intervals = report["manual_interventions"]
        assert len(intervals) == 1, report
        interval = intervals[0]
        assert interval["started_ms"] < interval["ended_ms"]
        assert interval["duration_ms"] == interval["ended_ms"] - interval["started_ms"]
        assert interval["result"] == "CANCELLED"
        assert interval["control_used"] is False
        assert interval["direction"] is None
        assert report["replay_gaps"] == [], report
        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 1, exploration["steps"]
        facts = manual_steps[0]["facts"]
        assert facts["action"] == "manual_intervention"
        assert facts.get("control_used") is not True
        assert facts.get("direction") is None
        late = await client.post(
            f"/api/v1/exploration-requests/{request_id}/interactions/{interaction_id}/reply",
            json={"intent": "answer"},
        )
        assert late.status_code == 410, late.text
        assert late.json()["code"] == "INTERACTION_CANCELLED"
        ref = await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        assert ref.status_code == 404, ref.text
        assert site.stats()["writes"] == []

        # 未进入人工等待即取消：不生成虚假介入或空报告摘要。
        second = await client.post(
            "/api/v1/exploration-requests",
            json={
                "url": f"{site.origin}/",
                "goal": "取消优先于人工暂停",
                "authorized_origins": [site.origin],
                "target_id": "open-site",
                "budget": {
                    "max_steps": 6,
                    "max_model_calls": 4,
                    "max_duration_ms": 25_000,
                    "max_auto_duration_ms": 15_000,
                },
            },
            headers={"Idempotency-Key": "manual-cancel-prewait-01"},
        )
        assert second.status_code == 201, second.text
        second_id = second.json()["id"]
        await client.post(f"/api/v1/exploration-requests/{second_id}/start")
        lease2 = await claim_next_exploration(
            "explore-worker", now_ms(), accept=lambda item: item == second_id
        )
        assert lease2 is not None
        task2 = asyncio.create_task(process_exploration_lease(lease2))
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline and len(model_server.requests) < 2:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 2
        pre_wait_cancel = await client.post(f"/api/v1/exploration-requests/{second_id}/cancel")
        assert pre_wait_cancel.status_code == 200, pre_wait_cancel.text
        await asyncio.wait_for(task2, timeout=20)
        final2 = (await client.get(f"/api/v1/exploration-requests/{second_id}")).json()
        assert final2["execution"]["state"] == "CANCELLED", final2
        assert final2["execution"]["stop_reason"] == "CANCELLED", final2
        assert len(model_server.requests) == 2, "取消后不得再调用模型"
        exploration2 = (await client.get(f"/api/v1/explorations/{final2['result']['id']}")).json()
        report2 = exploration2["report"]
        assert report2["manual_interventions"] == [], report2
        assert report2["replay_gaps"] == [], report2
        assert any(
            step["source"] == "ui" and step["facts"].get("action") == "open"
            for step in exploration2["steps"]
        )
        assert site.stats()["writes"] == []
    finally:
        for pending, pending_id in ((task, request_id), (task2, second_id)):
            if pending is None or pending_id is None:
                continue
            if not pending.done():
                with contextlib.suppress(Exception):
                    await client.post(f"/api/v1/exploration-requests/{pending_id}/cancel")
                pending.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await pending


async def test_manual_control_cancel_keeps_one_interval(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    model_server: _ModelServer,
    site: _TargetSite,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    monkeypatch.setattr(settings, "exploration_model_base_url", f"{model_server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "browser_targets", json.dumps([_open_target(site.origin)]))
    calls = {"count": 0}

    def responder(state: dict[str, Any], _body: dict[str, Any]) -> str:
        calls["count"] += 1
        if calls["count"] == 1:
            page = state.get("page", {})
            picked = next(
                element
                for element in page.get("elements", [])
                if isinstance(element, dict) and element.get("label") == "展开"
            )
            return json.dumps({"action": "click", "index": picked["index"]}, ensure_ascii=False)
        time.sleep(2.0)
        return json.dumps(
            {"action": "finish", "goal_reached": True, "basis": "暂停前旧建议"},
            ensure_ascii=False,
        )

    model_server.responder = responder
    saved = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": f"{site.origin}/",
            "goal": "接管后断线重连再取消仍保留一段介入",
            "authorized_origins": [site.origin],
            "target_id": "open-site",
            "budget": {
                "max_steps": 8,
                "max_model_calls": 6,
                "max_duration_ms": 40_000,
                "max_auto_duration_ms": 25_000,
            },
        },
        headers={"Idempotency-Key": "manual-cancel-interval-01"},
    )
    assert saved.status_code == 201, saved.text
    request_id = saved.json()["id"]
    await client.post(f"/api/v1/exploration-requests/{request_id}/start")
    lease = await claim_next_exploration(
        "explore-worker", now_ms(), accept=lambda item: item == request_id
    )
    assert lease is not None
    task = asyncio.create_task(process_exploration_lease(lease))
    sockets: list[Any] = []
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and len(model_server.requests) < 2:
            await asyncio.sleep(0.05)
        assert len(model_server.requests) == 2, "暂停前应有可读步骤并进入第二次模型请求"
        paused = await client.post(f"/api/v1/exploration-requests/{request_id}/pause")
        assert paused.status_code == 200, paused.text
        detail: dict[str, Any] | None = None
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            fetched = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
            attention = fetched.get("attention")
            if isinstance(attention, dict) and attention.get("kind") == "manual":
                detail = fetched
                break
            assert fetched["result"] is None, fetched
            await asyncio.sleep(0.05)
        assert detail is not None, "未进入人工暂停"
        interaction_id = detail["attention"]["interaction_id"]

        _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
        ref = (
            await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        ).json()
        url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{ref['session_id']}/stream"
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        first = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(first)
        await _receive_until(first, lambda m, _all: m.get("type") == "hello", 5)
        await first.send(json.dumps({"type": "control_request"}))
        granted = await _receive_until(
            first, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert granted[-1]["type"] == "control_granted", granted[-1]
        assert granted[-1]["generation"] == 1
        await _send_input(first, _input_message("key", 1, key="Tab"))
        await first.close()

        frozen: dict[str, Any] | None = None
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            current = (
                await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
            ).json()
            if current["manual"]["state"] == "frozen":
                frozen = current
                break
            await asyncio.sleep(0.05)
        assert frozen is not None, "人工控制断线后应冻结并允许限时重连"

        second = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(second)
        await _receive_until(second, lambda m, _all: m.get("type") == "hello", 5)
        await second.send(json.dumps({"type": "control_reconnect"}))
        reconnected = await _receive_until(
            second, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert reconnected[-1]["type"] == "control_granted", reconnected[-1]
        assert reconnected[-1]["reconnected"] is True
        assert reconnected[-1]["generation"] == 2
        await _send_input(second, _input_message("key", 1, key="Tab"))
        await _send_input(second, _input_message("text", 2, text="CANARY-INPUT-7731"))
        await second.close()

        frozen_again: dict[str, Any] | None = None
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            current = (
                await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
            ).json()
            if current["manual"]["state"] == "frozen":
                frozen_again = current
                break
            await asyncio.sleep(0.05)
        assert frozen_again is not None, "第二次断线后应再次冻结等待重连"

        third = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        sockets.append(third)
        await _receive_until(third, lambda m, _all: m.get("type") == "hello", 5)
        await third.send(json.dumps({"type": "control_reconnect"}))
        reconnected_again = await _receive_until(
            third, lambda m, _all: m.get("type") in ("control_granted", "error"), 5
        )
        assert reconnected_again[-1]["type"] == "control_granted", reconnected_again[-1]
        assert reconnected_again[-1]["generation"] == 3
        await _send_input(third, _input_message("key", 1, key="ArrowDown"))

        calls_before_cancel = len(model_server.requests)
        writes_before_cancel = site.stats()["writes"]
        cancelled = await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
        assert cancelled.status_code == 200, cancelled.text
        assert cancelled.json()["stage"] == "STOPPING"
        assert cancelled.json()["attention"] is None
        await asyncio.wait_for(task, timeout=20)
        assert len(model_server.requests) == calls_before_cancel, "取消后不得再调用模型"
        assert site.stats()["writes"] == writes_before_cancel, "取消后不得写入目标"

        final = (await client.get(f"/api/v1/exploration-requests/{request_id}")).json()
        assert final["status"] == "RESULT", final
        assert final["execution"]["state"] == "CANCELLED", final
        assert final["execution"]["stop_reason"] == "CANCELLED", final
        exploration = (await client.get(f"/api/v1/explorations/{final['result']['id']}")).json()
        assert exploration["stop_reason"] == "CANCELLED"
        report = exploration["report"]
        intervals = report["manual_interventions"]
        assert len(intervals) == 1, report
        interval = intervals[0]
        assert interval["started_ms"] < interval["ended_ms"]
        assert interval["duration_ms"] == interval["ended_ms"] - interval["started_ms"]
        assert interval["result"] == "CANCELLED"
        assert interval["control_used"] is True
        assert interval["direction"] is None
        gaps = report["replay_gaps"]
        assert len(gaps) == 1, report
        assert gaps[0]["step"] == interval["step"]
        assert "可能" in gaps[0]["reason"]
        assert "已修改" not in gaps[0]["reason"]

        click_step = next(
            step
            for step in exploration["steps"]
            if step["source"] == "ui" and step["facts"].get("action") == "click"
        )
        assert click_step["attachment_ref"] is not None
        assert click_step["missing_reason"] is None
        artifacts = {item["id"]: item for item in exploration["artifacts"]}
        shot = artifacts[click_step["attachment_ref"]]
        response = await client.get(f"/api/v1/artifacts/{shot['id']}")
        assert response.status_code == 200, response.text
        assert response.headers["content-type"].startswith("image/png")
        assert len(response.content) == shot["bytes"]
        assert response.content.startswith(b"\x89PNG\r\n\x1a\n")

        manual_steps = [step for step in exploration["steps"] if step["source"] == "manual"]
        assert len(manual_steps) == 1, exploration["steps"]
        facts = manual_steps[0]["facts"]
        assert facts["action"] == "manual_intervention"
        assert not any(
            step["source"] == "ui" and step["facts"].get("action") in ("manual", "key")
            for step in exploration["steps"]
        )
        serialized = json.dumps(
            {"steps": exploration["steps"], "report": report}, ensure_ascii=False
        )
        for marker in ("Tab", "ArrowDown", "CANARY-INPUT-7731", "test-model-key"):
            assert marker not in serialized, f"人工输入不得进入证据: {marker}"

        reviewed = await client.post(
            f"/api/v1/explorations/{exploration['id']}/reviews",
            json={"decision": "CONFIRMED", "reason": "确认人工介入后取消的报告"},
        )
        assert reviewed.status_code == 201, reviewed.text
        after_review = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
        assert all(
            action["action"] in ("open", "click") for action in after_review["safe_actions"]
        ), after_review["safe_actions"]
        assert all(
            action["action"] != "manual_intervention" for action in after_review["safe_actions"]
        )

        late = await client.post(
            f"/api/v1/exploration-requests/{request_id}/interactions/{interaction_id}/reply",
            json={"intent": "answer"},
        )
        assert late.status_code == 410, late.text
        assert late.json()["code"] == "INTERACTION_CANCELLED"
        gone = await client.get(f"/api/v1/exploration-requests/{request_id}/browser-session")
        assert gone.status_code == 404, gone.text
    finally:
        for ws in sockets:
            with contextlib.suppress(Exception):
                await ws.close()
        if not task.done():
            with contextlib.suppress(Exception):
                await client.post(f"/api/v1/exploration-requests/{request_id}/cancel")
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
