import json
import re
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, cast
from urllib.parse import parse_qs, urlsplit

import httpx
from conftest import (
    create_build,
    create_environment,
    create_system,
    fixture,
    save_suite,
    seed_catalog_targets,
)
from httpx import AsyncClient
from sqlalchemy import text

from test_lens.catalog import target_service as catalog_target_service
from test_lens.catalog.targets import CatalogTargetConfig
from test_lens.config import settings
from test_lens.execution.worker import drain_run
from test_lens.shared.db import engine

SYSTEM_PATH = re.compile(r"^/api/v1/systems/([A-Za-z][A-Za-z0-9_-]{0,63})/builds$")
DEPLOY_SYSTEM = "deploy-system"
SAMPLE_SYSTEM = "sample-system"


class CatalogState:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.systems: dict[str, dict[str, Any]] = {}
        self.builds: list[dict[str, Any]] = []
        self.requests: list[dict[str, Any]] = []
        self.mode = "normal"
        self.delay_s = 0.0
        self.redirect_followed = 0
        self._next_build = 1
        self._clock = 1_760_000_000_000

    def response_builds(self, system_id: str, offset: int, limit: int) -> tuple[list[dict], int]:
        ordered = sorted(
            (item for item in self.builds if item["system_id"] == system_id),
            key=lambda item: (-item["created_ms"], item["id"]),
        )
        total = len(ordered)
        page = [dict(item) for item in ordered[offset : offset + limit]]
        if self.mode == "drift" and offset > 0:
            total += 1
        if self.mode == "duplicate" and offset > 0 and ordered:
            if page:
                page[0] = dict(ordered[0])
        return page, total


class _CatalogHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False
    state: CatalogState

    def __init__(self, address: tuple[str, int], state: CatalogState) -> None:
        super().__init__(address, CatalogHandler)
        self.state = state


class CatalogHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.0"

    @property
    def catalog_server(self) -> _CatalogHTTPServer:
        return cast(_CatalogHTTPServer, self.server)

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        return

    def _send_json(self, status: int, payload: Any) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _read_json(self) -> dict[str, Any]:
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def _record(self, method: str, parsed: Any) -> None:
        self.catalog_server.state.requests.append(
            {
                "method": method,
                "path": parsed.path,
                "query": parsed.query,
                "headers": {key.lower(): value for key, value in self.headers.items()},
            }
        )

    def do_POST(self) -> None:  # noqa: N802
        parsed = urlsplit(self.path)
        state = self.catalog_server.state
        with state.lock:
            self._record("POST", parsed)
        body = self._read_json()
        if parsed.path == "/api/v1/systems":
            system_id = body.get("id")
            if not isinstance(system_id, str) or not re.fullmatch(
                r"[A-Za-z][A-Za-z0-9_-]{0,63}", system_id
            ):
                self._send_json(422, {"code": "VALIDATION_ERROR", "message": "invalid id"})
                return
            with state.lock:
                if system_id in state.systems:
                    self._send_json(409, {"code": "SYSTEM_EXISTS", "message": "exists"})
                    return
                state.systems[system_id] = {
                    "id": system_id,
                    "name": body.get("name") or system_id,
                    "description": body.get("description") or "",
                    "created_ms": state._clock,
                }
                state._clock += 1
                created = dict(state.systems[system_id])
            self._send_json(201, created)
            return
        match = SYSTEM_PATH.fullmatch(parsed.path)
        if match is None:
            self._send_json(404, {"code": "NOT_FOUND", "message": "not found"})
            return
        system_id = match.group(1)
        with state.lock:
            if system_id not in state.systems:
                self._send_json(404, {"code": "NOT_FOUND", "message": "system not found"})
                return
            build = body.get("build")
            if not isinstance(build, str) or not build:
                self._send_json(422, {"code": "VALIDATION_ERROR", "message": "invalid build"})
                return
            if any(
                item["system_id"] == system_id and item["build"] == build for item in state.builds
            ):
                self._send_json(409, {"code": "BUILD_EXISTS", "message": "build exists"})
                return
            item = {
                "id": f"bld_{state._next_build:06d}",
                "system_id": system_id,
                "build": build,
                "commit": body.get("commit"),
                "created_ms": state._clock,
            }
            state._next_build += 1
            state._clock += 1
            state.builds.append(item)
        self._send_json(201, item)

    def do_GET(self) -> None:  # noqa: N802
        parsed = urlsplit(self.path)
        state = self.catalog_server.state
        with state.lock:
            self._record("GET", parsed)
        if parsed.path == "/redirected":
            state.redirect_followed += 1
            self._send_json(200, {"items": [], "total": 0})
            return
        match = SYSTEM_PATH.fullmatch(parsed.path)
        if match is None:
            self._send_json(404, {"code": "NOT_FOUND", "message": "not found"})
            return
        system_id = match.group(1)
        query = parse_qs(parsed.query)
        try:
            offset = int(query.get("offset", ["0"])[0])
            limit = int(query.get("limit", ["50"])[0])
        except ValueError:
            self._send_json(422, {"code": "VALIDATION_ERROR", "message": "bad paging"})
            return
        if offset < 0 or limit < 1 or limit > 100:
            self._send_json(422, {"code": "VALIDATION_ERROR", "message": "bad paging"})
            return
        if state.mode == "forbidden":
            self._send_json(403, {"code": "FORBIDDEN", "message": "forbidden"})
            return
        if state.mode == "redirect":
            self.send_response(302)
            self.send_header("Location", "/redirected")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        if state.mode == "malformed":
            body = b"{not-json"
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        if state.delay_s > 0:
            time.sleep(state.delay_s)
        with state.lock:
            if system_id not in state.systems:
                self._send_json(404, {"code": "NOT_FOUND", "message": "system not found"})
                return
            page, total = state.response_builds(system_id, offset, limit)
        self._send_json(200, {"items": page, "total": total})


