"""Real executor + Worker multi-session hosted browser end-to-end verification."""

from __future__ import annotations

import asyncio
import json
import os
import secrets
import subprocess
import time
import urllib.error
from pathlib import Path
from typing import Any

import pytest
from httpx import AsyncClient
from test_browser_lifecycle import (
    _fetch_json,
    _free_port,
    _run_payload,
    _seed_browser,
    _TargetSite,
)

from test_lens.config import settings
from test_lens.execution import service as execution_service
from test_lens.execution.worker import Supervisor
from test_lens.identity.principal import Principal
from test_lens.shared.errors import ApiError

RUNNER_DIR = Path(__file__).resolve().parents[2] / "runner"
EXECUTOR_IMAGE = "test-lens-browser-executor:concurrency-e2e"
CAPACITY = 2


@pytest.fixture(scope="module")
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
    name = f"tl-concurrency-exec-{os.getpid()}-{secrets.token_hex(3)}"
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
            "/tmp:size=512m,mode=1777,nosuid,nodev",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges:true",
            "--security-opt",
            "seccomp=unconfined",
            "--pids-limit",
            "512",
            "--memory",
            "2g",
            "--cpus",
            "2",
            "--init",
            "-e",
            f"BROWSER_EXECUTOR_TOKEN={token}",
            "-e",
            "BROWSER_EXECUTOR_BIND=127.0.0.1",
            "-e",
            f"BROWSER_EXECUTOR_PORT={port}",
            "-e",
            f"BROWSER_MAX_SESSIONS={CAPACITY}",
            EXECUTOR_IMAGE,
        ],
        capture_output=True,
        text=True,
        timeout=120,
    )
    if created.returncode != 0:
        raise RuntimeError(f"隔离浏览器执行器启动失败: {created.stderr[-1000:]}")
    url = f"http://127.0.0.1:{port}"
    deadline = time.monotonic() + 60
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
            except (urllib.error.URLError, OSError) as exc:
                last = str(exc)
            time.sleep(0.2)
        if ready is None:
            logs = subprocess.run(
                ["docker", "logs", name], capture_output=True, text=True, timeout=10
            )
            raise RuntimeError(f"隔离浏览器执行器未就绪: {last}\n{logs.stdout}{logs.stderr}")
        yield {"url": url, "token": token, "name": name}
    finally:
        subprocess.run(["docker", "rm", "-f", name], capture_output=True, text=True, timeout=30)


@pytest.fixture
def browser_runtime(
    browser_executor: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> dict[str, Any]:
    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    return browser_executor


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


async def _create_run(
    client: AsyncClient,
    build_id: str,
    key: str,
    *,
    rows: list[str],
) -> str:
    selection = {
        "kind": "selected",
        "pairs": [{"case_id": "health", "row_id": row_id} for row_id in rows],
    }
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build_id, selection=selection),
        headers={"Idempotency-Key": key},
    )
    assert created.status_code == 202, created.text
    return created.json()["id"]


async def _trials(client: AsyncClient, run_id: str) -> list[dict[str, Any]]:
    response = await client.get(f"/api/v1/runs/{run_id}/trials", params={"limit": 100})
    assert response.status_code == 200, response.text
    return response.json()["items"]


async def _wait_until(
    predicate: Any, *, timeout: float, message: str, interval: float = 0.03
) -> Any:
    deadline = time.monotonic() + timeout
    last: Any = None
    while time.monotonic() < deadline:
        last = await predicate()
        if last:
            return last
        await asyncio.sleep(interval)
    raise AssertionError(f"{message}（最后状态: {last}）")


async def _active_session(trial_id: str, principal: Principal) -> Any:
    try:
        return await execution_service.get_active_browser_session_for_trial(trial_id, principal)
    except ApiError:
        return None


async def _wait_active_session(trial_id: str, principal: Principal) -> Any:
    async def check() -> Any:
        return await _active_session(trial_id, principal)

    return await _wait_until(check, timeout=90, message=f"试验 {trial_id} 的活动会话未登记")


