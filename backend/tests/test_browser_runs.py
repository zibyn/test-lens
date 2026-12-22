"""Real hosted-browser live runs: executor container, target site and worker."""

from __future__ import annotations

import asyncio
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
from conftest import create_build, create_environment, create_system, save_suite
from httpx import AsyncClient

from test_lens.config import settings
from test_lens.execution.worker import drain_run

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
    name = f"tl-exec-{os.getpid()}-{secrets.token_hex(3)}"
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
            except (urllib.error.URLError, OSError) as exc:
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
            except urllib.error.URLError, OSError:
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

    def start(mode: str = "normal") -> _TargetSite:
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


def _configure_target(
    monkeypatch: pytest.MonkeyPatch,
    *,
    site_origin: str,
    target_id: str = "health",
    allowed_users: list[str] | None = None,
    system_id: str = "test-lens",
    build_id: str | None = None,
    reset_url: str | None = None,
    cleanup_url: str | None = None,
) -> None:
    target: dict[str, Any] = {
        "id": target_id,
        "name": "见微健康检查",
        "allowed_users": allowed_users or ["usr_tester"],
        "entry_url": f"{site_origin}/selftest",
        "allowed_origins": [site_origin],
        "dependency_origins": [],
        "login_mode": "none",
        "system_id": system_id,
    }
    if build_id is not None:
        target["build_id"] = build_id
    if reset_url is not None:
        target["reset_url"] = reset_url
    if cleanup_url is not None:
        target["cleanup_url"] = cleanup_url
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


def _run_payload(build_id: str, environment_id: str = "browser") -> dict[str, Any]:
    return {
        "system_id": "test-lens",
        "build_id": build_id,
        "environment_id": environment_id,
        "suite": {"id": "health-check", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
    }


async def test_live_browser_three_rows(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    response = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "browser-three-rows-01"},
    )
    assert response.status_code == 202, response.text
    run_id = response.json()["id"]
    await drain_run(run_id)

    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert (run["state"], run["expected"], run["settled"]) == ("FINISHED", 3, 3)
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()
    assert trials["total"] == 3
    assert {trial["row_id"]: trial["verdict"] for trial in trials["items"]} == {
        "database": "PASS",
        "redis": "PASS",
        "storage": "PASS",
    }
    for trial in trials["items"]:
        detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
        assert detail["result"]["facts"]["status"] == {"text": "正常"}
        check = next(item for item in detail["result"]["checks"] if item["id"] == "status_text")
        assert (check["actual"], check["expected"], check["status"]) == ("正常", "正常", "PASS")
        attempt = detail["attempts"][0]
        assert attempt["state"] == "COMPLETED" and attempt["dispatched_ms"] is not None
        trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
        trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
        trace = json.loads(trace_res.content.decode("utf-8"))
        assert [(step["step_id"], step["status"]) for step in trace["steps"]] == [
            ("open", "OK"),
            ("expand", "OK"),
            ("status", "OK"),
        ]
        assert not any(item.get("kind") in ("reset", "cleanup") for item in trace["operations"])

    runs = (await client.get("/api/v1/runs")).json()
    assert runs["total"] == 1
    test_report = await client.get(f"/api/v1/runs/{run_id}/reports/test")
    analysis_report = await client.get(f"/api/v1/runs/{run_id}/reports/analysis")
    assert test_report.status_code == 200 and analysis_report.status_code == 200
    assert "运行状态：`FINISHED`" in test_report.text
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "CLEAR"

    stats = site.stats()
    assert stats["writes"] == []
    assert stats["requests"] == ["GET /selftest"] * 3


async def test_live_browser_missing_text(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("missing")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    response = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "browser-missing-text-01"},
    )
    assert response.status_code == 202, response.text
    run_id = response.json()["id"]
    await drain_run(run_id)

    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    by_row = {trial["row_id"]: trial for trial in trials}
    assert by_row["database"]["verdict"] == "PASS"
    assert by_row["redis"]["verdict"] == "PASS"
    assert by_row["storage"]["verdict"] == "UNKNOWN"
    assert by_row["storage"]["reason"] == "MISSING_TEXT"
    detail = (await client.get(f"/api/v1/trials/{by_row['storage']['id']}")).json()
    check = next(item for item in detail["result"]["checks"] if item["id"] == "status_text")
    assert (check["status"], check["actual"], check["expected"]) == ("UNKNOWN", None, "正常")
    summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    assert (summary["totals"]["passed"], summary["totals"]["unknown"]) == (2, 1)
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "INCOMPLETE"
    assert (await client.get(f"/api/v1/runs/{run_id}")).json()["state"] == "FINISHED"


async def _login_user(client_factory: Any, username: str, password: str) -> AsyncClient:
    http = client_factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http