class CatalogServer:
    def __init__(self) -> None:
        self.state = CatalogState()
        self.server = _CatalogHTTPServer(("127.0.0.1", 0), self.state)
        address = self.server.server_address
        host = str(address[0])
        port = int(address[1])
        self.url = f"http://{host}:{port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def __enter__(self) -> CatalogServer:
        self.thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)

    def register_system(self, system_id: str) -> dict[str, Any]:
        response = httpx.post(
            f"{self.url}/api/v1/systems",
            json={"id": system_id, "name": system_id, "description": ""},
        )
        assert response.status_code == 201, response.text
        return response.json()

    def register_build(
        self, system_id: str, build: str, commit: str | None = None
    ) -> dict[str, Any]:
        payload: dict[str, Any] = {"build": build}
        if commit is not None:
            payload["commit"] = commit
        response = httpx.post(
            f"{self.url}/api/v1/systems/{system_id}/builds",
            json=payload,
        )
        assert response.status_code == 201, response.text
        return response.json()

    def get_builds(self, system_id: str, offset: int = 0, limit: int = 100) -> dict[str, Any]:
        response = httpx.get(
            f"{self.url}/api/v1/systems/{system_id}/builds",
            params={"offset": offset, "limit": limit},
        )
        assert response.status_code == 200, response.text
        return response.json()

    def get_requests(self) -> list[dict[str, Any]]:
        with self.state.lock:
            return list(self.state.requests)


async def _set_catalog_target(
    build_id: str, base_url: str, systems: list[str]
) -> None:
    if await catalog_target_service.get_catalog_target_config(build_id) is None:
        await seed_catalog_targets({build_id: {"base_url": base_url, "systems": systems}})
    else:
        config = CatalogTargetConfig.model_validate(
            {"base_url": base_url, "systems": systems}
        )
        await catalog_target_service.update_catalog_target(build_id, config)


