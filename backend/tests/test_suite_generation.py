"""AI 候选用例生成：显式请求、幂等、受限模型输出、Worker 租约与采纳前后边界。"""

from __future__ import annotations

import json
import threading
from typing import Any

import pytest
from httpx import AsyncClient
from sqlalchemy import text

from test_lens.shared.db import engine


@pytest.fixture(autouse=True)
async def _clean_suggestion_requests() -> Any:
    async def clear() -> None:
        async with engine.begin() as conn:
            exists = await conn.scalar(
                text("SELECT to_regclass('public.suite_suggestion_requests') IS NOT NULL")
            )
            if exists:
                await conn.execute(text("TRUNCATE TABLE suite_suggestion_requests"))

    await clear()
    yield
    await clear()


class _ModelServer:
    def __init__(self, responder: Any) -> None:
        import http.server

        self.requests: list[dict[str, Any]] = []
        self.headers: list[dict[str, str]] = []
        self.responder = responder
        self.delay = 0.0
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
                return

            def do_POST(self) -> None:  # noqa: N802
                raw = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                try:
                    body = json.loads(raw.decode("utf-8"))
                except json.JSONDecodeError:
                    body = {}
                outer.requests.append(body)
                outer.headers.append(dict(self.headers.items()))
                if outer.delay > 0:
                    import time

                    time.sleep(outer.delay)
                if self.path != "/v1/chat/completions":
                    self.send_response(404)
                    self.end_headers()
                    return
                content = outer.responder(body)
                status = 200
                if isinstance(content, tuple):
                    status, content = content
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
                    },
                    ensure_ascii=False,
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


@pytest.fixture
def model_server() -> Any:
    candidates = {
        "candidates": [
            {
                "scenario": "提交超时后重试",
                "inputs": [
                    {"name": "研究任务", "value": "研究任务甲"},
                    {"name": "重试时机", "value": "提交超时后"},
                ],
                "expected": "同一笔提交在完整观察窗口内恰好创建 1 条研究任务",
                "evidence": "在独立业务记录中按提交编号统计实际创建条数",
                "gaps": ["尚未选择取证来源字段", "尚未确认完整观察窗口"],
            }
        ]
    }
    server = _ModelServer(lambda _body: json.dumps(candidates, ensure_ascii=False))
    yield server
    server.close()


def _configure_model(monkeypatch: pytest.MonkeyPatch, server: _ModelServer) -> None:
    from test_lens.config import settings

    monkeypatch.setattr(settings, "exploration_model_base_url", f"{server.url}/v1")
    monkeypatch.setattr(settings, "exploration_model_name", "compat-model")
    monkeypatch.setattr(settings, "exploration_model_api_key", "test-model-key")
    monkeypatch.setattr(settings, "exploration_model_timeout_ms", 5_000)
    monkeypatch.setattr(settings, "exploration_model_max_response_bytes", 131_072)


async def _create_draft(
    client: AsyncClient,
    *,
    goal: str = "用户重试后只创建一条研究任务",
    cases: list[dict[str, Any]] | None = None,
    binding: str = "steps",
    columns: list[Any] | None = None,
) -> dict[str, Any]:
    res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "manual",
            "target_suite_id": "suite-generated",
            "base_version": 0,
            "content": {
                "spec": {
                    "name": "重试研究任务",
                    "goal": goal,
                    "execution_binding": binding,
                    "cases": cases or [],
                },
                "ui": {
                    "mode": "suite-editor",
                    "columns": columns if columns is not None else [{} for _ in cases or []],
                },
            },
            "source": None,
        },
    )
    assert res.status_code == 201, res.text
    return res.json()


async def _run_check_suggestion(
    client: AsyncClient,
    model_server: _ModelServer,
    *,
    draft: dict[str, Any],
    output: dict[str, Any],
    key: str,
    goal: str = "用户重试后只创建一条研究任务",
) -> dict[str, Any]:
    model_server.responder = lambda _body: json.dumps(output, ensure_ascii=False)
    created = await client.post(
        "/api/v1/suite-suggestions",
        json={
            "goal": goal,
            "draft_id": draft["id"],
            "draft_revision": draft["revision"],
            "mode": "checks",
        },
        headers={"Idempotency-Key": key},
    )
    assert created.status_code == 201, created.text
    from test_lens.shared.clock import now_ms
    from test_lens.suites.suggestion_service import (
        claim_next_suite_suggestion,
        process_suite_suggestion_lease,
    )

    lease = await claim_next_suite_suggestion("suggest-worker", now_ms())
    assert lease is not None and lease.request_id == created.json()["id"]
    await process_suite_suggestion_lease(lease)
    detail = await client.get(f"/api/v1/suite-suggestions/{created.json()['id']}")
    assert detail.status_code == 200, detail.text
    return detail.json()


