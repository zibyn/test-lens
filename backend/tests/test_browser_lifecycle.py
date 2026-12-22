"""Hosted browser lifecycle: idempotency, cancellation, lease loss and recovery."""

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
from conftest import create_build, create_environment, create_system, save_suite
from httpx import AsyncClient
from sqlalchemy import text

from test_lens.config import settings
from test_lens.evaluation.results import minimal_result
from test_lens.execution.scheduler import (
    TrialOutcome,
    claim_next,
    commit_trial,
    mark_dispatched,
    reap_expired,
)
from test_lens.execution.worker import Supervisor, drain_run, process_lease
from test_lens.reporting.service import finalize_run
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory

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
    name = f"tl-lifecycle-exec-{os.getpid()}-{secrets.token_hex(3)}"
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


def _run_payload(
    build_id: str,
    *,
    selection: dict[str, Any] | None = None,
    repeats: int = 1,
    environment_id: str = "browser",
) -> dict[str, Any]:
    return {
        "system_id": "test-lens",
        "build_id": build_id,
        "environment_id": environment_id,
        "suite": {"id": "health-check", "version": 1},
        "repeats": repeats,
        "selection": selection or {"kind": "all"},
    }


def _single_row_selection() -> dict[str, Any]:
    return {
        "kind": "selected",
        "pairs": [{"case_id": "health", "row_id": "database"}],
    }


async def _expire_lease(trial_id: str, value: int) -> None:
    async with async_session_factory() as session:
        async with session.begin():
            await session.execute(
                text("UPDATE trials SET lease_until_ms = :until WHERE id = :id"),
                {"until": value, "id": trial_id},
            )


async def test_duplicate_start(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    payload = _run_payload(build["id"])
    first = await client.post(
        "/api/v1/runs", json=payload, headers={"Idempotency-Key": "lifecycle-dup-01"}
    )
    assert first.status_code == 202, first.text
    run_id = first.json()["id"]

    retried = await client.post(
        "/api/v1/runs", json=payload, headers={"Idempotency-Key": "lifecycle-dup-01"}
    )
    assert retried.status_code == 202, retried.text
    assert retried.json()["id"] == run_id
    assert retried.json()["state"] == "QUEUED"
    assert (await client.get("/api/v1/runs")).json()["total"] == 1

    changed = await client.post(
        "/api/v1/runs",
        json={**payload, "repeats": 2},
        headers={"Idempotency-Key": "lifecycle-dup-01"},
    )
    assert changed.status_code == 409, changed.text
    assert changed.json()["code"] == "IDEMPOTENCY_CONFLICT"

    refreshed = await client.get(f"/api/v1/runs/{run_id}")
    assert refreshed.status_code == 200
    assert refreshed.json()["id"] == run_id
    assert refreshed.json()["state"] == "QUEUED"
    assert site.stats()["total"] == 0, "排队和刷新不得访问目标"

    rerun = await client.post(
        "/api/v1/runs", json=payload, headers={"Idempotency-Key": "lifecycle-dup-02"}
    )
    assert rerun.status_code == 202, rerun.text
    assert rerun.json()["id"] != run_id
    assert (await client.get("/api/v1/runs")).json()["total"] == 2


async def test_recover_without_wakeup(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)

    from test_lens import tasks

    async def _lost_wakeup(_run_id: str) -> None:
        raise RuntimeError("wakeup lost")

    monkeypatch.setattr(tasks.execute_run, "kiq", _lost_wakeup)
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-recover-01"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]

    # A previous worker took the trial but never dispatched it before dying.
    current = now_ms()
    ghost = await claim_next("ghost-worker", current)
    assert ghost is not None and ghost.run_id == run_id
    await _expire_lease(ghost.trial_id, current - 1)

    # Redis heartbeat is unavailable: new runs are rejected while the already
    # accepted run still recovers from PostgreSQL.
    dead_port = _free_port()
    monkeypatch.setattr(settings, "redis_url", f"redis://127.0.0.1:{dead_port}/15")
    rejected = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-recover-02"},
    )
    assert rejected.status_code == 503, rejected.text
    assert rejected.json()["code"] == "WORKER_OFFLINE"
    assert site.stats()["total"] == 0

    supervisor = Supervisor("recover-worker")
    try:
        for _ in range(60):
            await supervisor.tick()
            pending = list(supervisor.inflight.values())
            if pending:
                await asyncio.gather(*pending)
            run = (await client.get(f"/api/v1/runs/{run_id}")).json()
            if run["state"] == "FINISHED":
                break
            await asyncio.sleep(0.05)
    finally:
        await supervisor.stop()

    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "FINISHED", run
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert trials[0]["verdict"] == "PASS"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert [(a["epoch"], a["state"]) for a in detail["attempts"]] == [
        (1, "EXPIRED"),
        (2, "COMPLETED"),
    ]
    assert detail["attempts"][0]["dispatched_ms"] is None
    assert site.stats()["requests"] == ["GET /selftest"]