def _executor_temp_entries(name: str) -> list[str]:
    result = subprocess.run(
        ["docker", "exec", name, "sh", "-c", "ls -A /tmp/test-lens-browser-executor"],
        capture_output=True,
        text=True,
        timeout=10,
    )
    if result.returncode != 0:
        raise AssertionError(f"读取执行器临时目录失败: {result.stderr}")
    return [line for line in result.stdout.splitlines() if line.strip()]


async def _wait_temp_empty(name: str) -> None:
    async def check() -> bool:
        return await asyncio.to_thread(_executor_temp_entries, name) == []

    await _wait_until(check, timeout=90, message="执行器临时目录未清理", interval=0.1)


async def _assert_executor_idle(browser_runtime: dict[str, Any]) -> None:
    status, payload = await asyncio.to_thread(
        _fetch_json,
        f"{browser_runtime['url']}/internal/browser/v1/ready",
        token=browser_runtime["token"],
    )
    assert status == 200, f"执行器未就绪: HTTP {status}: {payload}"
    assert payload["slot_available"] is True, f"执行器名额未释放: {payload}"
    await _wait_temp_empty(browser_runtime["name"])


async def test_three_browser_tasks_parallel_per_run_limit_and_queued_completion(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", CAPACITY)
    monkeypatch.setattr(settings, "worker_slots", 4)
    monkeypatch.setattr(settings, "poll_ms", 50)
    site = target_sites("watch")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)

    run_a = await _create_run(client, build["id"], "e2e-conc-a", rows=["database", "redis"])
    await asyncio.sleep(0.01)
    run_b = await _create_run(client, build["id"], "e2e-conc-b", rows=["database"])
    trials_a = await _trials(client, run_a)
    trials_b = await _trials(client, run_b)
    assert {trial["row_id"] for trial in trials_a} == {"database", "redis"}
    assert len(trials_b) == 1

    supervisor = Supervisor("e2e-concurrency-worker")
    supervisor.start()
    stopped = False
    try:

        async def first_wave() -> Any:
            a = await _trials(client, run_a)
            b = await _trials(client, run_b)
            a_running = [t for t in a if t["state"] == "RUNNING"]
            a_ready = [t for t in a if t["state"] == "READY"]
            b_running = [t for t in b if t["state"] == "RUNNING"]
            if len(a_running) == 1 and len(a_ready) == 1 and len(b_running) == 1:
                return a, b, a_running[0], a_ready[0], b_running[0]
            return None

        a, b, running_a, queued_a, running_b = await _wait_until(
            first_wave,
            timeout=120,
            message="容量 2 未让前两个浏览器任务并行且第三个保持排队",
        )
        assert running_a["epoch"] == 1 and running_b["epoch"] == 1
        assert queued_a["epoch"] == 0
        assert (await client.get(f"/api/v1/trials/{queued_a['id']}")).json()["attempts"] == []
        assert (await client.get(f"/api/v1/runs/{run_a}")).json()["state"] == "RUNNING"
        assert (await client.get(f"/api/v1/runs/{run_b}")).json()["state"] == "RUNNING"
        assert (await client.get(f"/api/v1/runs/{run_a}")).json()["state"] != "FINISHED"

        owner = Principal(user_id="usr_tester", username="tester", kind="web")
        active_a = await _wait_active_session(running_a["id"], owner)
        active_b = await _wait_active_session(running_b["id"], owner)
        assert active_a.session_id != active_b.session_id
        assert active_a.trial_id == running_a["id"]
        assert active_b.trial_id == running_b["id"]
        assert active_a.run_id == run_a and active_b.run_id == run_b
        assert active_a.task_id == f"{run_a}:{running_a['id']}"
        assert active_b.task_id == f"{run_b}:{running_b['id']}"
        assert browser_runtime["token"] not in repr(active_a)
        assert browser_runtime["token"] not in repr(active_b)

        lookup_a = await execution_service.get_active_browser_session(active_a.session_id, owner)
        lookup_b = await execution_service.get_active_browser_session(active_b.session_id, owner)
        assert (
            lookup_a.session_id,
            lookup_a.trial_id,
            lookup_a.run_id,
            lookup_a.task_id,
        ) == (active_a.session_id, running_a["id"], run_a, active_a.task_id)
        assert (
            lookup_b.session_id,
            lookup_b.trial_id,
            lookup_b.run_id,
            lookup_b.task_id,
        ) == (active_b.session_id, running_b["id"], run_b, active_b.task_id)
        run_lookup_a = await execution_service.get_active_browser_session_for_run(run_a, owner)
        run_lookup_b = await execution_service.get_active_browser_session_for_run(run_b, owner)
        assert run_lookup_a.session_id == active_a.session_id
        assert run_lookup_b.session_id == active_b.session_id

        async def third_started() -> Any:
            current_a = await _trials(client, run_a)
            current_b = await _trials(client, run_b)
            running = [t for t in current_a + current_b if t["state"] == "RUNNING"]
            running_a_count = sum(t["state"] == "RUNNING" for t in current_a)
            running_b_count = sum(t["state"] == "RUNNING" for t in current_b)
            assert len(running) <= CAPACITY, f"并行浏览器任务超过容量: {running}"
            assert running_a_count <= 1, f"同一运行出现并行浏览器试验: {current_a}"
            assert running_b_count <= 1, f"同一运行出现并行浏览器试验: {current_b}"
            second = next(t for t in current_a if t["id"] == queued_a["id"])
            if second["state"] == "RUNNING":
                first = next(t for t in current_a if t["id"] == running_a["id"])
                assert first["state"] == "DONE", f"同一运行未等待前一个试验结束: {current_a}"
                return second
            return None

        await _wait_until(
            third_started,
            timeout=90,
            message="名额释放后排队试验未自动开始",
        )

        async def all_finished() -> bool:
            if (await client.get(f"/api/v1/runs/{run_a}")).json()["state"] != "FINISHED":
                return False
            if (await client.get(f"/api/v1/runs/{run_b}")).json()["state"] != "FINISHED":
                return False
            states = [t["state"] for t in await _trials(client, run_a)]
            states += [t["state"] for t in await _trials(client, run_b)]
            return all(state == "DONE" for state in states)

        await _wait_until(
            all_finished, timeout=120, message="浏览器任务未在容量 2 下全部完成", interval=0.1
        )
        await supervisor.stop()
        stopped = True

        observed: list[dict[str, Any]] = []
        for run_id, expected_rows in ((run_a, {"database", "redis"}), (run_b, {"database"})):
            run = (await client.get(f"/api/v1/runs/{run_id}")).json()
            assert run["state"] == "FINISHED", run
            run_trials = await _trials(client, run_id)
            assert {trial["row_id"] for trial in run_trials} == expected_rows
            observed.extend(run_trials)

        assert len(observed) == 3
        for trial in observed:
            assert (trial["state"], trial["verdict"], trial["reason"]) == (
                "DONE",
                "PASS",
                None,
            ), trial
            detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
            assert detail["result"]["facts"]["status"] == {"text": "正常"}
            assert [(a["epoch"], a["state"]) for a in detail["attempts"]] == [(1, "COMPLETED")]
            assert detail["attempts"][0]["error_code"] is None
            serialized = json.dumps(detail, ensure_ascii=False)
            assert "SLOT_BUSY" not in serialized
            trace_artifact = next(
                item for item in detail["artifacts"] if item["step_id"] == "trace"
            )
            trace_response = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
            assert trace_response.status_code == 200
            trace = json.loads(trace_response.content.decode("utf-8"))
            assert trace["trial_id"] == trial["id"]
            assert all(step["status"] == "OK" for step in trace["steps"])
            assert any(op.get("kind") == "action" for op in trace["operations"])

        for session_id in (active_a.session_id, active_b.session_id):
            with pytest.raises(ApiError):
                await execution_service.get_active_browser_session(session_id, owner)
        await _assert_executor_idle(browser_runtime)
    finally:
        if not stopped:
            await supervisor.stop()


