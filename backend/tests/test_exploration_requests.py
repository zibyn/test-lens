import json
from typing import Any

import pytest
from history_samples import seed_history_sample
from httpx import AsyncClient
from sqlalchemy import text

from test_lens.config import settings
from test_lens.shared.db import engine

REQUEST_BODY: dict[str, Any] = {
    "url": "https://example.org/systems",
    "goal": "找到系统列表入口",
    "authorized_origins": ["https://example.org"],
    "budget": {"max_steps": 6, "max_model_calls": 4, "max_duration_ms": 60_000},
}


async def test_request_replay(client: AsyncClient) -> None:
    created = await client.post(
        "/api/v1/exploration-requests",
        json=REQUEST_BODY,
        headers={"Idempotency-Key": "request-replay-001"},
    )
    assert created.status_code == 201, created.text
    saved = created.json()
    assert saved["id"].startswith("req_")
    assert saved["url"] == REQUEST_BODY["url"]
    assert saved["goal"] == REQUEST_BODY["goal"]
    assert saved["authorized_origins"] == ["https://example.org"]
    assert saved["budget"] == REQUEST_BODY["budget"]
    assert saved["result"] is None
    assert saved["created_ms"] > 0

    # 同次重试使用同一个 HTTP 幂等键，只保存一条并返回同一条记录。
    replay = await client.post(
        "/api/v1/exploration-requests",
        json=REQUEST_BODY,
        headers={"Idempotency-Key": "request-replay-001"},
    )
    assert replay.status_code == 201, replay.text
    assert replay.json() == saved

    conflict = await client.post(
        "/api/v1/exploration-requests",
        json={**REQUEST_BODY, "goal": "换一个目标"},
        headers={"Idempotency-Key": "request-replay-001"},
    )
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"

    # 主动重新提交是新的请求，可以生成新的编号。
    resubmitted = await client.post(
        "/api/v1/exploration-requests",
        json=REQUEST_BODY,
        headers={"Idempotency-Key": "request-replay-002"},
    )
    assert resubmitted.status_code == 201, resubmitted.text
    assert resubmitted.json()["id"] != saved["id"]
    assert resubmitted.json()["result"] is None


def _result_payload(request: dict[str, Any], stop_reason: str, note: str) -> dict[str, Any]:
    return {
        "url": request["url"],
        "goal": request["goal"],
        "exploration_request_id": request["id"],
        "stop_reason": stop_reason,
        "steps": [
            {
                "source": "ui",
                "step": 1,
                "object": "systems",
                "observed_at_ms": 1760000001000,
                "facts": {"action": "open", "note": note},
                "attachment_ref": None,
                "missing_reason": None,
            }
        ],
        "missing_evidence": [],
    }


async def _save_request(
    client: AsyncClient, key: str, body: dict[str, Any] | None = None
) -> dict[str, Any]:
    res = await client.post(
        "/api/v1/exploration-requests",
        json=body or REQUEST_BODY,
        headers={"Idempotency-Key": key},
    )
    assert res.status_code == 201, res.text
    return res.json()


async def test_request_replay_reflects_finished_result_and_review(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens import tasks

    target = {
        "id": "example",
        "name": "示例站点",
        "entry_url": "https://example.org/",
        "allowed_origins": ["https://example.org"],
        "dependency_origins": [],
        "login_mode": "none",
    }
    monkeypatch.setattr(settings, "browser_targets", json.dumps([target], ensure_ascii=False))

    async def fake_kiq(request_id: str) -> None:
        return None

    monkeypatch.setattr(tasks.execute_exploration, "kiq", fake_kiq)

    key = "request-replay-finished-001"
    created = await client.post(
        "/api/v1/exploration-requests",
        json=REQUEST_BODY,
        headers={"Idempotency-Key": key},
    )
    assert created.status_code == 201, created.text
    request = created.json()
    started = await client.post(f"/api/v1/exploration-requests/{request['id']}/start")
    assert started.status_code == 202, started.text

    payload = _result_payload(request, "GOAL_REACHED", "完成")
    seeded = await seed_history_sample(
        request_id=request["id"],
        url=request["url"],
        goal=request["goal"],
        stop_reason="GOAL_REACHED",
        steps=payload["steps"],
        missing_evidence=[],
    )
    async with engine.begin() as conn:
        await conn.execute(
            text(
                "UPDATE exploration_executions SET state = 'FINISHED', ended_ms = 1760000002000 "
                "WHERE request_id = :request_id"
            ),
            {"request_id": request["id"]},
        )
    review = await client.post(
        f"/api/v1/explorations/{seeded['exploration_id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对"},
    )
    assert review.status_code == 201, review.text

    detail = await client.get(f"/api/v1/exploration-requests/{request['id']}")
    assert detail.status_code == 200, detail.text
    detail_body = detail.json()
    assert detail_body["status"] == "RESULT"
    assert detail_body["stage"] == "FINISHED"
    assert detail_body["result"]["id"] == seeded["exploration_id"]
    assert detail_body["result"]["latest_review"]["decision"] == "CONFIRMED"

    replay = await client.post(
        "/api/v1/exploration-requests",
        json=REQUEST_BODY,
        headers={"Idempotency-Key": key},
    )
    assert replay.status_code == 201, replay.text
    assert replay.json() == detail_body