async def _configure_target(
    monkeypatch: Any,
    deployment_build_id: str,
    server: CatalogServer,
    systems: list[str],
    **limits: Any,
) -> None:
    await _set_catalog_target(deployment_build_id, server.url, systems)
    for key, value in limits.items():
        monkeypatch.setattr(settings, key, value)


async def _setup_catalog_environment(client: AsyncClient) -> dict[str, Any]:
    await create_system(client, DEPLOY_SYSTEM, "被测部署")
    deployment_build = await create_build(client, DEPLOY_SYSTEM, "deploy-v1")
    await create_environment(client, "catalog", "Catalog", "catalog", {})
    return deployment_build


async def _start_lookup_run(
    client: AsyncClient,
    deployment_build_id: str,
    rows: list[dict[str, Any]],
    *,
    key: str,
    suite_id: str = "catalog-lookup",
) -> dict[str, Any]:
    spec = fixture("catalog-lookup")
    spec["cases"][0]["rows"] = rows
    await save_suite(client, suite_id, spec)
    response = await client.post(
        "/api/v1/runs",
        json={
            "system_id": DEPLOY_SYSTEM,
            "build_id": deployment_build_id,
            "environment_id": "catalog",
            "suite": {"id": suite_id, "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": key},
    )
    assert response.status_code == 202, response.text
    return response.json()


async def _trial_details(client: AsyncClient, run_id: str) -> list[dict[str, Any]]:
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    return [(await client.get(f"/api/v1/trials/{trial['id']}")).json() for trial in trials]


async def _trace(client: AsyncClient, detail: dict[str, Any]) -> dict[str, Any]:
    artifact = next(a for a in detail["artifacts"] if a["step_id"] == "trace")
    response = await client.get(f"/api/v1/artifacts/{artifact['id']}")
    assert response.status_code == 200, response.text
    return json.loads(response.content.decode("utf-8"))


async def test_history_lookup_across_pages(client: AsyncClient, monkeypatch: Any) -> None:
    with CatalogServer() as server:
        server.register_system(SAMPLE_SYSTEM)
        target = server.register_build(SAMPLE_SYSTEM, "v-target", "commit-target-secret")
        for index in range(100):
            version = "v-unrelated-secret" if index == 50 else f"v-{index}"
            server.register_build(SAMPLE_SYSTEM, version, "commit-unrelated-secret")
        first_page = server.get_builds(SAMPLE_SYSTEM, 0, 100)
        second_page = server.get_builds(SAMPLE_SYSTEM, 100, 100)
        assert target["id"] not in {item["id"] for item in first_page["items"]}
        assert target["id"] in {item["id"] for item in second_page["items"]}

        deployment_build = await _setup_catalog_environment(client)
        await _configure_target(monkeypatch, deployment_build["id"], server, [SAMPLE_SYSTEM])
        run = await _start_lookup_run(
            client,
            deployment_build["id"],
            [
                {
                    "id": "cross_page_hit",
                    "values": {
                        "system_id": SAMPLE_SYSTEM,
                        "build_id": target["id"],
                        "expected_build": "v-target",
                    },
                },
                {
                    "id": "wrong_version",
                    "values": {
                        "system_id": SAMPLE_SYSTEM,
                        "build_id": target["id"],
                        "expected_build": "v-other",
                    },
                },
            ],
            key="catalog-across-pages-01",
        )
        before = len(server.get_requests())
        await drain_run(run["id"])
        details = {
            item["trial"]["row_id"]: item for item in await _trial_details(client, run["id"])
        }
        hit = details["cross_page_hit"]
        assert hit["trial"]["verdict"] == "PASS", hit
        assert hit["trial"]["reason"] is None
        facts = hit["result"]["facts"]["lookup"]
        assert facts["found"] is True
        assert facts["build"] == "v-target"
        assert facts["query"] == {
            "offset_start": 0,
            "offset_end": 101,
            "total": 101,
            "pages": 2,
            "scanned": 101,
            "complete": True,
            "gap_reason": None,
        }
        assert hit["row"]["values"] == {
            "system_id": SAMPLE_SYSTEM,
            "build_id": target["id"],
            "expected_build": "v-target",
        }
        trace = await _trace(client, hit)
        assert [step["step_id"] for step in trace["steps"]] == ["lookup"]
        assert trace["steps"][0]["status"] == "OK"
        assert trace["steps"][0]["diagnostics"] == {
            "sample": {"system_id": SAMPLE_SYSTEM, "build_id": target["id"]},
            "found": True,
            "build": "v-target",
            "query": facts["query"],
        }
        serialized = json.dumps({"detail": hit, "trace": trace}, ensure_ascii=False)
        assert "v-unrelated-secret" not in serialized
        assert "commit-unrelated-secret" not in serialized
        assert "commit-target-secret" not in serialized

        wrong = details["wrong_version"]
        assert wrong["trial"]["verdict"] == "FAIL", wrong
        assert wrong["trial"]["reason"] == "ASSERTION_FAILED"
        wrong_checks = {c["id"]: c for c in wrong["result"]["checks"]}
        assert wrong_checks["found"]["status"] == "PASS"
        assert wrong_checks["build_matches"]["status"] == "FAIL"
        assert wrong_checks["build_matches"]["block"] is True
        assert wrong["result"]["blocked"] is True

        lookups = server.get_requests()[before:]
        assert {request["method"] for request in lookups} == {"GET"}
        assert all(
            request["path"] == f"/api/v1/systems/{SAMPLE_SYSTEM}/builds" for request in lookups
        )
        queried = [request["query"] for request in lookups]
        assert queried == [
            "offset=0&limit=100",
            "offset=100&limit=100",
            "offset=0&limit=100",
            "offset=100&limit=100",
        ]
        for request in lookups:
            assert "authorization" not in request["headers"]
            assert "cookie" not in request["headers"]


async def test_missing_vs_incomplete(client: AsyncClient, monkeypatch: Any) -> None:
    with CatalogServer() as server:
        server.register_system(SAMPLE_SYSTEM)
        target = server.register_build(SAMPLE_SYSTEM, "v-target", "commit-target-secret")
        for index in range(149):
            server.register_build(SAMPLE_SYSTEM, f"v-{index}", "commit-unrelated-secret")
        deployment_build = await _setup_catalog_environment(client)
        await _configure_target(
            monkeypatch,
            deployment_build["id"],
            server,
            [SAMPLE_SYSTEM, "missing-system"],
        )

        complete = await _start_lookup_run(
            client,
            deployment_build["id"],
            [
                {
                    "id": "absent",
                    "values": {
                        "system_id": SAMPLE_SYSTEM,
                        "build_id": "bld_absent",
                        "expected_build": "v1",
                    },
                }
            ],
            key="catalog-complete-missing-01",
            suite_id="catalog-complete-missing",
        )
        await drain_run(complete["id"])
        [missing_detail] = await _trial_details(client, complete["id"])
        assert missing_detail["trial"]["verdict"] == "FAIL", missing_detail
        assert missing_detail["trial"]["reason"] == "ASSERTION_FAILED"
        missing_facts = missing_detail["result"]["facts"]["lookup"]
        assert missing_facts["found"] is False
        assert missing_facts["build"] is None
        assert missing_facts["query"] == {
            "offset_start": 0,
            "offset_end": 150,
            "total": 150,
            "pages": 2,
            "scanned": 150,
            "complete": True,
            "gap_reason": None,
        }
        missing_checks = {c["id"]: c for c in missing_detail["result"]["checks"]}
        assert missing_checks["found"]["status"] == "FAIL"
        assert missing_checks["build_matches"]["status"] == "FAIL"
        assert missing_detail["result"]["blocked"] is True

        monkeypatch.setattr(settings, "catalog_max_pages", 1)
        incomplete = await _start_lookup_run(
            client,
            deployment_build["id"],
            [
                {
                    "id": "on_second_page",
                    "values": {
                        "system_id": SAMPLE_SYSTEM,
                        "build_id": target["id"],
                        "expected_build": "v-target",
                    },
                }
            ],
            key="catalog-incomplete-pages-01",
            suite_id="catalog-incomplete-pages",
        )
        await drain_run(incomplete["id"])
        [incomplete_detail] = await _trial_details(client, incomplete["id"])
        assert incomplete_detail["trial"]["verdict"] == "UNKNOWN", incomplete_detail
        assert incomplete_detail["trial"]["reason"] == "PAGE_LIMIT"
        assert "lookup" not in incomplete_detail["result"]["facts"]
        assert incomplete_detail["result"]["blocked"] is False
        assert {c["status"] for c in incomplete_detail["result"]["checks"]} == {"UNKNOWN"}
        incomplete_trace = await _trace(client, incomplete_detail)
        assert incomplete_trace["steps"][0]["status"] == "ERROR"
        assert incomplete_trace["steps"][0]["error_code"] == "PAGE_LIMIT"
        assert incomplete_trace["steps"][0]["diagnostics"] == {
            "sample": {"system_id": SAMPLE_SYSTEM, "build_id": target["id"]},
            "found": False,
            "build": None,
            "query": {
                "offset_start": 0,
                "offset_end": 100,
                "total": 150,
                "pages": 1,
                "scanned": 100,
                "complete": False,
                "gap_reason": "PAGE_LIMIT",
            },
        }
        serialized = json.dumps(
            {"detail": incomplete_detail, "trace": incomplete_trace},
            ensure_ascii=False,
        )
        assert "commit-unrelated-secret" not in serialized
        assert "v-10" not in serialized
        gate = (await client.get(f"/api/v1/runs/{incomplete['id']}/gate-decision")).json()
        assert gate["decision"] == "INCOMPLETE"

        async def run_gap(
            label: str,
            *,
            system_id: str = SAMPLE_SYSTEM,
            build_id: str = "bld_absent",
            expected: str = "v1",
            mode: str = "normal",
            delay: float = 0.0,
            base_url: str | None = None,
            **overrides: Any,
        ) -> tuple[dict[str, Any], dict[str, Any]]:
            server.state.mode = mode
            server.state.delay_s = delay
            monkeypatch.setattr(settings, "catalog_max_pages", 10)
            monkeypatch.setattr(settings, "catalog_timeout_ms", 5_000)
            monkeypatch.setattr(settings, "catalog_max_response_bytes", 1_048_576)
            for key, value in overrides.items():
                monkeypatch.setattr(settings, key, value)
            if base_url is not None:
                await _set_catalog_target(deployment_build["id"], base_url, [SAMPLE_SYSTEM])
            run = await _start_lookup_run(
                client,
                deployment_build["id"],
                [
                    {
                        "id": "sample",
                        "values": {
                            "system_id": system_id,
                            "build_id": build_id,
                            "expected_build": expected,
                        },
                    }
                ],
                key=f"catalog-gap-{label}-01",
                suite_id=f"catalog-gap-{label}",
            )
            await drain_run(run["id"])
            [detail] = await _trial_details(client, run["id"])
            trace = await _trace(client, detail)
            return detail, trace

        def assert_gap(
            detail: dict[str, Any],
            trace: dict[str, Any],
            code: str,
            *,
            offset_end: int = 0,
            pages: int = 0,
            total: int | None = None,
            system_id: str = SAMPLE_SYSTEM,
            build_id: str = "bld_absent",
        ) -> None:
            assert detail["trial"]["verdict"] == "UNKNOWN", detail
            assert detail["trial"]["reason"] == code
            assert "lookup" not in detail["result"]["facts"]
            assert detail["result"]["blocked"] is False
            assert {c["status"] for c in detail["result"]["checks"]} == {"UNKNOWN"}
            step = trace["steps"][0]
            assert (step["status"], step["error_code"]) == ("ERROR", code)
            assert step["diagnostics"] == {
                "sample": {"system_id": system_id, "build_id": build_id},
                "found": False,
                "build": None,
                "query": {
                    "offset_start": 0,
                    "offset_end": offset_end,
                    "total": total,
                    "pages": pages,
                    "scanned": offset_end,
                    "complete": False,
                    "gap_reason": code,
                },
            }
            serialized = json.dumps({"detail": detail, "trace": trace}, ensure_ascii=False)
            assert "commit-unrelated-secret" not in serialized
            assert "v-unrelated" not in serialized

        detail, trace = await run_gap("forbidden", mode="forbidden")
        assert_gap(detail, trace, "ACCESS_DENIED")

        detail, trace = await run_gap(
            "unlisted-system",
            system_id="unlisted-system",
            build_id="bld_absent",
        )
        assert_gap(
            detail,
            trace,
            "ACCESS_DENIED",
            system_id="unlisted-system",
            build_id="bld_absent",
        )

        detail, trace = await run_gap(
            "missing-system",
            system_id="missing-system",
            build_id="bld_absent",
        )
        assert_gap(
            detail,
            trace,
            "SYSTEM_NOT_FOUND",
            system_id="missing-system",
            build_id="bld_absent",
        )

        detail, trace = await run_gap("redirect", mode="redirect")
        assert_gap(detail, trace, "REDIRECT_BLOCKED")
        assert server.state.redirect_followed == 0

        detail, trace = await run_gap("timeout", delay=0.4, catalog_timeout_ms=100)
        assert_gap(detail, trace, "TIMEOUT")

        detail, trace = await run_gap("malformed", mode="malformed")
        assert_gap(detail, trace, "INTEGRITY_UNKNOWN")

        detail, trace = await run_gap("too-large", catalog_max_response_bytes=100)
        assert_gap(detail, trace, "RESPONSE_TOO_LARGE")

        detail, trace = await run_gap("drift", mode="drift")
        assert_gap(
            detail,
            trace,
            "DATA_DRIFT",
            offset_end=100,
            pages=1,
            total=150,
        )

        detail, trace = await run_gap("duplicate", mode="duplicate")
        assert_gap(
            detail,
            trace,
            "DATA_DRIFT",
            offset_end=100,
            pages=1,
            total=150,
        )

        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            closed_port = sock.getsockname()[1]
        detail, trace = await run_gap(
            "unreachable",
            base_url=f"http://127.0.0.1:{closed_port}",
        )
        assert_gap(detail, trace, "UNREACHABLE")


async def test_lookup_capability_and_replay(client: AsyncClient, monkeypatch: Any) -> None:
    with CatalogServer() as server:
        server.register_system(SAMPLE_SYSTEM)
        sample = server.register_build(SAMPLE_SYSTEM, "v1")
        await create_system(client, DEPLOY_SYSTEM, "被测部署")
        deployment_build = await create_build(client, DEPLOY_SYSTEM, "deploy-v1")
        unconfigured_build = await create_build(client, DEPLOY_SYSTEM, "deploy-v2")
        await create_environment(client, "sandbox", "Sandbox", "sandbox", {})
        await create_environment(client, "catalog", "Catalog", "catalog", {})
        spec = fixture("catalog-lookup")
        spec["cases"][0]["rows"] = [
            {
                "id": "sample",
                "values": {
                    "system_id": SAMPLE_SYSTEM,
                    "build_id": sample["id"],
                    "expected_build": "v1",
                },
            }
        ]
        await save_suite(client, "catalog-replay", spec)
        await save_suite(client, "catalog-sandbox-suite", fixture("build-suite"))

        payload = {
            "system_id": DEPLOY_SYSTEM,
            "build_id": deployment_build["id"],
            "environment_id": "sandbox",
            "suite": {"id": "catalog-replay", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        }
        wrong_env = await client.post(
            "/api/v1/runs",
            json=payload,
            headers={"Idempotency-Key": "catalog-wrong-env-01"},
        )
        assert wrong_env.status_code == 422, wrong_env.text
        assert wrong_env.json()["code"] == "UNSUPPORTED_OPERATION"
        assert wrong_env.json()["field"] == "environment_id"
        assert (await client.get("/api/v1/runs")).json()["total"] == 0

        sandbox_payload = {
            **payload,
            "environment_id": "catalog",
            "suite": {"id": "catalog-sandbox-suite", "version": 1},
        }
        wrong_suite = await client.post(
            "/api/v1/runs",
            json=sandbox_payload,
            headers={"Idempotency-Key": "catalog-wrong-suite-01"},
        )
        assert wrong_suite.status_code == 422, wrong_suite.text
        assert wrong_suite.json()["code"] == "UNSUPPORTED_OPERATION"
        assert (await client.get("/api/v1/runs")).json()["total"] == 0

        for index, config in enumerate(
            [
                {"base_url": server.url},
                {"url": server.url},
                {"headers": {"Authorization": "secret"}},
                {"token": "secret"},
                {"path": "/other"},
            ]
        ):
            rejected = await client.post(
                "/api/v1/environments",
                json={
                    "id": f"bad-catalog-{index}",
                    "name": "Bad",
                    "adapter": "catalog",
                    "config": config,
                },
            )
            assert rejected.status_code == 422, rejected.text
            assert rejected.json()["field"] == "config"

        unconfigured = await client.post(
            "/api/v1/runs",
            json={**payload, "environment_id": "catalog"},
            headers={"Idempotency-Key": "catalog-unconfigured-01"},
        )
        assert unconfigured.status_code == 422, unconfigured.text
        assert unconfigured.json()["code"] == "TARGET_NOT_CONFIGURED"
        assert unconfigured.json()["field"] == "build_id"
        assert (await client.get("/api/v1/runs")).json()["total"] == 0
        assert [r for r in server.get_requests() if r["method"] == "GET"] == []

        await _configure_target(
            monkeypatch,
            deployment_build["id"],
            server,
            [SAMPLE_SYSTEM],
        )
        unconfigured_other = await client.post(
            "/api/v1/runs",
            json={
                **payload,
                "environment_id": "catalog",
                "build_id": unconfigured_build["id"],
            },
            headers={"Idempotency-Key": "catalog-unconfigured-02"},
        )
        assert unconfigured_other.status_code == 422
        assert unconfigured_other.json()["code"] == "TARGET_NOT_CONFIGURED"

        live_payload = {**payload, "environment_id": "catalog"}
        key = "catalog-replay-key-01"
        created = await client.post(
            "/api/v1/runs",
            json=live_payload,
            headers={"Idempotency-Key": key},
        )
        assert created.status_code == 202, created.text
        run = created.json()
        replay_pending = await client.post(
            "/api/v1/runs",
            json=live_payload,
            headers={"Idempotency-Key": key},
        )
        assert replay_pending.status_code == 202
        assert replay_pending.json()["id"] == run["id"]
        assert (await client.get("/api/v1/runs")).json()["total"] == 1

        await drain_run(run["id"])
        replay_done = await client.post(
            "/api/v1/runs",
            json=live_payload,
            headers={"Idempotency-Key": key},
        )
        assert replay_done.status_code == 202
        assert replay_done.json()["id"] == run["id"]
        assert replay_done.json()["state"] == "FINISHED"
        assert (await client.get("/api/v1/runs")).json()["total"] == 1
        [detail] = await _trial_details(client, run["id"])
        assert detail["trial"]["state"] == "DONE"
        assert detail["trial"]["verdict"] == "PASS"
        assert len(detail["attempts"]) == 1
        assert detail["attempts"][0]["state"] == "COMPLETED"
        assert detail["attempts"][0]["dispatched_ms"] is not None
        gate = (await client.get(f"/api/v1/runs/{run['id']}/gate-decision")).json()
        assert gate["decision"] == "CLEAR"


async def test_runtime_target_resolution_reads_database_and_deletion_invalidates(
    client: AsyncClient,
) -> None:
    with CatalogServer() as server:
        server.register_system(SAMPLE_SYSTEM)
        sample = server.register_build(SAMPLE_SYSTEM, "v1")
        deployment_build = await _setup_catalog_environment(client)
        await _set_catalog_target(deployment_build["id"], server.url, [SAMPLE_SYSTEM])
        rows = [
            {
                "id": "sample",
                "values": {
                    "system_id": SAMPLE_SYSTEM,
                    "build_id": sample["id"],
                    "expected_build": "v1",
                },
            }
        ]
        run = await _start_lookup_run(
            client,
            deployment_build["id"],
            rows,
            key="catalog-runtime-delete-01",
            suite_id="catalog-runtime-delete",
        )
        await catalog_target_service.delete_catalog_target(deployment_build["id"])

        rejected = await client.post(
            "/api/v1/runs",
            json={
                "system_id": DEPLOY_SYSTEM,
                "build_id": deployment_build["id"],
                "environment_id": "catalog",
                "suite": {"id": "catalog-runtime-delete", "version": 1},
                "repeats": 1,
                "selection": {"kind": "all"},
            },
            headers={"Idempotency-Key": "catalog-runtime-delete-02"},
        )
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["code"] == "TARGET_NOT_CONFIGURED"
        assert rejected.json()["field"] == "build_id"
        assert (await client.get("/api/v1/runs")).json()["total"] == 1

        await drain_run(run["id"])
        [detail] = await _trial_details(client, run["id"])
        assert detail["trial"]["state"] == "DONE"
        assert detail["trial"]["verdict"] == "UNKNOWN"
        assert detail["trial"]["reason"] == "TARGET_NOT_CONFIGURED"
        assert [r for r in server.get_requests() if r["method"] == "GET"] == []


async def test_runtime_invalid_stored_target_reports_config_invalid(client: AsyncClient) -> None:
    with CatalogServer() as server:
        server.register_system(SAMPLE_SYSTEM)
        sample = server.register_build(SAMPLE_SYSTEM, "v1")
        deployment_build = await _setup_catalog_environment(client)
        await _set_catalog_target(deployment_build["id"], server.url, [SAMPLE_SYSTEM])
        rows = [
            {
                "id": "sample",
                "values": {
                    "system_id": SAMPLE_SYSTEM,
                    "build_id": sample["id"],
                    "expected_build": "v1",
                },
            }
        ]
        run = await _start_lookup_run(
            client,
            deployment_build["id"],
            rows,
            key="catalog-runtime-invalid-01",
            suite_id="catalog-runtime-invalid",
        )
        async with engine.begin() as conn:
            await conn.execute(
                text("UPDATE catalog_targets SET base_url = :url WHERE build_id = :build_id"),
                {"url": "ftp://invalid.example", "build_id": deployment_build["id"]},
            )

        rejected = await client.post(
            "/api/v1/runs",
            json={
                "system_id": DEPLOY_SYSTEM,
                "build_id": deployment_build["id"],
                "environment_id": "catalog",
                "suite": {"id": "catalog-runtime-invalid", "version": 1},
                "repeats": 1,
                "selection": {"kind": "all"},
            },
            headers={"Idempotency-Key": "catalog-runtime-invalid-02"},
        )
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["code"] == "TARGET_CONFIG_INVALID"
        assert rejected.json()["field"] == "build_id"
        assert (await client.get("/api/v1/runs")).json()["total"] == 1

        await drain_run(run["id"])
        [detail] = await _trial_details(client, run["id"])
        assert detail["trial"]["state"] == "DONE"
        assert detail["trial"]["verdict"] == "UNKNOWN"
        assert detail["trial"]["reason"] == "TARGET_CONFIG_INVALID"
        assert [r for r in server.get_requests() if r["method"] == "GET"] == []