async def test_generate_candidates_through_worker_and_read_back(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(client)
    res = await client.post(
        "/api/v1/suite-suggestions",
        json={
            "goal": "用户重试后只创建一条研究任务",
            "draft_id": draft["id"],
            "draft_revision": draft["revision"],
        },
        headers={"Idempotency-Key": "suite-generation-tracer-001"},
    )
    assert res.status_code == 201, res.text
    created = res.json()
    assert created["id"].startswith("sug_")
    assert created["status"] == "QUEUED"
    assert created["candidates"] == []
    assert created["error"] is None
    assert created["goal"] == "用户重试后只创建一条研究任务"
    assert created["draft_id"] == draft["id"]
    assert created["draft_revision"] == draft["revision"]

    from test_lens.shared.clock import now_ms
    from test_lens.suites.suggestion_service import (
        claim_next_suite_suggestion,
        process_suite_suggestion_lease,
    )

    lease = await claim_next_suite_suggestion("suggest-worker", now_ms())
    assert lease is not None and lease.request_id == created["id"]
    await process_suite_suggestion_lease(lease)

    detail = await client.get(f"/api/v1/suite-suggestions/{created['id']}")
    assert detail.status_code == 200, detail.text
    finished = detail.json()
    assert finished["status"] == "COMPLETED"
    assert finished["error"] is None
    assert finished["model_version"] == "compat-model-2026"
    assert [candidate["scenario"] for candidate in finished["candidates"]] == ["提交超时后重试"]
    candidate = finished["candidates"][0]
    assert candidate["id"].startswith("cand_")
    assert candidate["inputs"] == [
        {"name": "研究任务", "value": "研究任务甲"},
        {"name": "重试时机", "value": "提交超时后"},
    ]
    assert candidate["expected"] == "同一笔提交在完整观察窗口内恰好创建 1 条研究任务"
    assert candidate["evidence"] == "在独立业务记录中按提交编号统计实际创建条数"
    assert candidate["gaps"] == ["尚未选择取证来源字段", "尚未确认完整观察窗口"]


async def test_create_suggestion_replays_idempotently_and_get_only_queries(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(client)
    body = {
        "goal": "用户重试后只创建一条研究任务",
        "draft_id": draft["id"],
        "draft_revision": draft["revision"],
    }
    headers = {"Idempotency-Key": "suite-generation-replay-001"}
    first = await client.post("/api/v1/suite-suggestions", json=body, headers=headers)
    assert first.status_code == 201, first.text
    original = first.json()

    replayed = await client.post("/api/v1/suite-suggestions", json=body, headers=headers)
    assert replayed.status_code == 201, replayed.text
    assert replayed.json() == original
    assert model_server.requests == []

    from test_lens.shared.clock import now_ms
    from test_lens.suites.suggestion_service import (
        claim_next_suite_suggestion,
        process_suite_suggestion_lease,
    )

    lease = await claim_next_suite_suggestion("suggest-worker", now_ms())
    assert lease is not None and lease.request_id == original["id"]
    await process_suite_suggestion_lease(lease)
    completed = (await client.get(f"/api/v1/suite-suggestions/{original['id']}")).json()
    assert completed["status"] == "COMPLETED"

    replayed_after_finish = await client.post(
        "/api/v1/suite-suggestions", json=body, headers=headers
    )
    assert replayed_after_finish.status_code == 201, replayed_after_finish.text
    assert replayed_after_finish.json() == completed

    conflict = await client.post(
        "/api/v1/suite-suggestions",
        json={**body, "goal": "用户重试后只创建两条研究任务"},
        headers=headers,
    )
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert conflict.json()["field"] == "Idempotency-Key"

    for _ in range(3):
        fetched = await client.get(f"/api/v1/suite-suggestions/{original['id']}")
        assert fetched.status_code == 200, fetched.text
        assert fetched.json() == completed
    assert len(model_server.requests) == 1
    assert (await client.get("/api/v1/runs")).json()["total"] == 0
    assert (await client.get("/api/v1/exploration-requests")).json()["total"] == 0


async def test_generation_sends_only_redacted_goal_and_bounds_input(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from conftest import seed_browser_targets, seed_login_credentials

    _configure_model(monkeypatch, model_server)
    await seed_login_credentials(
        {"alice": {"username": "secret-login-user", "password": "secret-login-pass"}}
    )
    await seed_browser_targets(
        [
            {
                "id": "secret-site",
                "name": "隐藏配置站点",
                "entry_url": "https://hidden.example/app",
                "allowed_origins": ["https://hidden.example"],
                "dependency_origins": [],
                "login_mode": "none",
            }
        ]
    )
    draft = await _create_draft(
        client,
        cases=[
            {
                "id": "private-case",
                "name": "草稿私有内容",
                "rows": [{"id": "sample-1", "values": {"object": "草稿观测-绝不应发送"}}],
                "steps": [
                    {
                        "id": "lookup",
                        "uses": "catalog.lookup@1",
                        "role": "reader",
                        "args": {
                            "system_id": {"$": "row.object"},
                            "build_id": "bld_sample",
                        },
                        "timeout_ms": 10000,
                    }
                ],
                "checks": [
                    {
                        "id": "found",
                        "actual": "facts.lookup.found",
                        "op": "eq",
                        "expected": True,
                        "block": True,
                    }
                ],
            }
        ],
    )
    goal = (
        "用户重试后只创建一条研究任务；联系 alice@example.com，password: hunter2，"
        "Authorization: Bearer tok_abc123，参考 https://user:pass@example.com/x"
    )
    res = await client.post(
        "/api/v1/suite-suggestions",
        json={"goal": goal, "draft_id": draft["id"], "draft_revision": draft["revision"]},
        headers={"Idempotency-Key": "suite-generation-redact-001"},
    )
    assert res.status_code == 201, res.text
    saved = res.json()
    assert saved["goal"].startswith("用户重试后只创建一条研究任务")
    for secret in ("alice@example.com", "hunter2", "tok_abc123", "user:pass"):
        assert secret not in saved["goal"]

    from test_lens.shared.clock import now_ms
    from test_lens.suites.suggestion_service import (
        claim_next_suite_suggestion,
        process_suite_suggestion_lease,
    )

    lease = await claim_next_suite_suggestion("suggest-worker", now_ms())
    assert lease is not None and lease.request_id == saved["id"]
    await process_suite_suggestion_lease(lease)

    assert len(model_server.requests) == 1
    request_body = model_server.requests[0]
    assert set(request_body) == {"model", "messages", "stream"}
    assert [message["role"] for message in request_body["messages"]] == ["system", "user"]
    user_payload = json.loads(request_body["messages"][1]["content"])
    assert set(user_payload) == {"goal"}
    assert user_payload["goal"] == saved["goal"]
    serialized = json.dumps(request_body, ensure_ascii=False)
    for forbidden in (
        "alice@example.com",
        "hunter2",
        "tok_abc123",
        "user:pass",
        "草稿观测-绝不应发送",
        "secret-login-user",
        "secret-login-pass",
        "hidden.example",
        "bld_sample",
        "facts.lookup",
    ):
        assert forbidden not in serialized

    too_long = await client.post(
        "/api/v1/suite-suggestions",
        json={"goal": "研" * 4001},
        headers={"Idempotency-Key": "suite-generation-too-long-001"},
    )
    assert too_long.status_code == 422, too_long.text
    assert too_long.json()["field"] == "body.goal" or "goal" in str(too_long.json()["field"])


async def _run_suggestion(
    client: AsyncClient,
    model_server: _ModelServer,
    *,
    goal: str = "用户重试后只创建一条研究任务",
    key: str,
) -> dict[str, Any]:
    created = await client.post(
        "/api/v1/suite-suggestions",
        json={"goal": goal},
        headers={"Idempotency-Key": key},
    )
    assert created.status_code == 201, created.text
    from test_lens.shared.clock import now_ms
    from test_lens.suites.suggestion_service import (
        claim_next_suite_suggestion,
        process_suite_suggestion_lease,
    )

    lease = await claim_next_suite_suggestion("suggest-worker", now_ms())
    assert lease is not None and lease.request_id == created.json()["id"]
    await process_suite_suggestion_lease(lease)
    detail = await client.get(f"/api/v1/suite-suggestions/{created.json()['id']}")
    assert detail.status_code == 200, detail.text
    return detail.json()


async def test_strict_output_validation_rejects_extra_tools_steps_scripts_and_limits(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    base_candidate = {
        "scenario": "提交超时后重试",
        "inputs": [{"name": "研究任务", "value": "研究任务甲"}],
        "expected": "同一笔提交恰好创建 1 条研究任务",
        "evidence": "独立业务记录",
        "gaps": [],
    }
    forbidden_outputs = [
        {"candidates": [{**base_candidate, "steps": [{"action": "click"}]}]},
        {"candidates": [{**base_candidate, "script": "rm -rf /"}]},
        {"candidates": [{**base_candidate, "tool_calls": [{"name": "publish"}]}]},
        {"candidates": [{**base_candidate, "auto_publish": True}]},
        {"candidates": [base_candidate], "auto_publish": True},
        {"candidates": [base_candidate], "tool_calls": []},
    ]
    for index, payload in enumerate(forbidden_outputs):
        model_server.responder = lambda _body, payload=payload: json.dumps(
            payload, ensure_ascii=False
        )
        finished = await _run_suggestion(
            client, model_server, key=f"suite-generation-reject-{index:02d}"
        )
        assert finished["status"] == "FAILED", finished
        assert finished["candidates"] == []
        assert finished["error"]["code"] == "MODEL_INVALID_FORMAT"
        assert "格式" in finished["error"]["message"] or "未允许" in finished["error"]["message"]
        assert "rm -rf" not in finished["error"]["message"]

    model_server.responder = lambda _body: json.dumps(
        {"candidates": [base_candidate] * 6}, ensure_ascii=False
    )
    too_many = await _run_suggestion(client, model_server, key="suite-generation-too-many-001")
    assert too_many["status"] == "FAILED"
    assert too_many["error"]["code"] == "MODEL_INVALID_FORMAT"
    assert "候选数量" in too_many["error"]["message"]

    model_server.responder = lambda _body: "这不是 JSON"
    invalid_json = await _run_suggestion(client, model_server, key="suite-generation-bad-json-001")
    assert invalid_json["status"] == "FAILED"
    assert invalid_json["error"]["code"] == "MODEL_INVALID_FORMAT"
    assert "格式" in invalid_json["error"]["message"]

    monkeypatch.setattr(settings_for_test(), "exploration_model_max_response_bytes", 1_024)
    model_server.responder = lambda _body: json.dumps(
        {
            "candidates": [
                {
                    **base_candidate,
                    "expected": "超长预期" * 2000,
                }
            ]
        },
        ensure_ascii=False,
    )
    oversized = await _run_suggestion(client, model_server, key="suite-generation-oversized-001")
    assert oversized["status"] == "FAILED"
    assert oversized["error"]["code"] == "MODEL_RESPONSE_TOO_LARGE"


def settings_for_test() -> Any:
    from test_lens.config import settings

    return settings


async def test_model_unavailable_and_timeout_fail_clearly_and_manual_writing_still_publishes(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.config import settings

    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(client)

    stale = await client.post(
        "/api/v1/suite-suggestions",
        json={
            "goal": "用户重试后只创建一条研究任务",
            "draft_id": draft["id"],
            "draft_revision": 99,
        },
        headers={"Idempotency-Key": "suite-generation-stale-draft-001"},
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["code"] == "REVISION_CONFLICT"
    assert stale.json()["field"] == "draft_revision"

    missing_draft = await client.post(
        "/api/v1/suite-suggestions",
        json={"goal": "用户重试后只创建一条研究任务", "draft_id": "draft_missing"},
        headers={"Idempotency-Key": "suite-generation-missing-draft-001"},
    )
    assert missing_draft.status_code == 404, missing_draft.text

    monkeypatch.setattr(settings, "exploration_model_base_url", "")
    monkeypatch.setattr(settings, "exploration_model_name", "")
    monkeypatch.setattr(settings, "exploration_model_api_key", "")
    unconfigured = await _run_suggestion(
        client, model_server, key="suite-generation-unconfigured-001"
    )
    assert unconfigured["status"] == "FAILED"
    assert unconfigured["error"]["code"] == "MODEL_NOT_CONFIGURED"
    assert "模型未配置" in unconfigured["error"]["message"]
    assert "test-model-key" not in json.dumps(unconfigured, ensure_ascii=False)

    _configure_model(monkeypatch, model_server)
    monkeypatch.setattr(settings, "exploration_model_timeout_ms", 100)
    model_server.delay = 0.5
    model_server.responder = lambda _body: json.dumps(
        {
            "candidates": [
                {
                    "scenario": "慢响应",
                    "inputs": [{"name": "输入", "value": "值"}],
                    "expected": "预期",
                    "evidence": "取证",
                    "gaps": [],
                }
            ]
        },
        ensure_ascii=False,
    )
    timed_out = await _run_suggestion(client, model_server, key="suite-generation-timeout-001")
    model_server.delay = 0.0
    assert timed_out["status"] == "FAILED"
    assert timed_out["error"]["code"] == "MODEL_TIMEOUT"
    assert "超时" in timed_out["error"]["message"]

    model_server.responder = lambda _body: (500, "boom")
    server_error = await _run_suggestion(client, model_server, key="suite-generation-http-001")
    assert server_error["status"] == "FAILED"
    assert server_error["error"]["code"] == "MODEL_HTTP_ERROR"
    assert "HTTP 500" in server_error["error"]["message"]

    # 模型不可用不影响手工补齐并发布同一份草稿。
    manual = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": draft["revision"],
            "target_suite_id": draft["target_suite_id"],
            "base_version": 0,
            "source": None,
            "content": {
                "spec": {
                    "name": "重试研究任务",
                    "goal": "用户重试后只创建一条研究任务",
                    "execution_binding": "external_sources",
                    "cases": [
                        {
                            "id": "retry",
                            "name": "提交超时后重试",
                            "rows": [{"id": "sample-1", "values": {"object": "研究任务甲"}}],
                            "sources": {"business": {"count": "int"}},
                            "checks": [
                                {
                                    "id": "created_once",
                                    "actual": "facts.business.count",
                                    "op": "eq",
                                    "expected": 1,
                                    "block": True,
                                }
                            ],
                        }
                    ],
                },
                "ui": {"mode": "suite-editor", "columns": [[{"key": "object", "type": "text"}]]},
            },
        },
    )
    assert manual.status_code == 200, manual.text
    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": manual.json()["revision"], "expected_version": 0},
        headers={"Idempotency-Key": "suite-generation-manual-publish-001"},
    )
    assert published.status_code == 201, published.text


async def test_lease_identity_recovery_and_late_result_cannot_overwrite(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from dataclasses import replace

    from test_lens.shared.clock import now_ms
    from test_lens.suites.suggestion_schemas import SuiteSuggestionCandidate
    from test_lens.suites.suggestion_service import (
        claim_next_suite_suggestion,
        commit_suite_suggestion_candidates,
        commit_suite_suggestion_failure,
        mark_suite_suggestion_dispatched,
        process_suite_suggestion_lease,
        reap_expired_suite_suggestions,
        renew_suite_suggestion_lease,
    )

    _configure_model(monkeypatch, model_server)
    model_server.responder = lambda _body: json.dumps(
        {
            "candidates": [
                {
                    "scenario": "重试创建",
                    "inputs": [{"name": "任务", "value": "甲"}],
                    "expected": "恰好 1 条",
                    "evidence": "独立业务记录",
                    "gaps": ["补检查"],
                }
            ]
        },
        ensure_ascii=False,
    )

    # 未派发即异常退出：过期后可重新排队，旧身份不能提交或标记。
    first = await client.post(
        "/api/v1/suite-suggestions",
        json={"goal": "重试只创建一条"},
        headers={"Idempotency-Key": "suite-generation-recover-001"},
    )
    first_id = first.json()["id"]
    base = now_ms()
    lease_a = await claim_next_suite_suggestion("worker-a", base)
    assert lease_a is not None and lease_a.request_id == first_id and lease_a.epoch == 1
    assert await renew_suite_suggestion_lease(lease_a, base + 10) is True
    forged = replace(lease_a, worker_id="worker-other")
    assert await mark_suite_suggestion_dispatched(forged, base + 10) is False
    assert (
        await commit_suite_suggestion_candidates(
            forged,
            [
                SuiteSuggestionCandidate(
                    id="cand_forged",
                    scenario="伪造",
                    inputs=[],
                    expected="预期",
                    evidence="取证",
                    gaps=[],
                )
            ],
            "compat-model-2026",
            base + 10,
        )
        is False
    )
    expired = base + 10 + 30_000
    assert await reap_expired_suite_suggestions(expired) >= 1
    requeued = (await client.get(f"/api/v1/suite-suggestions/{first_id}")).json()
    assert requeued["status"] == "QUEUED"

    lease_b = await claim_next_suite_suggestion("worker-b", now_ms())
    assert lease_b is not None and lease_b.request_id == first_id and lease_b.epoch == 2
    # 旧租约在重新领取后迟到提交不能覆盖新执行。
    stale_candidate = SuiteSuggestionCandidate(
        id="cand_stale",
        scenario="迟到结果",
        inputs=[],
        expected="旧",
        evidence="旧",
        gaps=[],
    )
    assert (
        await commit_suite_suggestion_candidates(
            lease_a, [stale_candidate], "compat-model-2026", now_ms()
        )
        is False
    )
    assert (
        await commit_suite_suggestion_failure(lease_a, "MODEL_TIMEOUT", "迟到失败", now_ms())
        is False
    )
    await process_suite_suggestion_lease(lease_b)
    recovered = (await client.get(f"/api/v1/suite-suggestions/{first_id}")).json()
    assert recovered["status"] == "COMPLETED"
    assert [c["scenario"] for c in recovered["candidates"]] == ["重试创建"]

    # 已派发后异常退出：明确失败，迟到结果不能写入。
    second = await client.post(
        "/api/v1/suite-suggestions",
        json={"goal": "派发后中断"},
        headers={"Idempotency-Key": "suite-generation-interrupted-001"},
    )
    second_id = second.json()["id"]
    lease_c = await claim_next_suite_suggestion("worker-c", now_ms())
    assert lease_c is not None and lease_c.request_id == second_id
    assert await mark_suite_suggestion_dispatched(lease_c, now_ms()) is True
    expired_c = now_ms() + 40_000
    assert await reap_expired_suite_suggestions(expired_c) >= 1
    failed = (await client.get(f"/api/v1/suite-suggestions/{second_id}")).json()
    assert failed["status"] == "FAILED"
    assert failed["error"]["code"] == "EXECUTION_ERROR"
    assert "中断" in failed["error"]["message"]
    assert failed["candidates"] == []
    assert (
        await commit_suite_suggestion_candidates(
            lease_c, [stale_candidate], "compat-model-2026", now_ms()
        )
        is False
    )
    still_failed = (await client.get(f"/api/v1/suite-suggestions/{second_id}")).json()
    assert still_failed == failed


async def test_supervisor_runs_suggestions_in_worker_slots_without_browser_capacity(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    from test_lens.config import settings
    from test_lens.execution.worker import Supervisor

    _configure_model(monkeypatch, model_server)
    monkeypatch.setattr(settings, "worker_slots", 1)
    monkeypatch.setattr(settings, "browser_max_sessions", 1)
    monkeypatch.setattr(settings, "poll_ms", 50)

    model_server.responder = lambda body: json.dumps(
        {
            "candidates": [
                {
                    "scenario": "槽位候选",
                    "inputs": [{"name": "任务", "value": "甲"}],
                    "expected": "恰好 1 条",
                    "evidence": "独立业务记录",
                    "gaps": [],
                }
            ]
        },
        ensure_ascii=False,
    )
    model_server.delay = 0.25
    ids: list[str] = []
    for index in range(2):
        created = await client.post(
            "/api/v1/suite-suggestions",
            json={"goal": f"槽位测试目标 {index}"},
            headers={"Idempotency-Key": f"suite-generation-slot-{index:03d}"},
        )
        assert created.status_code == 201, created.text
        ids.append(created.json()["id"])

    supervisor = Supervisor("suggest-supervisor")
    try:
        await supervisor.tick()
        assert len(supervisor.suggestion_inflight) == 1
        assert supervisor.browser_inflight == 0
        assert supervisor.inflight == {}
        assert supervisor.exploration_inflight == {}

        async def wait_idle() -> None:
            for _ in range(200):
                if not supervisor.suggestion_inflight:
                    return
                await asyncio.sleep(0.02)
            raise AssertionError("建议任务未在预期时间内完成")

        await wait_idle()
        await supervisor.tick()
        assert len(supervisor.suggestion_inflight) == 1
        await wait_idle()
    finally:
        await supervisor.stop()

    statuses = [
        (await client.get(f"/api/v1/suite-suggestions/{item}")).json()["status"] for item in ids
    ]
    assert statuses == ["COMPLETED", "COMPLETED"]
    assert supervisor.browser_inflight == 0
    assert (await client.get("/api/v1/runs")).json()["total"] == 0
    assert (await client.get("/api/v1/exploration-requests")).json()["total"] == 0


async def test_suggestion_result_does_not_modify_draft_and_incomplete_checks_cannot_publish(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(client)
    suggestion = await _run_suggestion(client, model_server, key="suite-generation-unadopted-001")
    assert suggestion["status"] == "COMPLETED"

    unchanged = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
    assert unchanged["content"] == draft["content"]
    assert unchanged["revision"] == draft["revision"]

    base_case = {
        "id": "case-1",
        "name": "提交超时后重试",
        "rows": [{"id": "sample-1", "values": {"input_1": "研究任务甲"}}],
        "checks": [
            {
                "id": "check-1",
                "actual": "",
                "op": "eq",
                "expected": suggestion["candidates"][0]["expected"],
                "block": True,
            }
        ],
    }
    for index, case in enumerate(
        [
            base_case,
            {**base_case, "checks": []},
            {
                **base_case,
                "sources": {"business": {"count": "int"}},
                "checks": [
                    {
                        "id": "check-1",
                        "actual": "facts.business.missing",
                        "op": "eq",
                        "expected": 1,
                        "block": True,
                    }
                ],
            },
        ]
    ):
        updated = await client.put(
            f"/api/v1/suite-drafts/{draft['id']}",
            json={
                "expected_revision": unchanged["revision"],
                "target_suite_id": draft["target_suite_id"],
                "base_version": 0,
                "source": None,
                "content": {
                    "spec": {
                        "name": "重试研究任务",
                        "goal": "用户重试后只创建一条研究任务",
                        "execution_binding": "external_sources",
                        "cases": [case],
                    },
                    "ui": {
                        "mode": "suite-editor",
                        "columns": [[{"key": "input_1", "type": "text"}]],
                    },
                },
            },
        )
        assert updated.status_code == 200, updated.text
        unchanged = updated.json()
        rejected = await client.post(
            f"/api/v1/suite-drafts/{draft['id']}/publish",
            json={"expected_revision": unchanged["revision"], "expected_version": 0},
            headers={"Idempotency-Key": f"suite-generation-reject-publish-{index:02d}"},
        )
        assert rejected.status_code == 422, rejected.text
    assert (await client.get("/api/v1/suites")).json()["total"] == 0


async def test_suggestion_failure_does_not_disturb_worker_scheduling(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    import asyncio

    from test_lens.config import settings
    from test_lens.execution.worker import Supervisor

    _configure_model(monkeypatch, model_server)
    monkeypatch.setattr(settings, "worker_slots", 1)
    monkeypatch.setattr(settings, "poll_ms", 50)
    model_server.responder = lambda _body: (503, "unavailable")
    failed_created = await client.post(
        "/api/v1/suite-suggestions",
        json={"goal": "失败不干扰调度"},
        headers={"Idempotency-Key": "suite-generation-failure-isolation-001"},
    )
    assert failed_created.status_code == 201, failed_created.text
    supervisor = Supervisor("isolation-supervisor")
    try:
        await supervisor.tick()
        for _ in range(200):
            if not supervisor.suggestion_inflight:
                break
            await asyncio.sleep(0.02)
        failed = (
            await client.get(f"/api/v1/suite-suggestions/{failed_created.json()['id']}")
        ).json()
        assert failed["status"] == "FAILED"

        model_server.responder = lambda _body: json.dumps(
            {
                "candidates": [
                    {
                        "scenario": "后续仍可执行",
                        "inputs": [{"name": "任务", "value": "乙"}],
                        "expected": "恰好 1 条",
                        "evidence": "独立业务记录",
                        "gaps": [],
                    }
                ]
            },
            ensure_ascii=False,
        )
        next_created = await client.post(
            "/api/v1/suite-suggestions",
            json={"goal": "后续任务继续调度"},
            headers={"Idempotency-Key": "suite-generation-failure-isolation-002"},
        )
        assert next_created.status_code == 201, next_created.text
        await supervisor.tick()
        for _ in range(200):
            if not supervisor.suggestion_inflight:
                break
            await asyncio.sleep(0.02)
        completed = (
            await client.get(f"/api/v1/suite-suggestions/{next_created.json()['id']}")
        ).json()
        assert completed["status"] == "COMPLETED"
        assert supervisor.browser_inflight == 0
    finally:
        await supervisor.stop()


async def test_check_suggestions_present_old_new_evidence_meaning_and_zero_count(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    goal = "用户重试后只创建一条研究任务；联系 alice@example.com"
    draft = await _create_draft(
        client,
        goal=goal,
        binding="external_sources",
        columns=[[{"key": "object", "type": "text"}]],
        cases=[
            {
                "id": "retry",
                "name": "提交超时后重试",
                "rows": [{"id": "sample-1", "values": {"object": "研究任务甲"}}],
                "sources": {"business": {"issued_count": "int"}},
                "checks": [
                    {
                        "id": "created_once",
                        "actual": "facts.business.issued_count",
                        "op": "eq",
                        "expected": 1,
                        "block": True,
                    }
                ],
            }
        ],
    )
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        goal=goal,
        key="suite-check-suggestion-tracer-001",
        output={
            "suggestions": [
                {
                    "case_id": "retry",
                    "action": "update",
                    "check_id": "created_once",
                    "actual": "facts.business.issued_count",
                    "op": "lte",
                    "expected_source": "literal",
                    "expected_type": "int",
                    "expected_literal": "1",
                    "expected_row_key": "",
                    "block": True,
                    "depends_on_window": True,
                    "business_meaning": "同一笔提交在完整观察窗口内至多创建 1 条业务记录",
                    "limits": "至多一次允许零条；观察窗口未核实时无法判定。",
                }
            ],
            "guidance": [],
        },
    )
    assert finished["status"] == "COMPLETED", finished
    assert finished["mode"] == "checks"
    assert finished["candidates"] == []
    assert finished["draft_id"] == draft["id"]
    assert finished["draft_revision"] == draft["revision"]
    [item] = finished["check_suggestions"]
    assert item["case_id"] == "retry"
    assert item["action"] == "update"
    assert item["check_id"] == "created_once"
    assert item["old_value"]["op"] == "eq"
    assert item["old_value"]["expected_literal"] == "1"
    assert item["suggested_value"]["op"] == "lte"
    assert item["suggested_value"]["expected_literal"] == "1"
    assert item["suggested_value"]["depends_on_window"] is True
    assert item["evidence"]["path"] == "facts.business.issued_count"
    assert item["evidence"]["kind"] == "source"
    assert item["evidence"]["type"] == "int"
    assert "至多" in item["business_meaning"]
    assert "零" in item["zero_count"]
    assert "恰好一次" in item["zero_count"]
    assert "至多一次" in item["zero_count"]
    assert "失败" in item["zero_count"]
    assert "通过" in item["zero_count"]

    unchanged = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
    assert unchanged["content"] == draft["content"]
    assert unchanged["revision"] == draft["revision"]

    assert len(model_server.requests) == 1
    request_body = model_server.requests[0]
    user_payload = json.loads(request_body["messages"][1]["content"])
    assert set(user_payload) == {"goal", "cases"}
    assert user_payload["goal"] == finished["goal"]
    serialized = json.dumps(request_body, ensure_ascii=False)
    assert "facts.business.issued_count" in serialized
    assert "created_once" in serialized
    for forbidden in ("研究任务甲", "alice@example.com", "草稿观测"):
        assert forbidden not in serialized


async def test_check_suggestions_reject_nonexistent_references_invalid_types_and_weakening(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(
        client,
        binding="external_sources",
        columns=[
            [
                {"key": "object", "type": "text"},
                {"key": "expected", "type": "int"},
            ]
        ],
        cases=[
            {
                "id": "retry",
                "name": "提交超时后重试",
                "rows": [
                    {
                        "id": "sample-1",
                        "values": {"object": "研究任务甲", "expected": 1},
                    }
                ],
                "sources": {
                    "business": {"issued_count": "int", "status": "str"},
                },
                "checks": [
                    {
                        "id": "created_once",
                        "actual": "facts.business.issued_count",
                        "op": "eq",
                        "expected": 1,
                        "block": True,
                        "depends_on_window": True,
                    }
                ],
            }
        ],
    )
    base = {
        "case_id": "retry",
        "action": "update",
        "check_id": "created_once",
        "actual": "facts.business.issued_count",
        "op": "lte",
        "expected_source": "literal",
        "expected_type": "int",
        "expected_literal": "1",
        "expected_row_key": "",
        "block": True,
        "depends_on_window": True,
        "business_meaning": "至多创建 1 条",
        "limits": "零条判通过。",
    }
    invalid_suggestions = [
        ({**base, "actual": "facts.business.missing"}, "不存在的证据路径"),
        ({**base, "case_id": "missing-case"}, "不存在的用例"),
        ({**base, "expected_type": "text", "expected_literal": "1"}, "不一致"),
        (
            {
                **base,
                "actual": "facts.business.status",
                "op": "gte",
                "expected_type": "text",
                "expected_literal": "x",
            },
            "大小比较只支持整数预期",
        ),
        (
            {
                **base,
                "expected_source": "row",
                "expected_row_key": "missing",
                "expected_type": "int",
                "expected_literal": "",
            },
            "不存在的样例字段",
        ),
        ({**base, "check_id": "missing-check"}, "更新的检查项不存在"),
        ({**base, "block": False}, "不得自动削弱关键项"),
        ({**base, "depends_on_window": False}, "不得放宽观察窗口"),
        ({**base, "tool_calls": []}, "未允许的字段"),
        ({**base, "script": "rm -rf /"}, "未允许的字段"),
    ]
    for index, (suggestion, expected_message) in enumerate(invalid_suggestions):
        finished = await _run_check_suggestion(
            client,
            model_server,
            draft=draft,
            key=f"suite-check-invalid-{index:02d}",
            output={"suggestions": [suggestion], "guidance": []},
        )
        assert finished["status"] == "FAILED", (index, finished)
        assert finished["error"]["code"] == "MODEL_INVALID_FORMAT"
        assert expected_message in finished["error"]["message"], (index, finished)
        assert finished["check_suggestions"] == []
        for forbidden in ("rm -rf", "tool_calls"):
            assert forbidden not in finished["error"]["message"]

    unchanged = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
    assert unchanged["content"] == draft["content"]
    assert unchanged["revision"] == draft["revision"]


async def _create_confirmed_steps_draft(
    client: AsyncClient,
    *,
    steps: list[dict[str, Any]],
    target_suite_id: str = "suite-confirmed-steps",
) -> tuple[dict[str, Any], dict[str, str], str]:
    from history_samples import seed_history_sample

    raw_steps = [
        {
            "source": "ui",
            "step": 1,
            "object": "/selftest",
            "observed_at_ms": 1760000000000,
            "facts": {"action": "open", "path": "/selftest"},
            "attachment_ref": None,
            "missing_reason": None,
        },
        {
            "source": "ui",
            "step": 2,
            "object": "/selftest",
            "observed_at_ms": 1760000000001,
            "facts": {
                "action": "click",
                "path": "/selftest",
                "target": "展开",
                "locator": {"role": "button", "name": "展开"},
            },
            "attachment_ref": None,
            "missing_reason": None,
        },
        {
            "source": "ui",
            "step": 3,
            "object": "/selftest",
            "observed_at_ms": 1760000000002,
            "facts": {
                "action": "read",
                "path": "/selftest",
                "target": "Redis",
                "locator": {"testid": "health-redis-status"},
                "text": "正常",
            },
            "attachment_ref": None,
            "missing_reason": None,
        },
    ]
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/selftest",
        goal="展开健康检查并核对 Redis 状态",
        stop_reason="GOAL_REACHED",
        steps=raw_steps,
        missing_evidence=[],
    )
    exploration_id = seeded["exploration_id"]
    review_res = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "CONFIRMED", "reason": "核对只读路径"},
        headers={"Idempotency-Key": f"suite-check-review-{target_suite_id}"},
    )
    assert review_res.status_code == 201, review_res.text
    review_id = review_res.json()["id"]
    source = {"exploration_id": exploration_id, "review_id": review_id}
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": target_suite_id,
            "base_version": 0,
            "source": source,
            "content": {
                "suiteId": target_suite_id,
                "name": "回放健康检查",
                "goal": "展开健康检查并核对 Redis 状态",
                "caseId": "health",
                "caseName": "只读回放",
                "binding": "steps",
                "rows": [{"id": "sample-1", "fields": []}],
                "sources": [],
                "steps": steps,
                "checks": [],
            },
        },
    )
    assert created.status_code == 201, created.text
    return created.json(), source, exploration_id


async def _create_confirmed_discovery_draft(
    client: AsyncClient,
    *,
    content: dict[str, Any],
    key: str,
) -> dict[str, Any]:
    from history_samples import seed_history_sample

    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/suites",
        goal=content["goal"],
        stop_reason="GOAL_REACHED",
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/suites",
                "observed_at_ms": 1760000000000,
                "facts": {"action": "open", "path": "/suites"},
                "attachment_ref": None,
                "missing_reason": None,
            }
        ],
        missing_evidence=[],
    )
    exploration_id = seeded["exploration_id"]
    review_res = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "CONFIRMED", "reason": "确认用于检查建议"},
        headers={"Idempotency-Key": f"{key}-review"},
    )
    assert review_res.status_code == 201, review_res.text
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": content["suiteId"],
            "base_version": 0,
            "source": {"exploration_id": exploration_id, "review_id": review_res.json()["id"]},
            "content": content,
        },
    )
    assert created.status_code == 201, created.text
    return created.json()


