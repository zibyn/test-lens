"""Read-only live browser stream: owner/origin checks, revocation and stale sessions."""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import secrets
import socket
import subprocess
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
from test_lens.execution import service as execution_service
from test_lens.execution.scheduler import claim_next
from test_lens.execution.worker import process_lease
from test_lens.identity import service as identity_service
from test_lens.identity.principal import Principal
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.errors import ApiError

ROOT = Path(__file__).resolve().parents[2]
RUNNER_DIR = ROOT / "runner"
ONLINE_SUITE = json.loads((ROOT / "selftest" / "online-suite.json").read_text(encoding="utf-8"))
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
    name = f"tl-stream-exec-{os.getpid()}-{secrets.token_hex(3)}"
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
    last: str = "尚未响应"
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
    def __init__(self, mode: str) -> None:
        self.mode = mode
        self.port = _free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        env = {
            **os.environ,
            "BROWSER_TESTSITE_HOST": "127.0.0.1",
            "BROWSER_TESTSITE_PORT": str(self.port),
        }
        self.proc = subprocess.Popen(
            ["node", str(RUNNER_DIR / "testsite" / "server.mjs"), mode],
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
            except OSError, Exception:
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
def target_sites() -> Any:
    sites: list[_TargetSite] = []

    def start(mode: str = "slow") -> _TargetSite:
        site = _TargetSite(mode)
        sites.append(site)
        return site

    yield start
    for site in sites:
        site.close()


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
        app,
        host="127.0.0.1",
        port=port,
        log_level="warning",
        lifespan="off",
        ws="websockets",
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
        yield {
            "ws_url": f"ws://127.0.0.1:{port}",
            "origin": f"http://127.0.0.1:{port}",
        }
    finally:
        server.should_exit = True
        with contextlib.suppress(Exception):
            await asyncio.wait_for(task, timeout=5)


def _configure_target(
    monkeypatch: pytest.MonkeyPatch,
    *,
    site_origin: str,
    allowed_users: list[str] | None = None,
    system_id: str = "test-lens",
    build_id: str | None = None,
    name: str = "见微健康检查",
) -> None:
    target: dict[str, Any] = {
        "id": "health",
        "name": name,
        "allowed_users": allowed_users or ["usr_tester"],
        "entry_url": f"{site_origin}/selftest",
        "allowed_origins": [site_origin],
        "dependency_origins": [],
        "login_mode": "none",
        "system_id": system_id,
    }
    if build_id is not None:
        target["build_id"] = build_id
    monkeypatch.setattr(settings, "browser_targets", json.dumps([target], ensure_ascii=False))


async def _seed_browser(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    *,
    site_origin: str,
    allowed_users: list[str] | None = None,
) -> dict[str, Any]:
    await create_system(client, "test-lens", "见微测试部署")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(
        client,
        "browser",
        "服务器浏览器",
        "browser",
        {"target_id": "health"},
    )
    await save_suite(client, "health-check", ONLINE_SUITE)
    _configure_target(
        monkeypatch,
        site_origin=site_origin,
        allowed_users=allowed_users,
        build_id=build["id"],
    )
    return build


def _run_payload(build_id: str, *, selection: dict[str, Any] | None = None) -> dict[str, Any]:
    return {
        "system_id": "test-lens",
        "build_id": build_id,
        "environment_id": "browser",
        "suite": {"id": "health-check", "version": 1},
        "repeats": 1,
        "selection": selection
        or {"kind": "selected", "pairs": [{"case_id": "health", "row_id": "database"}]},
    }


async def _login_web(client_factory: Any, username: str, password: str) -> tuple[AsyncClient, str]:
    http = client_factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    cookie = response.headers["set-cookie"].split(";", 1)[0]
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http, cookie


async def _activate_run(client: AsyncClient, run_id: str) -> dict[str, Any]:
    lease = await claim_next("worker-stream", now_ms(), accept=lambda item: item.run_id == run_id)
    assert lease is not None
    task = asyncio.create_task(process_lease(lease))
    owner = Principal(user_id="usr_tester", username="tester", kind="web")
    active = None
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline and active is None:
        try:
            active = await execution_service.get_active_browser_session_for_trial(
                lease.trial_id, owner
            )
        except ApiError:
            await asyncio.sleep(0.05)
    assert active is not None, "活动浏览器会话未登记"
    return {"run_id": run_id, "lease": lease, "task": task, "active": active}


async def _start_active_trial(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    *,
    site: _TargetSite,
    key: str,
    allowed_users: list[str] | None = None,
) -> dict[str, Any]:
    build = await _seed_browser(
        client, monkeypatch, site_origin=site.origin, allowed_users=allowed_users
    )
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": key},
    )
    assert created.status_code == 202, created.text
    started = await _activate_run(client, created.json()["id"])
    started["build_id"] = build["id"]
    return started


