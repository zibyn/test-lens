"""Online evidence: redacted screenshots, attachment ownership and failure states."""

from __future__ import annotations

import hashlib
import json
import os
import secrets
import socket
import struct
import subprocess
import time
import urllib.error
import urllib.request
from pathlib import Path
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
from sqlalchemy import select

from test_lens.config import settings
from test_lens.execution import service as execution_service
from test_lens.execution.models import ArtifactModel
from test_lens.execution.scheduler import claim_next
from test_lens.execution.worker import drain_run, process_lease
from test_lens.shared import storage
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory

ROOT = Path(__file__).resolve().parents[2]
RUNNER_DIR = ROOT / "runner"
EXECUTOR_IMAGE = "test-lens-browser-executor:verify-online-run"


def _evidence_suite(path: str, testid: str, expected: str) -> dict[str, Any]:
    return {
        "name": "步骤截图检查",
        "goal": "打开证据测试页并核对标记文字。",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "evidence",
                "name": "证据页",
                "rows": [{"id": "marker", "values": {"expected": expected}}],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": path},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "read",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": testid},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "marker_text",
                        "actual": "facts.read.text",
                        "op": "eq",
                        "expected": {"$": "row.expected"},
                        "block": True,
                    }
                ],
            }
        ],
    }


EVIDENCE_SUITE = _evidence_suite("/evidence", "evidence-marker", "证据页标记")
LOGIN_SUITE = _evidence_suite("/evidence-login", "login-marker", "请登录")
AUTO_LOGIN_SUITE = _evidence_suite("/login", "app-marker", "应用标记")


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
    name = f"tl-evidence-exec-{os.getpid()}-{secrets.token_hex(3)}"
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


async def _login(factory: Any, username: str, password: str) -> AsyncClient:
    http = factory()
    response = await http.post("/api/v1/session", json={"username": username, "password": password})
    assert response.status_code == 200, response.text
    http.headers["X-CSRF-Token"] = response.json()["csrf_token"]
    return http


async def _configure_targets(
    monkeypatch: pytest.MonkeyPatch,
    targets: list[dict[str, Any]],
) -> None:
    await seed_browser_targets(targets)


async def _seed(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    *,
    site_origin: str,
    target_id: str = "evidence",
    suite: dict[str, Any] | None = None,
    capture: dict[str, Any] | None = None,
) -> dict[str, Any]:
    await create_system(client, "test-lens", "见微测试部署")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(client, "browser", "服务器浏览器", "browser", {"target_id": target_id})
    await save_suite(client, "evidence-check", suite or EVIDENCE_SUITE)
    target: dict[str, Any] = {
        "id": target_id,
        "name": "脱敏证据站点",
        "entry_url": f"{site_origin}/evidence",
        "allowed_origins": [site_origin],
        "dependency_origins": [],
        "login_mode": "none",
        "system_id": "test-lens",
        "build_id": build["id"],
    }
    if capture is not None:
        target["capture"] = capture
        if suite == LOGIN_SUITE:
            target["entry_url"] = f"{site_origin}/evidence-login"
    await _configure_targets(monkeypatch, [target])
    return build


def _run_payload(build_id: str) -> dict[str, Any]:
    return {
        "system_id": "test-lens",
        "build_id": build_id,
        "environment_id": "browser",
        "suite": {"id": "evidence-check", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
    }


async def _run_browser(client: AsyncClient, build_id: str, key: str) -> str:
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build_id),
        headers={"Idempotency-Key": key},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    await drain_run(run_id)
    return run_id