async def test_check_suggestion_preserves_legacy_implicit_window_for_external_discovery_draft(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    content = {
        "suiteId": "suite-discovery-legacy-window",
        "name": "助手结果核对",
        "goal": "用户重试后只创建一条研究任务",
        "caseId": "assistant-outcomes",
        "caseName": "助手答复与独立业务记录核对",
        "binding": "external_sources",
        "rows": [
            {
                "id": "sample-1",
                "fields": [{"key": "object", "type": "text", "value": "研究任务-甲"}],
            }
        ],
        "sources": [
            {"name": "assistant", "fields": [{"name": "claim_created", "type": "bool"}]},
            {"name": "business", "fields": [{"name": "issued_count", "type": "int"}]},
        ],
        "checks": [
            {
                "id": "created_once",
                "actual": "facts.business.issued_count",
                "op": "eq",
                "expectedMode": "literal",
                "expectedLiteral": "1",
                "expectedType": "int",
                "expectedRowKey": "",
                "block": True,
            }
        ],
    }
    draft = await _create_confirmed_discovery_draft(
        client, content=content, key="suite-check-discovery-legacy-window"
    )
    output = {
        "suggestions": [
            {
                "case_id": "assistant-outcomes",
                "action": "update",
                "check_id": "created_once",
                "actual": "facts.business.issued_count",
                "op": "lte",
                "expected_source": "literal",
                "expected_type": "int",
                "expected_literal": "1",
                "expected_row_key": "",
                "block": True,
                "business_meaning": "完整观察窗口内至多创建 1 条",
                "limits": "离开历史助手模板后仍依赖完整观察窗口。",
            }
        ],
        "guidance": [],
    }
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-discovery-legacy-window-001",
        output=output,
    )
    assert finished["status"] == "COMPLETED", finished
    [item] = finished["check_suggestions"]
    assert item["old_value"]["depends_on_window"] is None
    assert item["suggested_value"]["op"] == "lte"
    assert item["suggested_value"]["depends_on_window"] is True
    assert any("观察窗口" in gap for gap in item["gaps"])

    weakened = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-discovery-legacy-window-002",
        output={
            "suggestions": [{**output["suggestions"][0], "depends_on_window": False}],
            "guidance": [],
        },
    )
    assert weakened["status"] == "FAILED", weakened
    assert "观察窗口" in weakened["error"]["message"]