async def test_same_goal_distinct_requests(client: AsyncClient) -> None:
    request_a = await _save_request(client, "same-goal-request-a")
    request_b = await _save_request(client, "same-goal-request-b")
    assert request_a["id"] != request_b["id"]
    assert request_a["url"] == request_b["url"] == REQUEST_BODY["url"]
    assert request_a["goal"] == request_b["goal"] == REQUEST_BODY["goal"]

    # 倒序存在：先有第二个请求的历史结果，第一个请求必须仍显示未收到结果。
    payload_b = _result_payload(request_b, "GOAL_REACHED", "第二个请求")
    exploration_b = await seed_history_sample(
        request_id=request_b["id"],
        url=request_b["url"],
        goal=request_b["goal"],
        stop_reason="GOAL_REACHED",
        steps=payload_b["steps"],
        missing_evidence=[],
    )
    detail_b = (await client.get(f"/api/v1/exploration-requests/{request_b['id']}")).json()
    assert detail_b["result"]["id"] == exploration_b["exploration_id"]
    assert detail_b["result"]["stop_reason"] == "GOAL_REACHED"
    detail_a = (await client.get(f"/api/v1/exploration-requests/{request_a['id']}")).json()
    assert detail_a["result"] is None

    payload_a = _result_payload(request_a, "GOAL_NOT_REACHED", "第一个请求")
    exploration_a = await seed_history_sample(
        request_id=request_a["id"],
        url=request_a["url"],
        goal=request_a["goal"],
        stop_reason="GOAL_NOT_REACHED",
        steps=payload_a["steps"],
        missing_evidence=[],
    )
    assert (await client.get(f"/api/v1/exploration-requests/{request_a['id']}")).json()["result"][
        "id"
    ] == exploration_a["exploration_id"]
    # 第一个请求的结果不能改写第二个请求已收到的结果。
    assert (await client.get(f"/api/v1/exploration-requests/{request_b['id']}")).json()["result"][
        "id"
    ] == exploration_b["exploration_id"]

    # 复核状态随结果引用区分，未收到结果的请求仍为空。
    review = await client.post(
        f"/api/v1/explorations/{exploration_b['exploration_id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对页面标题"},
    )
    assert review.status_code == 201, review.text
    reviewed_b = (await client.get(f"/api/v1/exploration-requests/{request_b['id']}")).json()
    assert reviewed_b["result"]["latest_review"]["decision"] == "CONFIRMED"
    reviewed_a = (await client.get(f"/api/v1/exploration-requests/{request_a['id']}")).json()
    assert reviewed_a["result"]["latest_review"] is None