async def test_browser_artifact_owner(
    client: AsyncClient,
    client_factory: Any,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed(
        client,
        monkeypatch,
        site_origin=site.origin,
        capture={
            "region": "#allowed",
            "mask_selectors": ["#secret"],
            "sensitive_page_selectors": [],
        },
    )
    run_id = await _run_browser(client, build["id"], "evidence-owner-01")
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert trials[0]["verdict"] == "PASS"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()

    screenshots = [
        artifact
        for artifact in detail["artifacts"]
        if artifact["media_type"] == "image/png" and artifact["step_id"] != "trace"
    ]
    assert {artifact["step_id"] for artifact in screenshots} == {"open", "read"}
    screenshot_by_step = {artifact["step_id"]: artifact for artifact in screenshots}
    evidence_by_step = {entry["object"]: entry for entry in detail["evidence"]}
    assert evidence_by_step["open"]["attachment_ref"] == screenshot_by_step["open"]["id"]
    assert evidence_by_step["read"]["attachment_ref"] == screenshot_by_step["read"]["id"]
    assert evidence_by_step["open"]["missing_reason"] is None
    assert "missing_target" not in evidence_by_step["open"]

    shot = screenshot_by_step["read"]
    response = await client.get(f"/api/v1/artifacts/{shot['id']}")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("image/png")
    cache_control = response.headers["cache-control"]
    assert "private" in cache_control and "no-store" in cache_control
    assert "location" not in response.headers
    assert len(response.content) == shot["bytes"]
    assert hashlib.sha256(response.content).hexdigest() == shot["sha256"]
    assert response.content.startswith(b"\x89PNG\r\n\x1a\n")
    width, height = struct.unpack(">II", response.content[16:24])
    assert (width, height) == (320, 180)
    assert b"TOP-SECRET-EVIDENCE" not in response.content
    assert b"INPUT-SECRET-EVIDENCE" not in response.content
    assert str(RUNNER_DIR).encode() not in response.content

    from test_lens.identity import service as identity_service

    await identity_service.create_user("other", "other-password-1", "usr_other")
    other = await _login(client_factory, "other", "other-password-1")
    shared = await other.get(f"/api/v1/artifacts/{shot['id']}")
    assert shared.status_code == 200, shared.text
    assert shared.content == response.content
    assert (await other.get(f"/api/v1/trials/{trials[0]['id']}")).status_code == 200
    assert (await other.get(f"/api/v1/runs/{run_id}")).status_code == 200
    assert (await other.get(f"/api/v1/runs/{run_id}/reports/test")).status_code == 200
    assert (await other.get(f"/api/v1/runs/{run_id}/trials")).status_code == 200


async def test_committed_artifact_survives_finalize_error(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed(
        client,
        monkeypatch,
        site_origin=site.origin,
        capture={"region": "#allowed"},
    )
    created = await client.post(
        "/api/v1/runs",
        json=_run_payload(build["id"]),
        headers={"Idempotency-Key": "evidence-finalize-error"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    lease = await claim_next("evidence-worker", now_ms())
    assert lease is not None and lease.run_id == run_id

    original_finalize = execution_service.seal_run

    async def broken_finalize(_run_id: str, _now: int) -> bool:
        raise RuntimeError("模拟封存失败")

    monkeypatch.setattr(execution_service, "seal_run", broken_finalize)
    await process_lease(lease)
    monkeypatch.setattr(execution_service, "seal_run", original_finalize)

    trial = next(
        item for item in (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    )
    detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
    assert detail["trial"]["state"] == "DONE"
    assert detail["trial"]["verdict"] == "PASS"
    shot = next(
        artifact
        for artifact in detail["artifacts"]
        if artifact["media_type"] == "image/png" and artifact["step_id"] != "trace"
    )
    before = await client.get(f"/api/v1/artifacts/{shot['id']}")
    assert before.status_code == 200 and before.content.startswith(b"\x89PNG")

    assert await original_finalize(run_id, now_ms()) is True
    after = await client.get(f"/api/v1/artifacts/{shot['id']}")
    assert after.status_code == 200
    assert after.content == before.content
    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "FINISHED"


async def test_missing_or_corrupt_screenshot(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")

    # Unconfigured capture region: no screenshot, but independent facts remain and pass.
    build = await _seed(client, monkeypatch, site_origin=site.origin)
    no_capture_run = await _run_browser(client, build["id"], "evidence-missing-config")
    trial = (await client.get(f"/api/v1/runs/{no_capture_run}/trials")).json()["items"][0]
    assert trial["verdict"] == "PASS"
    detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
    assert detail["result"]["facts"]["read"]["text"] == "证据页标记"
    assert not [
        artifact for artifact in detail["artifacts"] if artifact["media_type"] == "image/png"
    ]
    missing = [entry for entry in detail["evidence"] if entry["object"] in ("open", "read")]
    assert len(missing) == 2
    for entry in missing:
        assert entry["attachment_ref"] is None
        assert entry["missing_reason"]
        assert "未配置" in entry["missing_reason"]
        assert entry["missing_target"] == "attachment"
        assert entry["facts"]["uses"]
        assert entry["facts"]["status"] == "MISSING"

    # Sensitive/login page: never store the frame even when a capture region exists.
    await _configure_targets(
        monkeypatch,
        [
            {
                "id": "evidence-login",
                "name": "登录页站点",
                "entry_url": f"{site.origin}/evidence-login",
                "allowed_origins": [site.origin],
                "dependency_origins": [],
                "login_mode": "manual",
                "system_id": "test-lens",
                "build_id": build["id"],
                "capture": {"region": "#allowed"},
            }
        ],
    )
    await create_environment(
        client, "browser-login", "登录浏览器", "browser", {"target_id": "evidence-login"}
    )
    await save_suite(client, "login-check", LOGIN_SUITE)
    login_payload = {
        **_run_payload(build["id"]),
        "environment_id": "browser-login",
        "suite": {"id": "login-check", "version": 1},
    }
    created = await client.post(
        "/api/v1/runs",
        json=login_payload,
        headers={"Idempotency-Key": "evidence-sensitive-page"},
    )
    assert created.status_code == 202, created.text
    login_run = created.json()["id"]
    await drain_run(login_run)
    login_trial = (await client.get(f"/api/v1/runs/{login_run}/trials")).json()["items"][0]
    assert login_trial["verdict"] == "UNKNOWN"
    assert login_trial["reason"] == "SENSITIVE_PAGE"
    login_detail = (await client.get(f"/api/v1/trials/{login_trial['id']}")).json()
    assert not [
        artifact for artifact in login_detail["artifacts"] if artifact["media_type"] == "image/png"
    ]
    login_open = next(entry for entry in login_detail["evidence"] if entry["object"] == "open")
    assert login_open["attachment_ref"] is None
    assert "疑似登录" in login_open["missing_reason"]
    assert login_open["missing_target"] == "attachment"
    assert not login_detail["result"]["facts"].get("read")
    login_check = next(
        item for item in login_detail["result"]["checks"] if item["id"] == "marker_text"
    )
    assert (login_check["status"], login_check["actual"]) == ("UNKNOWN", None)

    # Corrupt and expired objects return distinct Chinese errors.
    await create_environment(
        client, "browser-capture", "截图浏览器", "browser", {"target_id": "evidence-capture"}
    )
    await _configure_targets(
        monkeypatch,
        [
            {
                "id": "evidence-capture",
                "name": "截图站点",
                "entry_url": f"{site.origin}/evidence",
                "allowed_origins": [site.origin],
                "dependency_origins": [],
                "login_mode": "none",
                "system_id": "test-lens",
                "build_id": build["id"],
                "capture": {"region": "#allowed"},
            }
        ],
    )
    capture_payload = {
        **_run_payload(build["id"]),
        "environment_id": "browser-capture",
    }
    created = await client.post(
        "/api/v1/runs",
        json=capture_payload,
        headers={"Idempotency-Key": "evidence-corrupt-source"},
    )
    assert created.status_code == 202, created.text
    capture_run = created.json()["id"]
    await drain_run(capture_run)
    capture_trial = (await client.get(f"/api/v1/runs/{capture_run}/trials")).json()["items"][0]
    capture_detail = (await client.get(f"/api/v1/trials/{capture_trial['id']}")).json()
    shot = next(
        artifact
        for artifact in capture_detail["artifacts"]
        if artifact["media_type"] == "image/png" and artifact["step_id"] != "trace"
    )
    async with async_session_factory() as session:
        record = await session.scalar(select(ArtifactModel).where(ArtifactModel.id == shot["id"]))
    assert record is not None
    original = await storage.get_bytes(record.object_key)

    await storage.put_bytes(record.object_key, original + b"corrupted", "image/png")
    corrupt = await client.get(f"/api/v1/artifacts/{shot['id']}")
    assert corrupt.status_code == 409, corrupt.text
    assert corrupt.json()["code"] == "EVIDENCE_CORRUPT"
    assert "摘要" in corrupt.json()["message"]

    await storage.delete_object(record.object_key)
    expired = await client.get(f"/api/v1/artifacts/{shot['id']}")
    assert expired.status_code == 410, expired.text
    assert expired.json()["code"] == "EVIDENCE_EXPIRED"
    assert "过期" in expired.json()["message"] or "清理" in expired.json()["message"]
    assert corrupt.json()["message"] != expired.json()["message"]


async def test_browser_auto_login_runs_regression_steps(
    client: AsyncClient,
    browser_runtime: dict[str, Any],
    target_sites: Any,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    site = target_sites("normal")
    build = await _seed(client, monkeypatch, site_origin=site.origin)
    await _configure_targets(
        monkeypatch,
        [
            {
                "id": "auto-login",
                "name": "自动登录站点",
                "entry_url": f"{site.origin}/",
                "allowed_origins": [site.origin],
                "dependency_origins": [],
                "login_mode": "auto",
                "system_id": "test-lens",
                "build_id": build["id"],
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
        ],
    )
    await seed_login_credentials({"alice": {"username": "alice", "password": "alice-password-1"}})
    await create_environment(
        client, "browser-auto", "自动登录浏览器", "browser", {"target_id": "auto-login"}
    )
    await save_suite(client, "auto-login-check", AUTO_LOGIN_SUITE)
    created = await client.post(
        "/api/v1/runs",
        json={
            **_run_payload(build["id"]),
            "environment_id": "browser-auto",
            "suite": {"id": "auto-login-check", "version": 1},
        },
        headers={"Idempotency-Key": "evidence-auto-login"},
    )
    assert created.status_code == 202, created.text
    run_id = created.json()["id"]
    await drain_run(run_id)
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert trials[0]["verdict"] == "PASS", trials[0]
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    assert detail["result"]["facts"]["read"]["text"] == "应用标记"
    serialized = json.dumps(detail, ensure_ascii=False)
    assert "alice-password-1" not in serialized