async def test_live_browser_owner_and_scope(
    browser_runtime: dict[str, Any],
    target_sites: Any,
    client_factory: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.identity import service as identity_service

    await identity_service.create_user("alice", "alice-password-1", "usr_alice")
    await identity_service.create_user("bob", "bob-password-1", "usr_bob")
    alice = await _login_user(client_factory, "alice", "alice-password-1")
    bob = await _login_user(client_factory, "bob", "bob-password-1")

    site = target_sites("abnormal")
    build = await _seed_browser(
        alice,
        monkeypatch,
        site_origin=site.origin,
        allowed_users=["usr_alice", "usr_bob"],
    )
    created = await alice.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "browser-owner-alice-01"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    await drain_run(run_id)

    trials = (await alice.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    failed_trial = next(trial for trial in trials if trial["row_id"] == "redis")
    assert failed_trial["verdict"] == "FAIL"
    detail = (await alice.get(f"/api/v1/trials/{failed_trial['id']}")).json()
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    finding_res = await alice.post(
        "/api/v1/findings",
        json={
            "run_id": run_id,
            "trial_id": failed_trial["id"],
            "check_id": "status_text",
            "title": "Redis 状态异常",
            "review_note": "界面显示异常",
        },
    )
    assert finding_res.status_code == 201, finding_res.text
    finding_id = finding_res.json()["id"]

    # Bob cannot list or read Alice's run, trial, report, comparison or artifact.
    assert (await bob.get("/api/v1/runs")).json()["total"] == 0
    assert (await bob.get(f"/api/v1/runs/{run_id}")).status_code == 404
    assert (await bob.get(f"/api/v1/runs/{run_id}/trials")).status_code == 404
    assert (await bob.get(f"/api/v1/trials/{failed_trial['id']}")).status_code == 404
    assert (await bob.get(f"/api/v1/runs/{run_id}/summary")).status_code == 404
    assert (await bob.get(f"/api/v1/runs/{run_id}/gate-decision")).status_code == 404
    assert (await bob.get(f"/api/v1/runs/{run_id}/reports/test")).status_code == 404
    assert (await bob.get(f"/api/v1/runs/{run_id}/reports/analysis")).status_code == 404
    assert (await bob.get(f"/api/v1/artifacts/{trace_artifact['id']}")).status_code == 404
    assert (
        await bob.post(f"/api/v1/runs/{run_id}/comparisons", json={"basis_run_id": run_id})
    ).status_code == 404

    # Bob's own run is visible to him, but he cannot use Alice's run as a baseline.
    bob_run = await bob.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "browser-owner-bob-01"},
    )
    assert bob_run.status_code == 202, bob_run.text
    bob_run_id = bob_run.json()["id"]
    await drain_run(bob_run_id)
    assert (await bob.get("/api/v1/runs")).json()["total"] == 1
    assert (await bob.get(f"/api/v1/runs/{bob_run_id}")).status_code == 200
    cross_basis = await bob.post(
        f"/api/v1/runs/{bob_run_id}/comparisons", json={"basis_run_id": run_id}
    )
    assert cross_basis.status_code == 404, cross_basis.text

    # Findings and retest associations are owner-only as well.
    assert (await bob.get("/api/v1/findings")).json()["total"] == 0
    assert (await bob.get(f"/api/v1/findings/{finding_id}")).status_code == 404
    hijack_finding = await bob.post(
        "/api/v1/findings",
        json={
            "run_id": run_id,
            "trial_id": failed_trial["id"],
            "check_id": "status_text",
            "title": "越权建立问题",
            "review_note": "",
        },
    )
    assert hijack_finding.status_code == 404, hijack_finding.text
    hijack_retest = await bob.post(
        f"/api/v1/findings/{finding_id}/retests",
        json={"run_id": bob_run_id},
    )
    assert hijack_retest.status_code == 404, hijack_retest.text

    assert (await alice.get(f"/api/v1/findings/{finding_id}")).status_code == 200
    assert (await alice.get("/api/v1/findings")).json()["total"] == 1