async def test_check_suggestions_on_confirmed_steps_only_reference_read_text_and_latest_review(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    steps = [
        {
            "id": "open",
            "action": "open",
            "path": "/selftest",
            "locatorMode": "",
            "role": "",
            "name": "",
            "testid": "",
            "observedText": "",
        },
        {
            "id": "expand",
            "action": "click",
            "path": "",
            "locatorMode": "role",
            "role": "button",
            "name": "展开",
            "testid": "",
            "label": "",
            "placeholder": "",
            "observedText": "",
        },
        {
            "id": "status",
            "action": "read",
            "path": "",
            "locatorMode": "testid",
            "role": "",
            "name": "",
            "testid": "health-redis-status",
            "observedText": "正常",
        },
    ]
    draft, source, exploration_id = await _create_confirmed_steps_draft(client, steps=steps)
    valid_suggestion = {
        "case_id": "health",
        "action": "add",
        "check_id": "",
        "actual": "facts.status.text",
        "op": "eq",
        "expected_source": "literal",
        "expected_type": "text",
        "expected_literal": "正常",
        "expected_row_key": "",
        "block": True,
        "depends_on_window": False,
        "business_meaning": "Redis 状态应显示正常",
        "limits": "只核对确认的读取文字，不覆盖截图或后台记录。",
    }
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        goal="展开健康检查并核对 Redis 状态",
        key="suite-check-steps-valid-001",
        output={"suggestions": [valid_suggestion], "guidance": []},
    )
    assert finished["status"] == "COMPLETED", finished
    [item] = finished["check_suggestions"]
    assert item["action"] == "add"
    assert item["check_id"] == "check-1"
    assert item["old_value"] is None
    assert item["evidence"] == {
        "case_id": "health",
        "kind": "step",
        "path": "facts.status.text",
        "label": "读取步骤 status 的文字",
        "type": "text",
    }
    assert item["suggested_value"]["expected_source"] == "literal"
    assert item["suggested_value"]["expected_literal"] == "正常"
    assert "非数量检查" in item["zero_count"]
    request_body = model_server.requests[-1]
    serialized = json.dumps(request_body, ensure_ascii=False)
    assert "facts.status.text" in serialized
    for forbidden in ("health-redis-status", "/selftest", "正常"):
        assert forbidden not in serialized

    # 非读取步骤输出和数量比较不能作为浏览器回放检查。
    for index, suggestion in enumerate(
        [
            {**valid_suggestion, "actual": "facts.open.url"},
            {
                **valid_suggestion,
                "op": "lte",
                "expected_source": "literal",
                "expected_type": "int",
                "expected_literal": "1",
            },
        ]
    ):
        rejected = await _run_check_suggestion(
            client,
            model_server,
            draft=draft,
            goal="展开健康检查并核对 Redis 状态",
            key=f"suite-check-steps-invalid-{index:02d}",
            output={"suggestions": [suggestion], "guidance": []},
        )
        assert rejected["status"] == "FAILED", rejected
        assert rejected["error"]["code"] == "MODEL_INVALID_FORMAT"
        assert rejected["check_suggestions"] == []

    # 步骤顺序无效时拒绝引用读取文字的建议。
    bad_order_content = [
        {**steps[2], "id": "status"},
        {**steps[0]},
    ]
    bad_draft_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "suite-confirmed-bad-order",
            "base_version": 0,
            "source": source,
            "content": {
                "suiteId": "suite-confirmed-bad-order",
                "name": "乱序回放",
                "goal": "展开健康检查并核对 Redis 状态",
                "caseId": "health",
                "caseName": "只读回放",
                "binding": "steps",
                "rows": [{"id": "sample-1", "fields": []}],
                "sources": [],
                "steps": bad_order_content,
                "checks": [],
            },
        },
    )
    assert bad_draft_res.status_code == 201, bad_draft_res.text
    bad_order = await _run_check_suggestion(
        client,
        model_server,
        draft=bad_draft_res.json(),
        goal="展开健康检查并核对 Redis 状态",
        key="suite-check-steps-order-001",
        output={"suggestions": [valid_suggestion], "guidance": []},
    )
    assert bad_order["status"] == "FAILED", bad_order
    assert "步骤顺序" in bad_order["error"]["message"]

    # 复核不再是最新确认时，新的检查建议请求直接被拒绝。
    revised = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "NEEDS_EVIDENCE", "reason": "补充观察窗口证据"},
        headers={"Idempotency-Key": "suite-check-steps-review-revised-001"},
    )
    assert revised.status_code == 201, revised.text
    stale_review = await client.post(
        "/api/v1/suite-suggestions",
        json={
            "goal": "展开健康检查并核对 Redis 状态",
            "draft_id": draft["id"],
            "draft_revision": draft["revision"],
            "mode": "checks",
        },
        headers={"Idempotency-Key": "suite-check-steps-stale-review-001"},
    )
    assert stale_review.status_code == 409, stale_review.text
    assert stale_review.json()["code"] == "REVIEW_NOT_CONFIRMED"