async def test_late_result_rejected(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-late-01"},
    )
    assert created.status_code == 202, created.text

    current = now_ms()
    stale = await claim_next("worker-a", current)
    assert stale is not None and stale.epoch == 1
    await _expire_lease(stale.trial_id, current - 1)
    assert await reap_expired(current) == 1
    fresh = await claim_next("worker-b", current)
    assert fresh is not None and fresh.epoch == 2

    late = TrialOutcome(state="DONE", verdict="PASS", reason=None, result=minimal_result())
    assert await commit_trial(stale, late, now_ms()) is False
    detail = (await client.get(f"/api/v1/trials/{fresh.trial_id}")).json()
    assert detail["trial"]["state"] == "RUNNING"
    assert detail["trial"]["epoch"] == 2
    assert detail["trial"]["verdict"] is None
    assert site.stats()["total"] == 0

    await process_lease(fresh)
    detail = (await client.get(f"/api/v1/trials/{fresh.trial_id}")).json()
    assert detail["trial"]["state"] == "DONE"
    assert detail["trial"]["verdict"] == "PASS"
    assert [a["epoch"] for a in detail["attempts"]] == [1, 2]
    assert detail["attempts"][0]["state"] == "EXPIRED"
    assert detail["attempts"][1]["state"] == "COMPLETED"
    assert {a["epoch"] for a in detail["artifacts"]} == {2}
    assert site.stats()["requests"] == ["GET /selftest"]

    assert await commit_trial(stale, late, now_ms()) is False
    unchanged = (await client.get(f"/api/v1/trials/{fresh.trial_id}")).json()
    assert unchanged["trial"]["verdict"] == "PASS"
    assert [a["epoch"] for a in unchanged["attempts"]] == [1, 2]