async def _cancel_trial(client: AsyncClient, run_id: str, task: asyncio.Task[Any]) -> None:
    with contextlib.suppress(Exception):
        await client.post(f"/api/v1/runs/{run_id}/cancel")
    with contextlib.suppress(TimeoutError, asyncio.CancelledError, Exception):
        await asyncio.wait_for(task, timeout=20)
    if not task.done():
        task.cancel()
        with contextlib.suppress(asyncio.CancelledError, Exception):
            await task


async def _receive_until(ws: Any, predicate: Any, timeout: float = 5.0) -> list[dict[str, Any]]:
    seen: list[dict[str, Any]] = []
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        remaining = max(0.05, deadline - time.monotonic())
        raw = await asyncio.wait_for(ws.recv(), timeout=remaining)
        message = json.loads(raw)
        seen.append(message)
        if predicate(message, seen):
            return seen
    raise AssertionError(f"未在限定时间内收到期望消息: {seen}")


async def _expect_rejected(url: str, headers: dict[str, str], timeout: float = 5.0) -> None:
    try:
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=timeout)
    except TimeoutError, InvalidStatus, ConnectionClosed, OSError:
        return
    except Exception:  # noqa: BLE001 - handshake rejection surfaces as different errors
        return
    try:
        raw = await asyncio.wait_for(ws.recv(), timeout=min(timeout, 1.5))
    except ConnectionClosed:
        return
    await ws.close()
    raise AssertionError(f"不应接受连接或发送数据: {raw!r}")