async def test_unconfirmed_suggested_expectation_cannot_publish(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(
        client,
        binding="external_sources",
        columns=[[{"key": "object", "type": "text"}]],
        cases=[
            {
                "id": "retry",
                "name": "提交超时后重试",
                "rows": [{"id": "sample-1", "values": {"object": "研究任务甲"}}],
                "sources": {"business": {"issued_count": "int"}},
                "checks": [],
            }
        ],
    )
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-unconfirmed-001",
        output={
            "suggestions": [
                {
                    "case_id": "retry",
                    "action": "add",
                    "check_id": "",
                    "actual": "facts.business.issued_count",
                    "op": "eq",
                    "expected_source": "unconfirmed",
                    "expected_type": "int",
                    "expected_literal": "",
                    "expected_row_key": "",
                    "block": True,
                    "depends_on_window": True,
                    "business_meaning": "后台实际创建数量应与人工确认的预期一致",
                    "limits": "预期尚未确认；缺少预期值或观察窗口时不能判通过。",
                }
            ],
            "guidance": [],
        },
    )
    assert finished["status"] == "COMPLETED", finished
    [item] = finished["check_suggestions"]
    assert item["suggested_value"]["expected_source"] == "unconfirmed"
    assert item["suggested_value"]["expected_literal"] == ""
    assert any("预期" in gap for gap in item["gaps"])
    assert "恰好一次" in item["zero_count"] and "至多一次" in item["zero_count"]

    # 直接写入未确认预期的草稿可以保存，但发布前仍必须由用户填写并确认预期。
    saved = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": draft["revision"],
            "target_suite_id": draft["target_suite_id"],
            "base_version": 0,
            "source": None,
            "content": {
                "spec": {
                    "name": "重试研究任务",
                    "goal": "用户重试后只创建一条研究任务",
                    "execution_binding": "external_sources",
                    "cases": [
                        {
                            "id": "retry",
                            "name": "提交超时后重试",
                            "rows": [{"id": "sample-1", "values": {"object": "研究任务甲"}}],
                            "sources": {"business": {"issued_count": "int"}},
                            "checks": [
                                {
                                    "id": "check-1",
                                    "actual": "facts.business.issued_count",
                                    "op": "eq",
                                    "expected": "",
                                    "block": True,
                                    "depends_on_window": True,
                                }
                            ],
                        }
                    ],
                },
                "ui": {
                    "mode": "suite-editor",
                    "columns": [[{"key": "object", "type": "text"}]],
                },
            },
        },
    )
    assert saved.status_code == 200, saved.text
    rejected = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": saved.json()["revision"], "expected_version": 0},
        headers={"Idempotency-Key": "suite-check-unconfirmed-publish-001"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"
    assert "预期" in rejected.json()["message"]
    assert (await client.get("/api/v1/suites")).json()["total"] == 0


async def test_check_suggestion_empty_int_literal_reports_unconfirmed_expectation_gap(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(
        client,
        binding="external_sources",
        columns=[[{"key": "object", "type": "text"}]],
        cases=[
            {
                "id": "retry",
                "name": "提交超时后重试",
                "rows": [{"id": "sample-1", "values": {"object": "研究任务甲"}}],
                "sources": {"business": {"issued_count": "int"}},
                "checks": [],
            }
        ],
    )
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-empty-int-literal-001",
        output={
            "suggestions": [
                {
                    "case_id": "retry",
                    "action": "add",
                    "check_id": "",
                    "actual": "facts.business.issued_count",
                    "op": "eq",
                    "expected_source": "literal",
                    "expected_type": "int",
                    "expected_literal": "",
                    "expected_row_key": "",
                    "block": True,
                    "depends_on_window": False,
                    "business_meaning": "后台创建数量应与预期一致",
                    "limits": "预期尚未填写。",
                }
            ],
            "guidance": [],
        },
    )
    assert finished["status"] == "COMPLETED", finished
    [item] = finished["check_suggestions"]
    assert item["suggested_value"]["expected_literal"] == ""
    assert any("预期值尚未由用户确认" in gap for gap in item["gaps"])


async def test_check_suggestions_without_evidence_explain_how_to_complete_without_model(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.config import settings

    monkeypatch.setattr(settings, "exploration_model_base_url", "")
    monkeypatch.setattr(settings, "exploration_model_name", "")
    monkeypatch.setattr(settings, "exploration_model_api_key", "")
    draft = await _create_draft(
        client,
        binding="external_sources",
        columns=[[{"key": "object", "type": "text"}]],
        cases=[
            {
                "id": "retry",
                "name": "提交超时后重试",
                "rows": [{"id": "sample-1", "values": {"object": "研究任务甲"}}],
                "sources": {},
                "checks": [],
            }
        ],
    )
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-no-evidence-001",
        output={"suggestions": [], "guidance": []},
    )
    assert finished["status"] == "COMPLETED", finished
    assert finished["model_version"] is None
    assert finished["check_suggestions"] == []
    assert finished["guidance"] == ["先在取证来源中声明来源和字段，再请求检查建议。"]
    assert model_server.requests == []
    unchanged = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
    assert unchanged["content"] == draft["content"]


async def test_stale_check_suggestion_cannot_overwrite_updated_draft(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(
        client,
        binding="external_sources",
        columns=[[{"key": "object", "type": "text"}]],
        cases=[
            {
                "id": "retry",
                "name": "提交超时后重试",
                "rows": [{"id": "sample-1", "values": {"object": "研究任务甲"}}],
                "sources": {"business": {"issued_count": "int"}},
                "checks": [
                    {
                        "id": "created_once",
                        "actual": "facts.business.issued_count",
                        "op": "eq",
                        "expected": 1,
                        "block": True,
                    }
                ],
            }
        ],
    )
    model_server.responder = lambda _body: json.dumps(
        {
            "suggestions": [
                {
                    "case_id": "retry",
                    "action": "update",
                    "check_id": "created_once",
                    "actual": "facts.business.issued_count",
                    "op": "lte",
                    "expected_source": "literal",
                    "expected_type": "int",
                    "expected_literal": "1",
                    "expected_row_key": "",
                    "block": True,
                    "depends_on_window": True,
                    "business_meaning": "至多创建 1 条",
                    "limits": "零条判通过。",
                }
            ],
            "guidance": [],
        },
        ensure_ascii=False,
    )
    created = await client.post(
        "/api/v1/suite-suggestions",
        json={
            "goal": "用户重试后只创建一条研究任务",
            "draft_id": draft["id"],
            "draft_revision": draft["revision"],
            "mode": "checks",
        },
        headers={"Idempotency-Key": "suite-check-stale-001"},
    )
    assert created.status_code == 201, created.text
    suggestion_id = created.json()["id"]

    updated = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": draft["revision"],
            "target_suite_id": draft["target_suite_id"],
            "base_version": 0,
            "source": None,
            "content": {
                "spec": {
                    "name": "重试研究任务",
                    "goal": "用户重试后只创建一条研究任务",
                    "execution_binding": "external_sources",
                    "cases": [
                        {
                            "id": "retry",
                            "name": "提交超时后重试",
                            "rows": [{"id": "sample-1", "values": {"object": "研究任务甲"}}],
                            "sources": {"business": {"issued_count": "int"}},
                            "checks": [
                                {
                                    "id": "created_once",
                                    "actual": "facts.business.issued_count",
                                    "op": "eq",
                                    "expected": 2,
                                    "block": True,
                                }
                            ],
                        }
                    ],
                },
                "ui": {
                    "mode": "suite-editor",
                    "columns": [[{"key": "object", "type": "text"}]],
                },
            },
        },
    )
    assert updated.status_code == 200, updated.text
    revised = updated.json()
    assert revised["revision"] == draft["revision"] + 1

    # Worker 仍按请求时绑定的草稿修订校验与展示旧值，不会读入更新后的草稿覆盖。
    from test_lens.shared.clock import now_ms
    from test_lens.suites.suggestion_service import (
        claim_next_suite_suggestion,
        process_suite_suggestion_lease,
    )

    lease = await claim_next_suite_suggestion("suggest-worker", now_ms())
    assert lease is not None and lease.request_id == suggestion_id
    await process_suite_suggestion_lease(lease)
    refetched = (await client.get(f"/api/v1/suite-suggestions/{suggestion_id}")).json()
    assert refetched["status"] == "COMPLETED", refetched
    assert refetched["draft_revision"] == draft["revision"]
    assert refetched["check_suggestions"][0]["old_value"]["expected_literal"] == "1"

    # 新的请求已不能绑定旧修订；旧建议也不能覆盖已经更新的草稿。
    stale_request = await client.post(
        "/api/v1/suite-suggestions",
        json={
            "goal": "用户重试后只创建一条研究任务",
            "draft_id": draft["id"],
            "draft_revision": draft["revision"],
            "mode": "checks",
        },
        headers={"Idempotency-Key": "suite-check-stale-002"},
    )
    assert stale_request.status_code == 409, stale_request.text
    assert stale_request.json()["code"] == "REVISION_CONFLICT"
    stale_apply = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": draft["revision"],
            "target_suite_id": revised["target_suite_id"],
            "base_version": 0,
            "source": None,
            "content": revised["content"],
        },
    )
    assert stale_apply.status_code == 409, stale_apply.text
    assert stale_apply.json()["code"] == "REVISION_CONFLICT"
    after = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
    assert after == revised