async def test_lease_expired_after_dispatch(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-dispatch-01"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]

    current = now_ms()
    lease = await claim_next("worker-lost", current)
    assert lease is not None
    assert await mark_dispatched(lease, current) is True
    await _expire_lease(lease.trial_id, current - 1)
    assert await reap_expired(current) == 1

    detail = (await client.get(f"/api/v1/trials/{lease.trial_id}")).json()
    assert detail["trial"]["state"] == "DONE"
    assert detail["trial"]["verdict"] == "UNKNOWN"
    assert detail["trial"]["reason"] == "EFFECT_UNKNOWN"
    assert detail["attempts"][0]["state"] == "EXPIRED"
    assert detail["attempts"][0]["error_code"] == "EFFECT_UNKNOWN"
    assert detail["attempts"][0]["dispatched_ms"] is not None
    assert await claim_next("worker-other", now_ms()) is None, "已派发失联不得自行重放"
    assert site.stats()["total"] == 0

    assert await finalize_run(run_id, now_ms()) is True
    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "FINISHED"
    summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    assert summary["totals"]["unknown"] == 1
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "INCOMPLETE"
    assert (
        await commit_trial(
            lease,
            TrialOutcome(state="DONE", verdict="PASS", reason=None, result=minimal_result()),
            now_ms(),
        )
        is False
    )


async def _wait_for_site_request_count(
    site: _TargetSite, expected: str, minimum: int, timeout: float = 15.0
) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if site.stats()["requests"].count(expected) >= minimum:
            return
        await asyncio.sleep(0.05)
    raise AssertionError(f"目标站点未收到足够的 {expected} 请求: {site.stats()}")


async def test_cancel_vs_complete(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("slow")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)

    # Completion sealed before cancel keeps the sealed result.
    completed = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-cancel-complete"},
    )
    assert completed.status_code == 202, completed.text
    completed_id = completed.json()["id"]
    await drain_run(completed_id)
    sealed = (await client.get(f"/api/v1/runs/{completed_id}")).json()
    assert sealed["state"] == "FINISHED"
    report_before = (await client.get(f"/api/v1/runs/{completed_id}/reports/test")).text
    late_cancel = await client.post(f"/api/v1/runs/{completed_id}/cancel")
    assert late_cancel.status_code == 200
    assert late_cancel.json()["state"] == "FINISHED"
    assert late_cancel.json()["ended_ms"] == sealed["ended_ms"]
    assert (await client.get(f"/api/v1/runs/{completed_id}/reports/test")).text == report_before
    completed_trials = (await client.get(f"/api/v1/runs/{completed_id}/trials")).json()["items"]
    assert completed_trials[0]["verdict"] == "PASS"

    # Cancelling a queued run never visits the target.
    requests_before_queue_cancel = len(site.stats()["requests"])
    queued = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-cancel-queued"},
    )
    assert queued.status_code == 202, queued.text
    queued_id = queued.json()["id"]
    cancel_queued = await client.post(f"/api/v1/runs/{queued_id}/cancel")
    assert cancel_queued.status_code == 200
    assert cancel_queued.json()["state"] in ("CANCELLING", "CANCELLED")
    if cancel_queued.json()["state"] == "CANCELLING":
        assert await finalize_run(queued_id, now_ms()) is True
    queued_run = (await client.get(f"/api/v1/runs/{queued_id}")).json()
    assert queued_run["state"] == "CANCELLED"
    assert queued_run["ended_ms"] is not None
    queued_trials = (await client.get(f"/api/v1/runs/{queued_id}/trials")).json()["items"]
    assert [(t["state"], t["verdict"], t["reason"]) for t in queued_trials] == [
        ("CANCELLED", "UNKNOWN", "CANCELLED")
    ]
    assert len(site.stats()["requests"]) == requests_before_queue_cancel

    # Cancelling a running browser trial persists intent, stops the session and
    # keeps already observed facts while rejecting later results.
    running = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-cancel-running"},
    )
    assert running.status_code == 202, running.text
    running_id = running.json()["id"]
    lease = await claim_next("worker-cancel", now_ms())
    assert lease is not None and lease.run_id == running_id
    expanded_before = site.stats()["requests"].count("GET /expanded")
    task = asyncio.create_task(process_lease(lease))
    try:
        await _wait_for_site_request_count(site, "GET /expanded", expanded_before + 1)
        requests_at_cancel = len(site.stats()["requests"])
        cancelled = await client.post(f"/api/v1/runs/{running_id}/cancel")
        assert cancelled.status_code == 200
        assert cancelled.json()["state"] == "CANCELLING"
        await asyncio.wait_for(task, timeout=20)
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    run = (await client.get(f"/api/v1/runs/{running_id}")).json()
    assert run["state"] == "CANCELLED", run
    assert run["ended_ms"] is not None
    trials = (await client.get(f"/api/v1/runs/{running_id}/trials")).json()["items"]
    assert len(trials) == 1
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert detail["trial"]["state"] == "CANCELLED"
    assert detail["trial"]["verdict"] == "UNKNOWN"
    assert detail["trial"]["reason"] == "CANCELLED"
    assert detail["attempts"][0]["state"] == "CANCELLED"
    assert detail["attempts"][0]["error_code"] == "CANCELLED"
    assert detail["result"]["facts"].get("open", {}).get("url", "").endswith("/selftest")
    assert len(site.stats()["requests"]) == requests_at_cancel

    ready = await asyncio.to_thread(
        _fetch_json,
        f"{browser_runtime['url']}/internal/browser/v1/ready",
        token=browser_runtime["token"],
    )
    assert ready[0] == 200 and ready[1]["slot_available"] is True

    assert (
        await commit_trial(
            lease,
            TrialOutcome(state="DONE", verdict="PASS", reason=None, result=minimal_result()),
            now_ms(),
        )
        is False
    )
    unchanged = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert unchanged["trial"]["state"] == "CANCELLED"
    assert unchanged["trial"]["verdict"] == "UNKNOWN"
    report = await client.get(f"/api/v1/runs/{running_id}/reports/test")
    assert report.status_code == 200 and "运行状态：`CANCELLED`" in report.text