async def test_stream_owner_and_origin(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    site = target_sites("slow")
    started = await _start_active_trial(client, monkeypatch, site=site, key="stream-owner-01")
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    try:
        url = (
            f"{stream_server['ws_url']}/api/v1/browser-sessions/"
            f"{started['active'].session_id}/stream"
        )
        headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            messages = await _receive_until(ws, lambda m, _all: m.get("type") == "frame", 6)
            hello = next(item for item in messages if item.get("type") == "hello")
            assert hello["session_id"] == started["active"].session_id
            assert hello["role"] == "viewer"
            assert hello["can_input"] is False
            assert hello["viewport"] == {"width": 1280, "height": 720}
            frame = next(item for item in messages if item.get("type") == "frame")
            assert isinstance(frame["seq"], int) and frame["seq"] >= 1
            assert frame["media_type"] == "image/jpeg"
            raw_bytes = __import__("base64").b64decode(frame["data_base64"])
            assert raw_bytes.startswith(b"\xff\xd8")
            assert len(raw_bytes) == frame["bytes"]

            await ws.send(json.dumps({"type": "input", "kind": "click", "x": 10, "y": 10}))
            replies = await _receive_until(ws, lambda m, _all: m.get("type") == "error", 3)
            error = next(item for item in replies if item.get("type") == "error")
            assert error["code"] == "READ_ONLY"
        stats = site.stats()
        assert stats["writes"] == []
        assert stats["inputs"] == []

        await _expect_rejected(
            url,
            {"Cookie": owner_cookie, "Origin": "https://evil.example"},
        )
        await _expect_rejected(url, {"Cookie": owner_cookie})

        await identity_service.create_user("other", "other-password-1", "usr_other")
        _, other_cookie = await _login_web(client_factory, "other", "other-password-1")
        await _expect_rejected(
            url,
            {"Cookie": other_cookie, "Origin": stream_server["origin"]},
        )
    finally:
        await _cancel_trial(client, started["run_id"], started["task"])


async def _expect_closed(ws: Any, timeout: float = 4.0) -> Any:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            await asyncio.wait_for(ws.recv(), timeout=max(0.05, deadline - time.monotonic()))
        except ConnectionClosed as exc:
            return exc
    raise AssertionError("连接未在限定时间内关闭")


async def test_revoked_run_browser_session_reference_rejected(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("watch")
    started = await _start_active_trial(client, monkeypatch, site=site, key="stream-revoke-ref-01")
    try:
        ref = await client.get(f"/api/v1/runs/{started['run_id']}/browser-session")
        assert ref.status_code == 200, ref.text
        _configure_target(
            monkeypatch,
            site_origin=site.origin,
            allowed_users=["usr_other"],
            build_id=started["build_id"],
        )
        revoked = await client.get(f"/api/v1/runs/{started['run_id']}/browser-session")
        assert revoked.status_code == 404, revoked.text
    finally:
        await _cancel_trial(client, started["run_id"], started["task"])


async def test_unrelated_target_change_keeps_stream(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    site = target_sites("watch")
    started = await _start_active_trial(client, monkeypatch, site=site, key="stream-unrelated-01")
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{started['active'].session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    try:
        async with websockets.connect(url, additional_headers=headers, open_timeout=5) as ws:
            await _receive_until(ws, lambda message, _all: message.get("type") == "frame", 6)
            # 改站点名称或增加其他授权用户不应中断正在执行的画面。
            _configure_target(
                monkeypatch,
                site_origin=site.origin,
                allowed_users=["usr_tester", "usr_other"],
                build_id=started["build_id"],
                name="见微健康检查（更名）",
            )
            await asyncio.sleep(0.8)
            deadline = time.monotonic() + 0.7
            while time.monotonic() < deadline:
                try:
                    raw = await asyncio.wait_for(
                        ws.recv(), timeout=max(0.05, deadline - time.monotonic())
                    )
                except TimeoutError:
                    break
                message = json.loads(raw)
                assert message.get("type") != "error", message
            assert not started["task"].done(), "站点无关配置变化不应终止任务"
            # 撤销发起人授权仍须关闭画面。
            _configure_target(
                monkeypatch,
                site_origin=site.origin,
                allowed_users=["usr_other"],
                build_id=started["build_id"],
            )
            closed = await _expect_closed(ws, timeout=4)
            assert closed.rcvd is not None
            assert closed.rcvd.code in (4404, 1008)
    finally:
        await _cancel_trial(client, started["run_id"], started["task"])


async def test_logout_closes_stream(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    site = target_sites("watch")
    started = await _start_active_trial(client, monkeypatch, site=site, key="stream-logout-01")
    owner_http, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    url = f"{stream_server['ws_url']}/api/v1/browser-sessions/{started['active'].session_id}/stream"
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    try:
        ws = await websockets.connect(url, additional_headers=headers, open_timeout=5)
        try:
            await _receive_until(ws, lambda message, _all: message.get("type") == "frame", 6)
            logout = await owner_http.delete("/api/v1/session")
            assert logout.status_code == 204, logout.text
            closed = await _expect_closed(ws, timeout=4)
            assert closed.rcvd is not None
            assert closed.rcvd.code in (4401, 1008)
        finally:
            await ws.close()
        await _expect_rejected(url, headers)
    finally:
        await _cancel_trial(client, started["run_id"], started["task"])


async def test_stale_stream_rejected(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
    stream_server: dict[str, str],
) -> None:
    site = target_sites("watch")
    started = await _start_active_trial(client, monkeypatch, site=site, key="stream-stale-01")
    _, owner_cookie = await _login_web(client_factory, "tester", "tester-password-1")
    old_url = (
        f"{stream_server['ws_url']}/api/v1/browser-sessions/{started['active'].session_id}/stream"
    )
    headers = {"Cookie": owner_cookie, "Origin": stream_server["origin"]}
    second_task: asyncio.Task[Any] | None = None
    second_run_id: str | None = None
    try:
        ws = await websockets.connect(old_url, additional_headers=headers, open_timeout=5)
        try:
            await _receive_until(ws, lambda message, _all: message.get("type") == "frame", 6)
            async with async_session_factory() as session:
                async with session.begin():
                    await session.execute(
                        text(
                            "UPDATE browser_sessions SET lease_until_ms = :until "
                            "WHERE session_id = :session_id"
                        ),
                        {
                            "until": now_ms() - 1,
                            "session_id": started["active"].session_id,
                        },
                    )
            closed = await _expect_closed(ws, timeout=4)
            assert closed.rcvd is not None
            assert closed.rcvd.code in (4404, 1008)
        finally:
            await ws.close()
        await _expect_rejected(old_url, headers)

        await _cancel_trial(client, started["run_id"], started["task"])

        created = await client.post(
            "/api/v1/runs",
            json=_run_payload(started["build_id"]),
            headers={"Idempotency-Key": "stream-stale-02"},
        )
        assert created.status_code == 202, created.text
        second_run_id = created.json()["id"]
        second = await _activate_run(client, second_run_id)
        second_task = second["task"]
        assert second["active"].session_id != started["active"].session_id
        await _expect_rejected(old_url, headers)
        new_url = (
            f"{stream_server['ws_url']}/api/v1/browser-sessions/"
            f"{second['active'].session_id}/stream"
        )
        async with websockets.connect(
            new_url, additional_headers=headers, open_timeout=5
        ) as next_ws:
            messages = await _receive_until(
                next_ws, lambda message, _all: message.get("type") == "frame", 6
            )
            assert any(message.get("type") == "frame" for message in messages)
        await _cancel_trial(client, second_run_id, second_task)
        second_task = None
    finally:
        if second_task is not None and second_run_id is not None:
            await _cancel_trial(client, second_run_id, second_task)