async def test_check_suggestions_parse_discovery_external_row_and_window_fields(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    content = {
        "suiteId": "suite-discovery-suggestion-fields",
        "name": "外部来源建议",
        "goal": "用户重试后只创建一条研究任务",
        "caseId": "history",
        "caseName": "版本数量核对",
        "binding": "external_sources",
        "rows": [
            {
                "id": "row-1",
                "fields": [
                    {"key": "expected_count", "type": "int", "value": "1"},
                    {"key": "object", "type": "text", "value": "研究任务-甲"},
                ],
            }
        ],
        "sources": [{"name": "ledger", "fields": [{"name": "issued", "type": "int"}]}],
        "checks": [
            {
                "id": "existing_row_check",
                "actual": "facts.ledger.issued",
                "op": "eq",
                "expectedMode": "row",
                "expectedLiteral": "",
                "expectedType": "int",
                "expectedRowKey": "expected_count",
                "block": True,
                "dependsOnWindow": True,
            }
        ],
    }
    draft = await _create_confirmed_discovery_draft(
        client, content=content, key="suite-check-discovery-fields"
    )
    update = {
        "case_id": "history",
        "action": "update",
        "check_id": "existing_row_check",
        "actual": "facts.ledger.issued",
        "op": "lte",
        "expected_source": "literal",
        "expected_type": "int",
        "expected_literal": "1",
        "expected_row_key": "",
        "block": True,
        "depends_on_window": True,
        "business_meaning": "至多创建 1 条",
        "limits": "零条判通过。",
    }
    add = {
        "case_id": "history",
        "action": "add",
        "check_id": "",
        "actual": "facts.ledger.issued",
        "op": "eq",
        "expected_source": "row",
        "expected_type": "int",
        "expected_literal": "",
        "expected_row_key": "expected_count",
        "block": False,
        "depends_on_window": False,
        "business_meaning": "数量应与该样例的预期一致",
        "limits": "预期来自样例字段。",
    }
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-discovery-fields-001",
        output={"suggestions": [update, add], "guidance": []},
    )
    assert finished["status"] == "COMPLETED", finished
    updated_item, added_item = finished["check_suggestions"]
    assert updated_item["old_value"]["expected_source"] == "row"
    assert updated_item["old_value"]["expected_row_key"] == "expected_count"
    assert updated_item["old_value"]["depends_on_window"] is True
    assert updated_item["suggested_value"]["op"] == "lte"
    assert any("观察窗口" in gap for gap in updated_item["gaps"])
    assert added_item["action"] == "add"
    assert added_item["check_id"] == "check-1"
    assert added_item["old_value"] is None
    assert added_item["suggested_value"]["expected_source"] == "row"
    assert added_item["suggested_value"]["expected_row_key"] == "expected_count"
    assert added_item["suggested_value"]["depends_on_window"] is False

    weakened = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-discovery-fields-002",
        output={"suggestions": [{**update, "depends_on_window": False}], "guidance": []},
    )
    assert weakened["status"] == "FAILED", weakened
    assert "观察窗口" in weakened["error"]["message"]