async def test_stopping_active_session_releases_slot_for_queued_run_and_cleans_temp(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "browser_max_sessions", CAPACITY)
    monkeypatch.setattr(settings, "worker_slots", 4)
    monkeypatch.setattr(settings, "poll_ms", 50)
    site = target_sites("watch")
    build = await _seed_browser(client, monkeypatch, site_origin=site.origin)

    runs: list[str] = []
    for index in range(3):
        runs.append(await _create_run(client, build["id"], f"e2e-stop-{index}", rows=["database"]))
        await asyncio.sleep(0.01)
    first, second, third = runs

    supervisor = Supervisor("e2e-stop-worker")
    supervisor.start()
    stopped = False
    try:

        async def first_wave() -> Any:
            first_trials = await _trials(client, first)
            second_trials = await _trials(client, second)
            third_trials = await _trials(client, third)
            if (
                first_trials[0]["state"] == "RUNNING"
                and second_trials[0]["state"] == "RUNNING"
                and third_trials[0]["state"] == "READY"
            ):
                return first_trials[0], second_trials[0], third_trials[0]
            return None

        first_run_trial, second_run_trial, queued_trial = await _wait_until(
            first_wave,
            timeout=120,
            message="容量 2 下第三个运行应先保持排队",
        )
        assert queued_trial["epoch"] == 0
        assert (await client.get(f"/api/v1/trials/{queued_trial['id']}")).json()["attempts"] == []

        owner = Principal(user_id="usr_tester", username="tester", kind="web")
        active_first = await _wait_active_session(first_run_trial["id"], owner)
        active_second = await _wait_active_session(second_run_trial["id"], owner)
        assert active_first.session_id != active_second.session_id

        cancelled = await client.post(f"/api/v1/runs/{first}/cancel")
        assert cancelled.status_code == 200, cancelled.text

        async def first_cancelled() -> bool:
            run = (await client.get(f"/api/v1/runs/{first}")).json()
            trials = await _trials(client, first)
            return run["state"] == "CANCELLED" and trials[0]["state"] == "CANCELLED"

        await _wait_until(
            first_cancelled, timeout=120, message="取消运行未停止并结束活动浏览器会话"
        )
        with pytest.raises(ApiError):
            await execution_service.get_active_browser_session(active_first.session_id, owner)

        async def queued_started() -> bool:
            trials = await _trials(client, third)
            return trials[0]["state"] in ("RUNNING", "DONE")

        await _wait_until(
            queued_started,
            timeout=120,
            message="停止活动会话释放名额后排队任务未启动",
        )

        async def all_terminal() -> bool:
            if (await client.get(f"/api/v1/runs/{first}")).json()["state"] != "CANCELLED":
                return False
            for run_id in (second, third):
                if (await client.get(f"/api/v1/runs/{run_id}")).json()["state"] != "FINISHED":
                    return False
            states = [t["state"] for t in await _trials(client, second)]
            states += [t["state"] for t in await _trials(client, third)]
            return all(state == "DONE" for state in states)

        await _wait_until(
            all_terminal,
            timeout=240,
            message="排队任务与并行任务未全部完成",
            interval=0.1,
        )
        await supervisor.stop()
        stopped = True

        for run_id in (second, third):
            trials = await _trials(client, run_id)
            assert [(t["state"], t["verdict"]) for t in trials] == [("DONE", "PASS")]
            detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
            assert detail["result"]["facts"]["status"] == {"text": "正常"}
            assert "SLOT_BUSY" not in json.dumps(detail, ensure_ascii=False)
        first_trial = (await _trials(client, first))[0]
        assert (first_trial["state"], first_trial["verdict"], first_trial["reason"]) == (
            "CANCELLED",
            "UNKNOWN",
            "CANCELLED",
        )
        await _assert_executor_idle(browser_runtime)
    finally:
        if not stopped:
            await supervisor.stop()