async def test_legacy_unlinked_result(client: AsyncClient) -> None:
    saved_request = await _save_request(client, "legacy-request-001")
    legacy_body = {
        "url": saved_request["url"],
        "goal": saved_request["goal"],
        "stop_reason": "GOAL_REACHED",
        "steps": [
            {
                "source": "ui",
                "step": 1,
                "object": "systems",
                "observed_at_ms": 1760000001000,
                "facts": {"action": "open", "path": "/systems"},
                "attachment_ref": None,
                "missing_reason": None,
            }
        ],
        "missing_evidence": ["移动端截图"],
    }
    seeded = await seed_history_sample(
        url=saved_request["url"],
        goal=saved_request["goal"],
        stop_reason="GOAL_REACHED",
        steps=legacy_body["steps"],
        missing_evidence=legacy_body["missing_evidence"],
    )
    legacy_id = seeded["exploration_id"]
    assert legacy_id.startswith("exp_")

    fetched = await client.get(f"/api/v1/explorations/{legacy_id}")
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["exploration_request_id"] is None

    listed_explorations = (await client.get("/api/v1/explorations")).json()
    assert listed_explorations["total"] == 1
    assert listed_explorations["items"][0]["exploration_request_id"] is None

    # 无编号记录仍可正常复核。
    review = await client.post(
        f"/api/v1/explorations/{legacy_id}/reviews",
        json={"decision": "NEEDS_EVIDENCE", "reason": "需要补充移动端截图"},
    )
    assert review.status_code == 201, review.text
    reviewed = (await client.get(f"/api/v1/explorations/{legacy_id}")).json()
    assert [item["reason"] for item in reviewed["reviews"]] == ["需要补充移动端截图"]

    # 即使网址与目标相同，无编号记录也不会被归到已保存请求名下。
    detail = (await client.get(f"/api/v1/exploration-requests/{saved_request['id']}")).json()
    assert detail["result"] is None
    listed_requests = (await client.get("/api/v1/exploration-requests")).json()
    assert listed_requests["total"] == 1
    assert listed_requests["items"][0]["id"] == saved_request["id"]
    assert listed_requests["items"][0]["result"] is None
    assert (await client.get("/api/v1/explorations")).json()["total"] == 1


async def test_legacy_exploration_row_remains_readable(client: AsyncClient) -> None:
    steps = [
        {
            "source": "ui",
            "step": 1,
            "object": "systems",
            "observed_at_ms": 1760000001000,
            "facts": {"action": "open", "path": "/systems"},
            "attachment_ref": None,
            "missing_reason": None,
        }
    ]
    # 升级前保存的行：请求哈希来自未排除空值的 model_dump 结果，列仍保留并可查询。
    async with engine.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO explorations (id, url, goal, stop_reason, steps, "
                "missing_evidence, exploration_request_id, request_key, request_sha, created_ms) "
                "VALUES (:id, :url, :goal, :stop_reason, CAST(:steps AS jsonb), "
                "CAST(:missing AS jsonb), NULL, :key, :sha, :created_ms)"
            ),
            {
                "id": "exp_preupgrade001",
                "url": "https://example.org/systems",
                "goal": "找到系统列表入口",
                "stop_reason": "GOAL_REACHED",
                "steps": json.dumps(steps, ensure_ascii=False),
                "missing": json.dumps(["移动端截图"], ensure_ascii=False),
                "key": "legacy-pre-upgrade-001",
                "sha": "342245128ccb7b914b3fb9ce47c6cbd907c68da675d2ded578da26a5dfd37349",
                "created_ms": 1760000000000,
            },
        )

    fetched = await client.get("/api/v1/explorations/exp_preupgrade001")
    assert fetched.status_code == 200, fetched.text
    assert fetched.json()["steps"] == steps
    assert fetched.json()["missing_evidence"] == ["移动端截图"]
    listed = (await client.get("/api/v1/explorations")).json()
    assert [item["id"] for item in listed["items"]] == ["exp_preupgrade001"]


