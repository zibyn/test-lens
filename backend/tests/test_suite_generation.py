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
                    "execution_binding": "steps",
                    "cases": cases or [],
                },
                "ui": {"mode": "suite-editor", "columns": [{} for _ in cases or []]},
            },
            "source": None,
        },
    )
    assert res.status_code == 201, res.text
    return res.json()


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
    late = [c.model_dump(mode="json") for c in []]
    from test_lens.suites.suggestion_schemas import SuiteSuggestionCandidate as Candidate

    stale_candidate = Candidate(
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
    del late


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