async def test_reset_before_target_and_cleanup_after_trial(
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
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-hooks-success"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    await drain_run(run_id)

    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "FINISHED", run
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert trials[0]["verdict"] == "PASS"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()

    stats = site.stats()
    assert stats["requests"] == ["POST /reset", "GET /selftest", "POST /cleanup"]
    assert len(stats["resets"]) == 1 and len(stats["cleanups"]) == 1
    dataset_id = stats["resets"][0]["dataset_id"]
    assert dataset_id
    assert stats["cleanups"][0]["dataset_id"] == dataset_id

    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    reset_op = next(item for item in trace["operations"] if item.get("kind") == "reset")
    cleanup_op = next(item for item in trace["operations"] if item.get("kind") == "cleanup")
    assert reset_op["ok"] is True
    assert reset_op["status"] == 200
    assert reset_op["dataset_id"] == dataset_id
    assert isinstance(reset_op["duration_ms"], int)
    assert cleanup_op["ok"] is True
    assert cleanup_op["status"] == 200
    assert cleanup_op["dataset_id"] == dataset_id
    assert trace["operations"][0]["kind"] == "reset"
    assert trace["operations"][-1]["kind"] == "cleanup"


async def test_reset_failure_skips_target_and_records_reason(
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
        reset_url=f"{site.origin}/reset?fail=500",
        cleanup_url=f"{site.origin}/cleanup",
    )
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-hooks-reset-fail"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    await drain_run(run_id)

    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "FINISHED", run
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert trials[0]["verdict"] == "UNKNOWN"
    assert trials[0]["reason"] == "ENVIRONMENT_PREPARE_FAILED"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    stats = site.stats()
    assert stats["requests"] == ["POST /reset?fail=500", "POST /cleanup"]
    assert "GET /selftest" not in stats["requests"]
    assert stats["resets"][0]["ok"] is False
    assert stats["cleanups"][0]["dataset_id"] == stats["resets"][0]["dataset_id"]

    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    reset_op = next(item for item in trace["operations"] if item.get("kind") == "reset")
    cleanup_op = next(item for item in trace["operations"] if item.get("kind") == "cleanup")
    assert reset_op["ok"] is False
    assert reset_op["code"] == "RESET_FAILED"
    assert reset_op["status"] == 500
    assert "HTTP 500" in reset_op["detail"]
    assert reset_op["dataset_id"] == cleanup_op["dataset_id"]
    assert cleanup_op["ok"] is True
    serialized = json.dumps(detail, ensure_ascii=False)
    assert "SECRET-FAILURE-BODY" not in serialized
    assert trace_res.content.decode("utf-8").find("SECRET-FAILURE-BODY") == -1


async def test_cleanup_failure_keeps_trial_conclusion(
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
        cleanup_url=f"{site.origin}/cleanup?fail=500",
    )
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-hooks-cleanup-fail"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    await drain_run(run_id)

    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "FINISHED", run
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert trials[0]["verdict"] == "PASS"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert detail["result"]["facts"]["status"] == {"text": "正常"}
    stats = site.stats()
    assert stats["requests"] == ["POST /reset", "GET /selftest", "POST /cleanup?fail=500"]
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    cleanup_op = next(item for item in trace["operations"] if item.get("kind") == "cleanup")
    assert cleanup_op["ok"] is False
    assert cleanup_op["code"] == "CLEANUP_FAILED"
    assert cleanup_op["status"] == 500
    assert "HTTP 500" in cleanup_op["detail"]
    assert "SECRET-FAILURE-BODY" not in trace_res.content.decode("utf-8")


async def test_cancel_calls_cleanup_hook(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("slow")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    _configure_target(
        monkeypatch,
        site_origin=site.origin,
        build_id=build["id"],
        reset_url=f"{site.origin}/reset",
        cleanup_url=f"{site.origin}/cleanup",
    )
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-hooks-cancel"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    lease = await claim_next("worker-hooks-cancel", now_ms())
    assert lease is not None and lease.run_id == run_id
    before = site.stats()["requests"].count("GET /expanded")
    task = asyncio.create_task(process_lease(lease))
    try:
        await _wait_for_site_request_count(site, "GET /expanded", before + 1)
        cancelled = await client.post(f"/api/v1/runs/{run_id}/cancel")
        assert cancelled.status_code == 200
        await asyncio.wait_for(task, timeout=25)
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "CANCELLED", run
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    stats = site.stats()
    assert stats["resets"] and stats["cleanups"]
    assert stats["resets"][0]["dataset_id"] == stats["cleanups"][0]["dataset_id"]
    requests = stats["requests"]
    assert requests.index("POST /reset") < requests.index("GET /selftest")
    assert requests[-1] == "POST /cleanup"
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    cleanup_op = next(item for item in trace["operations"] if item.get("kind") == "cleanup")
    assert cleanup_op["ok"] is True
    assert cleanup_op["dataset_id"] == stats["cleanups"][0]["dataset_id"]


async def test_timeout_calls_cleanup_hook(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("watch")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    _configure_target(
        monkeypatch,
        site_origin=site.origin,
        build_id=build["id"],
        reset_url=f"{site.origin}/reset",
        cleanup_url=f"{site.origin}/cleanup",
    )
    monkeypatch.setattr(settings, "trial_timeout_ms", 2000)
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-hooks-timeout"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    await drain_run(run_id)

    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "FINISHED", run
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert trials[0]["verdict"] == "UNKNOWN"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    stats = site.stats()
    assert stats["resets"] and stats["cleanups"]
    assert stats["resets"][0]["dataset_id"] == stats["cleanups"][0]["dataset_id"]
    assert stats["requests"][0] == "POST /reset"
    assert stats["requests"][-1] == "POST /cleanup"
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    cleanup_op = next(item for item in trace["operations"] if item.get("kind") == "cleanup")
    assert cleanup_op["ok"] is True
    assert cleanup_op["dataset_id"] == stats["cleanups"][0]["dataset_id"]


async def test_executor_lost_calls_cleanup_hook(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("slow")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    _configure_target(
        monkeypatch,
        site_origin=site.origin,
        build_id=build["id"],
        reset_url=f"{site.origin}/reset",
        cleanup_url=f"{site.origin}/cleanup",
    )
    monkeypatch.setattr(settings, "heartbeat_ms", 300)
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-hooks-executor-lost"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    lease = await claim_next("worker-hooks-lost", now_ms())
    assert lease is not None and lease.run_id == run_id
    before = site.stats()["requests"].count("POST /reset")
    task = asyncio.create_task(process_lease(lease))
    try:
        await _wait_for_site_request_count(site, "POST /reset", before + 1)
        await _wait_for_site_request_count(site, "GET /selftest", 1)
        await _wait_for_site_request_count(site, "GET /expanded", 1)
        # The executor becomes unreachable, so the next browser session renew fails and
        # the worker reports executor loss.
        monkeypatch.setattr(settings, "browser_executor_url", "http://127.0.0.1:1")
        await asyncio.wait_for(task, timeout=25)
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task

    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "FINISHED", run
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert trials[0]["verdict"] == "UNKNOWN"
    assert trials[0]["reason"] == "EFFECT_UNKNOWN"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert detail["attempts"][0]["state"] == "EXPIRED"
    assert detail["attempts"][0]["error_code"] == "EFFECT_UNKNOWN"

    stats = site.stats()
    assert len(stats["resets"]) == 1 and len(stats["cleanups"]) == 1
    dataset_id = stats["resets"][0]["dataset_id"]
    assert dataset_id
    assert stats["cleanups"][0]["dataset_id"] == dataset_id
    assert stats["requests"][-1] == "POST /cleanup"
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    reset_op = next(item for item in trace["operations"] if item.get("kind") == "reset")
    cleanup_op = next(item for item in trace["operations"] if item.get("kind") == "cleanup")
    assert reset_op["dataset_id"] == dataset_id
    assert reset_op["ok"] is True
    assert cleanup_op["ok"] is True
    assert cleanup_op["status"] == 200
    assert cleanup_op["dataset_id"] == dataset_id


async def test_hooks_are_frozen_in_run_snapshot(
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
        reset_url=f"{site.origin}/reset?tag=old",
        cleanup_url=f"{site.origin}/cleanup?tag=old",
    )
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-hooks-frozen"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    _configure_target(
        monkeypatch,
        site_origin=site.origin,
        build_id=build["id"],
        reset_url=f"{site.origin}/reset?tag=new",
        cleanup_url=f"{site.origin}/cleanup?tag=new",
    )
    await drain_run(run_id)

    stats = site.stats()
    assert stats["requests"] == [
        "POST /reset?tag=old",
        "GET /selftest",
        "POST /cleanup?tag=old",
    ]


async def test_browser_session_lookup(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from dataclasses import fields

    from test_lens.execution import service as execution_service
    from test_lens.identity.principal import Principal
    from test_lens.shared.errors import ApiError

    site = target_sites("slow")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"], selection=_single_row_selection()),
        headers={"Idempotency-Key": "lifecycle-session-lookup"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    lease = await claim_next("worker-view", now_ms())
    assert lease is not None and lease.run_id == run_id
    owner = Principal(user_id="usr_tester", username="tester", kind="web")
    other = Principal(user_id="usr_other", username="other", kind="web")
    task = asyncio.create_task(process_lease(lease))
    try:
        active = None
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline and active is None:
            try:
                active = await execution_service.get_active_browser_session_for_trial(
                    lease.trial_id, owner
                )
            except ApiError:
                await asyncio.sleep(0.05)
        assert active is not None, "活动会话未被登记"
        assert {f.name for f in fields(active)} == {
            "session_id",
            "task_id",
            "run_id",
            "trial_id",
            "epoch",
            "deadline_ms",
            "lease_until_ms",
            "created_ms",
        }
        assert active.task_id == f"{run_id}:{lease.trial_id}"
        assert active.epoch == 1
        assert "url" not in repr(active) and browser_runtime["token"] not in repr(active)
        same = await execution_service.get_active_browser_session(active.session_id, owner)
        assert same == active
        with pytest.raises(ApiError) as denied:
            await execution_service.get_active_browser_session(active.session_id, other)
        assert denied.value.status_code == 404
        with pytest.raises(ApiError):
            await execution_service.get_active_browser_session_for_trial(lease.trial_id, other)

        cancelled = await client.post(f"/api/v1/runs/{run_id}/cancel")
        assert cancelled.status_code == 200
        await asyncio.wait_for(task, timeout=20)
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task
    with pytest.raises(ApiError):
        await execution_service.get_active_browser_session(active.session_id, owner)
    with pytest.raises(ApiError):
        await execution_service.get_active_browser_session_for_trial(lease.trial_id, owner)