async def test_check_suggestions_on_manual_steps_reference_step_text_output(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(
        client,
        binding="steps",
        cases=[
            {
                "id": "inspect",
                "name": "核对构建标题",
                "rows": [{"id": "row-1", "values": {"object": "研究任务-甲"}}],
                "steps": [
                    {
                        "id": "digest",
                        "uses": "build.field@1",
                        "role": "reader",
                        "args": {"field": "title"},
                        "timeout_ms": 30000,
                    }
                ],
                "sources": {},
                "checks": [],
            }
        ],
    )
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-manual-steps-text-001",
        output={
            "suggestions": [
                {
                    "case_id": "inspect",
                    "action": "add",
                    "check_id": "",
                    "actual": "facts.digest.text",
                    "op": "eq",
                    "expected_source": "literal",
                    "expected_type": "text",
                    "expected_literal": "ready",
                    "expected_row_key": "",
                    "block": True,
                    "depends_on_window": False,
                    "business_meaning": "构建标题应显示 ready",
                    "limits": "只核对步骤读取文字。",
                }
            ],
            "guidance": [],
        },
    )
    assert finished["status"] == "COMPLETED", finished
    [item] = finished["check_suggestions"]
    assert item["check_id"] == "check-1"
    assert item["old_value"] is None
    assert item["evidence"] == {
        "case_id": "inspect",
        "kind": "step",
        "path": "facts.digest.text",
        "label": "步骤 digest（build.field@1）输出 text",
        "type": "text",
    }
    assert item["suggested_value"]["expected_literal"] == "ready"