async def test_request_validation(client: AsyncClient) -> None:
    async def post(body: dict[str, Any], key: str):
        return await client.post(
            "/api/v1/exploration-requests",
            json=body,
            headers={"Idempotency-Key": key},
        )

    credential_url = await post(
        {**REQUEST_BODY, "url": "https://user:secret@example.org/systems"},
        "invalid-credential-url",
    )
    assert credential_url.status_code == 422, credential_url.text
    assert credential_url.json()["field"] == "url"

    bad_scheme = await post({**REQUEST_BODY, "url": "javascript:alert(1)"}, "invalid-scheme-url")
    assert bad_scheme.status_code == 422, bad_scheme.text
    assert bad_scheme.json()["field"] == "url"

    for index, url in enumerate(["http://example.org:99999/x", "http://:80/x"]):
        malformed = await post({**REQUEST_BODY, "url": url}, f"malformed-url-{index}")
        assert malformed.status_code == 422, malformed.text
        assert malformed.json()["field"] == "url"

    blank_goal = await post({**REQUEST_BODY, "goal": "   "}, "invalid-blank-goal")
    assert blank_goal.status_code == 422, blank_goal.text
    assert blank_goal.json()["field"] == "goal"

    no_origins = await post({**REQUEST_BODY, "authorized_origins": []}, "invalid-no-origins")
    assert no_origins.status_code == 422, no_origins.text
    assert no_origins.json()["field"] == "authorized_origins"

    unrelated_origin = await post(
        {**REQUEST_BODY, "authorized_origins": ["https://other.example.org"]},
        "invalid-unrelated-origin",
    )
    assert unrelated_origin.status_code == 422, unrelated_origin.text
    assert unrelated_origin.json()["field"] == "authorized_origins"

    origin_with_path = await post(
        {**REQUEST_BODY, "authorized_origins": ["https://example.org/systems"]},
        "invalid-origin-path",
    )
    assert origin_with_path.status_code == 422, origin_with_path.text
    assert origin_with_path.json()["field"] == "authorized_origins"

    for field, budget in (
        ("budget.max_steps", {**REQUEST_BODY["budget"], "max_steps": 0}),
        ("budget.max_model_calls", {**REQUEST_BODY["budget"], "max_model_calls": -1}),
        ("budget.max_duration_ms", {**REQUEST_BODY["budget"], "max_duration_ms": 0}),
    ):
        res = await post({**REQUEST_BODY, "budget": budget}, f"invalid-{field}")
        assert res.status_code == 422, res.text
        assert res.json()["field"] == field

    extra = await post({**REQUEST_BODY, "unexpected": True}, "invalid-extra-field")
    assert extra.status_code == 422, extra.text

    # 所有被拒绝的保存都不应留下记录，输入值由调用方保留。
    listed = (await client.get("/api/v1/exploration-requests")).json()
    assert listed["total"] == 0


async def test_request_listing_pagination(client: AsyncClient) -> None:
    import asyncio

    first = await _save_request(client, "list-request-001")
    await asyncio.sleep(0.01)
    second = await _save_request(client, "list-request-002")
    await asyncio.sleep(0.01)
    third_res = await client.post(
        "/api/v1/exploration-requests",
        json={**REQUEST_BODY, "goal": "第三个目标"},
        headers={"Idempotency-Key": "list-request-003"},
    )
    assert third_res.status_code == 201, third_res.text
    third = third_res.json()

    second_result = await seed_history_sample(
        request_id=second["id"],
        url=second["url"],
        goal=second["goal"],
        stop_reason="GOAL_REACHED",
        steps=_result_payload(second, "GOAL_REACHED", "列表结果")["steps"],
        missing_evidence=[],
    )

    page_one = (await client.get("/api/v1/exploration-requests?limit=2")).json()
    assert page_one["total"] == 3
    assert [item["id"] for item in page_one["items"]] == [third["id"], second["id"]]
    assert page_one["items"][0]["result"] is None
    assert page_one["items"][1]["result"]["id"] == second_result["exploration_id"]

    page_two = (await client.get("/api/v1/exploration-requests?limit=2&offset=2")).json()
    assert page_two["total"] == 3
    assert [item["id"] for item in page_two["items"]] == [first["id"]]
    assert page_two["items"][0]["result"] is None