async def test_browser_target_guards(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await create_system(client, "test-lens", "见微测试部署")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(client, "browser", "服务器浏览器", "browser", {"target_id": "health"})
    await save_suite(client, "health-check", ONLINE_SUITE)

    bad_config = await client.post(
        "/api/v1/environments",
        json={"id": "bad", "name": "坏配置", "adapter": "browser", "config": {}},
    )
    assert bad_config.status_code == 422
    assert bad_config.json()["field"] == "config"

    def payload(environment_id: str = "browser"):
        body = _run_payload(build["id"], environment_id)
        body["system_id"] = "test-lens"
        return body

    _configure_target(
        monkeypatch,
        site_origin="http://127.0.0.1:9",
        allowed_users=["usr_other"],
        build_id=build["id"],
    )
    unauthorized = await client.post(
        "/api/v1/runs",
        json=payload(),
        headers={"Idempotency-Key": "browser-guard-unauthorized"},
    )
    assert unauthorized.status_code == 403, unauthorized.text
    assert unauthorized.json()["code"] == "TARGET_NOT_AUTHORIZED"

    _configure_target(
        monkeypatch,
        site_origin="http://127.0.0.1:9",
        build_id="bld_other",
    )
    mismatch = await client.post(
        "/api/v1/runs",
        json=payload(),
        headers={"Idempotency-Key": "browser-guard-mismatch"},
    )
    assert mismatch.status_code == 422, mismatch.text
    assert mismatch.json()["code"] == "BUILD_TARGET_MISMATCH"
    assert mismatch.json()["field"] == "build_id"

    _configure_target(
        monkeypatch,
        site_origin="http://127.0.0.1:9",
        build_id=build["id"],
    )
    monkeypatch.setattr(settings, "browser_executor_url", "http://127.0.0.1:9")
    monkeypatch.setattr(settings, "browser_executor_token", "token")
    not_ready = await client.post(
        "/api/v1/runs",
        json=payload(),
        headers={"Idempotency-Key": "browser-guard-not-ready"},
    )
    assert not_ready.status_code == 503, not_ready.text
    assert not_ready.json()["code"] == "EXECUTOR_NOT_READY"
    assert "未就绪" in not_ready.json()["message"]


async def test_browser_ready_check_does_not_block_event_loop(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await create_system(client, "test-lens", "见微测试部署")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(client, "browser", "服务器浏览器", "browser", {"target_id": "health"})
    await save_suite(client, "health-check", ONLINE_SUITE)
    _configure_target(
        monkeypatch,
        site_origin="http://127.0.0.1:9",
        build_id=build["id"],
    )

    received = threading.Event()
    release = threading.Event()

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def do_GET(self) -> None:  # noqa: N802
            received.set()
            release.wait(2.0)
            payload = json.dumps(
                {"ready": False, "reason": "执行器忙"}, ensure_ascii=False
            ).encode()
            try:
                self.send_response(503)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
            except BrokenPipeError:
                pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    monkeypatch.setattr(
        settings, "browser_executor_url", f"http://127.0.0.1:{server.server_address[1]}"
    )
    monkeypatch.setattr(settings, "browser_executor_token", "token")
    try:
        started = time.monotonic()
        request_task = asyncio.create_task(
            client.post(
                "/api/v1/runs",
                json=_run_payload(build["id"]),
                headers={"Idempotency-Key": "browser-ready-nonblocking"},
            )
        )
        got = await asyncio.to_thread(received.wait, 2.5)
        assert got, "未收到执行器就绪检查请求"
        elapsed = time.monotonic() - started
        assert elapsed < 1.0, f"就绪检查阻塞了事件循环: {elapsed:.2f}s"
        health = await asyncio.wait_for(client.get("/api/health"), timeout=1.0)
        assert health.status_code == 200
        release.set()
        response = await asyncio.wait_for(request_task, timeout=5)
        assert response.status_code == 503, response.text
        assert response.json()["code"] == "EXECUTOR_NOT_READY"
        assert "执行器忙" in response.json()["message"]
    finally:
        release.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


async def test_live_browser_policy_freeze_blocks_comparison(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    first = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "browser-freeze-first"},
    )
    assert first.status_code == 202, first.text
    first_id = first.json()["id"]
    await drain_run(first_id)

    _configure_target(
        monkeypatch,
        site_origin=site.origin,
        allowed_users=["usr_tester", "usr_other"],
        build_id=build["id"],
    )
    second = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "browser-freeze-second"},
    )
    assert second.status_code == 202, second.text
    second_id = second.json()["id"]
    await drain_run(second_id)

    compared = await client.post(
        f"/api/v1/runs/{second_id}/comparisons",
        json={"basis_run_id": first_id},
    )
    assert compared.status_code == 422, compared.text
    assert compared.json()["code"] == "BASIS_MISMATCH"
    assert "站点授权策略" in compared.json()["message"]
    assert "target_policy_version" in compared.json()["message"]


async def test_live_browser_hook_policy_freeze_blocks_comparison(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    _configure_target(
        monkeypatch,
        site_origin=site.origin,
        build_id=build["id"],
        reset_url=f"{site.origin}/reset",
        cleanup_url=f"{site.origin}/cleanup",
    )
    first = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "browser-hook-freeze-first"},
    )
    assert first.status_code == 202, first.text
    first_id = first.json()["id"]
    await drain_run(first_id)

    _configure_target(
        monkeypatch,
        site_origin=site.origin,
        build_id=build["id"],
        reset_url=f"{site.origin}/reset",
        cleanup_url=f"{site.origin}/cleanup-v2",
    )
    second = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "browser-hook-freeze-second"},
    )
    assert second.status_code == 202, second.text
    second_id = second.json()["id"]
    await drain_run(second_id)

    compared = await client.post(
        f"/api/v1/runs/{second_id}/comparisons",
        json={"basis_run_id": first_id},
    )
    assert compared.status_code == 422, compared.text
    assert compared.json()["code"] == "BASIS_MISMATCH"
    assert "target_policy_version" in compared.json()["message"]