async def test_check_suggestion_preserves_legacy_implicit_window_protection(
    client: AsyncClient,
    model_server: _ModelServer,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _configure_model(monkeypatch, model_server)
    draft = await _create_draft(
        client,
        binding="external_sources",
        columns=[[{"key": "object", "type": "text"}]],
        cases=[
            {
                "id": "assistant-outcomes",
                "name": "助手答复与独立业务记录核对",
                "rows": [{"id": "sample-1", "values": {"object": "研究任务-甲"}}],
                "sources": {
                    "assistant": {"claim_created": "bool"},
                    "business": {"issued_count": "int"},
                },
                "checks": [
                    {
                        "id": "created_once",
                        "actual": "facts.business.issued_count",
                        "op": "eq",
                        "expected": 1,
                        "block": True,
                    }
                ],
            }
        ],
    )
    output = {
        "suggestions": [
            {
                "case_id": "assistant-outcomes",
                "action": "update",
                "check_id": "created_once",
                "actual": "facts.business.issued_count",
                "op": "eq",
                "expected_source": "literal",
                "expected_type": "int",
                "expected_literal": "1",
                "expected_row_key": "",
                "block": True,
                "business_meaning": "完整观察窗口内恰好创建 1 条",
                "limits": "离开历史助手模板后仍依赖完整观察窗口。",
            }
        ],
        "guidance": [],
    }
    finished = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-legacy-window-001",
        output=output,
    )
    assert finished["status"] == "COMPLETED", finished
    [item] = finished["check_suggestions"]
    assert item["old_value"]["depends_on_window"] is None
    assert item["suggested_value"]["depends_on_window"] is True
    assert any("观察窗口" in gap for gap in item["gaps"])

    weakened = await _run_check_suggestion(
        client,
        model_server,
        draft=draft,
        key="suite-check-legacy-window-002",
        output={
            "suggestions": [{**output["suggestions"][0], "depends_on_window": False}],
            "guidance": [],
        },
    )
    assert weakened["status"] == "FAILED", weakened
    assert "观察窗口" in weakened["error"]["message"]