async def test_unlinked_filter_before_pagination(client: AsyncClient) -> None:
    request_a = await _save_request(client, "unlinked-filter-a")
    request_b = await _save_request(client, "unlinked-filter-b")
    steps = _result_payload(request_a, "GOAL_REACHED", "列表筛选")["steps"]
    linked_new = await seed_history_sample(
        request_id=request_a["id"],
        url=request_a["url"],
        goal=request_a["goal"],
        stop_reason="GOAL_REACHED",
        steps=steps,
        missing_evidence=[],
        created_ms=6000,
    )
    unlinked_new = await seed_history_sample(
        url="https://legacy.example/one",
        goal="旧记录一",
        stop_reason="GOAL_REACHED",
        steps=steps,
        missing_evidence=[],
        created_ms=5000,
    )
    linked_old = await seed_history_sample(
        request_id=request_b["id"],
        url=request_b["url"],
        goal=request_b["goal"],
        stop_reason="GOAL_NOT_REACHED",
        steps=steps,
        missing_evidence=[],
        created_ms=4500,
    )
    unlinked_mid = await seed_history_sample(
        url="https://legacy.example/two",
        goal="旧记录二",
        stop_reason="GOAL_NOT_REACHED",
        steps=steps,
        missing_evidence=[],
        created_ms=4000,
    )
    unlinked_old = await seed_history_sample(
        url="https://legacy.example/three",
        goal="旧记录三",
        stop_reason="GOAL_REACHED",
        steps=steps,
        missing_evidence=[],
        created_ms=3000,
    )

    # 未筛选时返回全部结果，新旧记录交错。
    page_all = (await client.get("/api/v1/explorations?limit=2")).json()
    assert page_all["total"] == 5
    assert [item["id"] for item in page_all["items"]] == [
        linked_new["exploration_id"],
        unlinked_new["exploration_id"],
    ]

    # 历史筛选仅保留未关联请求的记录，且分页总数按过滤后的集合计算。
    page_one = (await client.get("/api/v1/explorations?unlinked=true&limit=2")).json()
    assert page_one["total"] == 3
    assert [item["id"] for item in page_one["items"]] == [
        unlinked_new["exploration_id"],
        unlinked_mid["exploration_id"],
    ]
    assert all(item["exploration_request_id"] is None for item in page_one["items"])

    page_two = (await client.get("/api/v1/explorations?unlinked=true&limit=2&offset=2")).json()
    assert page_two["total"] == 3
    assert [item["id"] for item in page_two["items"]] == [unlinked_old["exploration_id"]]

    # 默认列表与显式 false 均不丢记录，已关联记录仍可直接查询。
    unfiltered = (await client.get("/api/v1/explorations?unlinked=false&limit=10")).json()
    assert unfiltered["total"] == 5
    linked_ids = {item["id"] for item in unfiltered["items"]}
    assert {
        linked_new["exploration_id"],
        linked_old["exploration_id"],
    }.issubset(linked_ids)


async def test_external_exploration_post_removed(client: AsyncClient) -> None:
    saved_request = await _save_request(client, "external-post-removed")
    payload = _result_payload(saved_request, "GOAL_REACHED", "旧外部写入")

    submitted = await client.post("/api/v1/explorations", json=payload)

    assert submitted.status_code == 405, submitted.text
    assert (await client.get("/api/v1/explorations")).json()["total"] == 0
    detail = (await client.get(f"/api/v1/exploration-requests/{saved_request['id']}")).json()
    assert detail["status"] == "SAVED"
    assert detail["result"] is None


async def test_server_default_budget_and_legacy_semantics(client: AsyncClient) -> None:
    created = await client.post(
        "/api/v1/exploration-requests",
        json={
            "url": REQUEST_BODY["url"],
            "goal": REQUEST_BODY["goal"],
            "authorized_origins": REQUEST_BODY["authorized_origins"],
        },
        headers={"Idempotency-Key": "default-budget-001"},
    )
    assert created.status_code == 201, created.text
    assert created.json()["budget"] == {
        "max_steps": 20,
        "max_model_calls": 24,
        "max_duration_ms": 270_000,
        "max_auto_duration_ms": 150_000,
    }
    legacy = await _save_request(client, "legacy-budget-001")
    assert legacy["budget"] == REQUEST_BODY["budget"]
    assert "max_auto_duration_ms" not in legacy["budget"]
    invalid = await client.post(
        "/api/v1/exploration-requests",
        json={
            **REQUEST_BODY,
            "budget": {
                **REQUEST_BODY["budget"],
                "max_duration_ms": 10_000,
                "max_auto_duration_ms": 20_000,
            },
        },
        headers={"Idempotency-Key": "invalid-auto-budget-001"},
    )
    assert invalid.status_code == 422, invalid.text
