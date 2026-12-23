"""Isolated history sample loading and preserved history/review/replay contracts."""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest
from history_samples import (
    load_test_site_record,
    require_isolated_database,
    seed_history_request,
    seed_history_sample,
)
from httpx import AsyncClient
from sqlalchemy import text

from test_lens.config import settings
from test_lens.shared.db import engine
from test_lens.shared.schemas import ID_PATTERN

BACKEND_DIR = Path(__file__).resolve().parent.parent


def _replay_content() -> dict[str, Any]:
    return {
        "suiteId": "history-replay",
        "name": "历史回放健康检查",
        "goal": "展开健康检查并核对 Redis 状态",
        "caseId": "health",
        "caseName": "只读回放",
        "binding": "steps",
        "rows": [{"id": "sample-1", "fields": []}],
        "sources": [],
        "steps": [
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
        ],
        "checks": [
            {
                "id": "redis_text",
                "actual": "facts.status.text",
                "op": "eq",
                "expectedMode": "literal",
                "expectedLiteral": "正常",
                "expectedType": "text",
                "expectedRowKey": "",
                "block": True,
            }
        ],
    }


async def _create_draft(
    client: AsyncClient, source: dict[str, str], target_suite_id: str
) -> dict[str, Any]:
    res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": target_suite_id,
            "base_version": 0,
            "source": source,
            "content": _replay_content(),
        },
    )
    assert res.status_code == 201, res.text
    return res.json()


def test_history_samples_refuse_non_isolated_database() -> None:
    with pytest.raises(ValueError, match="隔离"):
        require_isolated_database(
            "postgresql+asyncpg://test_lens:test_lens@localhost:5433/test_lens"
        )
    with pytest.raises(ValueError, match="隔离"):
        require_isolated_database("postgresql+asyncpg://u:p@localhost:5433/production")
    assert require_isolated_database(settings.database_url) == "test_lens_test"
    assert (
        require_isolated_database(
            "postgresql+asyncpg://u:p@localhost:5433/test_lens_verify_42_abcdef"
        )
        == "test_lens_verify_42_abcdef"
    )


async def test_seed_refuses_business_database_before_connecting(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    # 指向不可达端口；若尝试连接会报连接错误，而不是装载前的隔离校验错误。
    monkeypatch.setattr(
        settings,
        "database_url",
        "postgresql+asyncpg://test_lens:test_lens@127.0.0.1:1/test_lens",
    )
    with pytest.raises(ValueError, match="隔离"):
        await seed_history_sample()


def test_history_sample_cli_refuses_business_database_without_connecting() -> None:
    result = subprocess.run(
        [sys.executable, str(BACKEND_DIR / "tests" / "history_samples.py")],
        cwd=BACKEND_DIR,
        env={
            **os.environ,
            "DATABASE_URL": "postgresql+asyncpg://test_lens:test_lens@127.0.0.1:1/test_lens",
            "REDIS_URL": "redis://127.0.0.1:1/15",
        },
        input="{}",
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode != 0
    assert "拒绝向非隔离数据库装载历史样本" in result.stderr


async def test_preseeded_same_goal_requests_complete_out_of_order(client: AsyncClient) -> None:
    record = load_test_site_record()
    request_a = await seed_history_request(
        request_id="req_history_order_a",
        url=record["url"],
        goal=record["goal"],
        target_id="site-history",
        owner_user_id="usr_tester",
    )
    request_b = await seed_history_request(
        request_id="req_history_order_b",
        url=record["url"],
        goal=record["goal"],
        target_id="site-history",
        owner_user_id="usr_tester",
    )
    assert request_a == "req_history_order_a"
    assert request_b == "req_history_order_b"

    result_b = await seed_history_sample(
        exploration_id="exp_history_order_b",
        request_id=request_b,
    )
    got_b = await client.get(f"/api/v1/exploration-requests/{request_b}")
    assert got_b.status_code == 200, got_b.text
    detail_b = got_b.json()
    assert detail_b["url"] == record["url"]
    assert detail_b["goal"] == record["goal"]
    assert detail_b["target_id"] == "site-history"
    assert detail_b["status"] == "RESULT"
    assert detail_b["execution"] is None
    assert detail_b["result"]["id"] == result_b["exploration_id"]
    assert detail_b["result"]["stop_reason"] == record["stop_reason"]
    assert detail_b["result"]["latest_review"] is None

    detail_a = (await client.get(f"/api/v1/exploration-requests/{request_a}")).json()
    assert detail_a["status"] == "SAVED"
    assert detail_a["execution"] is None
    assert detail_a["result"] is None

    result_a = await seed_history_sample(
        exploration_id="exp_history_order_a",
        request_id=request_a,
        stop_reason="GOAL_NOT_REACHED",
    )
    got_a = (await client.get(f"/api/v1/exploration-requests/{request_a}")).json()
    assert got_a["result"]["id"] == result_a["exploration_id"]
    assert got_a["result"]["stop_reason"] == "GOAL_NOT_REACHED"
    got_b_again = (await client.get(f"/api/v1/exploration-requests/{request_b}")).json()
    assert got_b_again["result"]["id"] == result_b["exploration_id"]
    assert got_b_again["result"]["stop_reason"] == record["stop_reason"]

    listed = (await client.get("/api/v1/exploration-requests")).json()
    assert listed["total"] == 2
    by_id = {item["id"]: item for item in listed["items"]}
    assert by_id[request_a]["result"]["id"] == result_a["exploration_id"]
    assert by_id[request_b]["result"]["id"] == result_b["exploration_id"]
    assert by_id[request_a]["execution"] is None
    assert by_id[request_b]["execution"] is None


async def test_preseeded_unlinked_missing_evidence_review_and_publish(
    client: AsyncClient,
) -> None:
    record = load_test_site_record()
    steps = [
        record["steps"][0],
        {**record["steps"][4], "missing_reason": "截图不可用"},
    ]
    sample = await seed_history_sample(
        exploration_id="exp_history_unlinked",
        steps=steps,
        missing_evidence=["移动端截图"],
        owner_user_id="usr_tester",
    )
    assert sample["request_id"] is None
    assert sample["review_ids"] == []
    assert re.fullmatch(ID_PATTERN, sample["exploration_id"])

    fetched = (await client.get(f"/api/v1/explorations/{sample['exploration_id']}")).json()
    assert fetched["exploration_request_id"] is None
    assert fetched["url"] == record["url"]
    assert fetched["goal"] == record["goal"]
    assert fetched["stop_reason"] == record["stop_reason"]
    assert fetched["sources"] == ["ui"]
    assert fetched["missing_evidence"] == ["移动端截图"]
    assert [step["missing_reason"] for step in fetched["steps"]] == [None, "截图不可用"]
    assert fetched["safe_actions"] == []
    assert fetched["reviews"] == []

    listed = (await client.get("/api/v1/explorations")).json()
    assert listed["total"] == 1
    item = listed["items"][0]
    assert item["exploration_request_id"] is None
    assert item["steps_count"] == 2
    assert item["missing_evidence_count"] == 2
    assert item["latest_review"] is None

    needs = await client.post(
        f"/api/v1/explorations/{sample['exploration_id']}/reviews",
        json={"decision": "NEEDS_EVIDENCE", "reason": "需要补充移动端截图"},
        headers={"Idempotency-Key": "history-unlinked-needs-01"},
    )
    assert needs.status_code == 201, needs.text
    after_needs = (await client.get(f"/api/v1/explorations/{sample['exploration_id']}")).json()
    assert after_needs["safe_actions"] == []
    assert [review["decision"] for review in after_needs["reviews"]] == ["NEEDS_EVIDENCE"]

    confirmed = await client.post(
        f"/api/v1/explorations/{sample['exploration_id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "已核对缺证说明"},
        headers={"Idempotency-Key": "history-unlinked-confirm-01"},
    )
    assert confirmed.status_code == 201, confirmed.text
    review = confirmed.json()
    after_confirm = (await client.get(f"/api/v1/explorations/{sample['exploration_id']}")).json()
    actions = after_confirm["safe_actions"]
    assert {"step": 1, "action": "open", "path": "/selftest", "locator": None} in actions
    assert any(
        action["action"] == "click"
        and action["locator"]["role"] == "button"
        and action["locator"]["name"] == "展开"
        for action in actions
    )

    source = {"exploration_id": sample["exploration_id"], "review_id": review["id"]}
    draft = await _create_draft(client, source, "history-replay")
    assert draft["source"] == source
    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "history-unlinked-publish-01"},
    )
    assert published.status_code == 201, published.text
    assert published.json() == {"id": "history-replay", "version": 1}
    version = (await client.get("/api/v1/suites/history-replay/versions/1")).json()
    assert version["source"] == source
    assert version["spec"]["execution_binding"] == "steps"
    original = (await client.get(f"/api/v1/explorations/{sample['exploration_id']}")).json()
    assert original["steps"] == after_confirm["steps"]
    assert original["missing_evidence"] == ["移动端截图"]
    assert [item["decision"] for item in original["reviews"]] == ["NEEDS_EVIDENCE", "CONFIRMED"]


async def test_preseeded_old_review_invalidates_draft_publish(client: AsyncClient) -> None:
    record = load_test_site_record()
    sample = await seed_history_sample(
        exploration_id="exp_history_stale",
        request_id="req_history_stale",
        create_request=True,
        target_id="site-history",
        owner_user_id="usr_tester",
        reviews=[
            {
                "id": "rev_history_stale_confirm",
                "decision": "CONFIRMED",
                "reason": "初次确认版本数",
            }
        ],
    )
    assert sample["request_id"] == "req_history_stale"
    old_source = {
        "exploration_id": sample["exploration_id"],
        "review_id": sample["review_ids"][0],
    }
    draft = await _create_draft(client, old_source, "history-stale")

    rejected = await client.post(
        f"/api/v1/explorations/{sample['exploration_id']}/reviews",
        json={"decision": "REJECTED", "reason": "先补充证据"},
        headers={"Idempotency-Key": "history-stale-reject-01"},
    )
    assert rejected.status_code == 201, rejected.text
    stale = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "history-stale-publish-01"},
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["code"] == "REVIEW_NOT_CONFIRMED"
    assert stale.json()["field"] == "source.review_id"
    assert (await client.get("/api/v1/suites/history-stale")).status_code == 404
    assert (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()["published"] is None

    confirmed = await client.post(
        f"/api/v1/explorations/{sample['exploration_id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "重新确认版本数"},
        headers={"Idempotency-Key": "history-stale-confirm-02"},
    )
    assert confirmed.status_code == 201, confirmed.text
    new_source = {
        "exploration_id": sample["exploration_id"],
        "review_id": confirmed.json()["id"],
    }
    still_stale = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "history-stale-publish-02"},
    )
    assert still_stale.status_code == 409, still_stale.text
    assert still_stale.json()["code"] == "REVIEW_NOT_CONFIRMED"

    resourced = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "history-stale",
            "base_version": 0,
            "source": new_source,
            "content": _replay_content(),
        },
    )
    assert resourced.status_code == 200, resourced.text
    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "history-stale-publish-03"},
    )
    assert published.status_code == 201, published.text
    assert published.json() == {"id": "history-stale", "version": 1}
    version = (await client.get("/api/v1/suites/history-stale/versions/1")).json()
    assert version["source"] == new_source
    original = (await client.get(f"/api/v1/explorations/{sample['exploration_id']}")).json()
    assert original["goal"] == record["goal"]
    assert original["steps"] and original["steps"][0]["facts"]["action"] == "open"
    assert [item["decision"] for item in original["reviews"]] == [
        "CONFIRMED",
        "REJECTED",
        "CONFIRMED",
    ]


async def test_deployment_config_is_isolated_and_site_validation_stays(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    assert settings.browser_targets == "[]"
    assert settings.hosted_browser_enabled is False
    assert settings.exploration_model_base_url == ""
    assert settings.exploration_model_api_key == ""

    monkeypatch.setattr(
        settings,
        "browser_targets",
        json.dumps(
            [
                {
                    "id": "site-history",
                    "name": "历史站点",
                    "entry_url": "https://example.org/",
                    "allowed_origins": ["https://example.org"],
                    "login_mode": "none",
                }
            ]
        ),
    )
    body = {
        "url": "https://example.org/systems",
        "goal": "找到系统列表入口",
        "authorized_origins": ["https://example.org"],
        "budget": {"max_steps": 6, "max_model_calls": 4, "max_duration_ms": 60_000},
    }
    allowed = await client.post(
        "/api/v1/exploration-requests",
        json=body,
        headers={"Idempotency-Key": "isolated-config-allowed-01"},
    )
    assert allowed.status_code == 201, allowed.text
    assert allowed.json()["target_id"] == "site-history"

    rejected = await client.post(
        "/api/v1/exploration-requests",
        json={
            **body,
            "url": "https://other.example.org/systems",
            "authorized_origins": ["https://other.example.org"],
        },
        headers={"Idempotency-Key": "isolated-config-rejected-01"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "TARGET_NOT_CONFIGURED"


async def test_history_sample_cli_loads_into_test_database(client: AsyncClient) -> None:
    spec = {
        "create_request": True,
        "request_id": "req_history_cli",
        "exploration_id": "exp_history_cli",
        "target_id": "site-history",
        "owner_user_id": "usr_tester",
        "missing_evidence": ["命令行样本缺证"],
        "reviews": [{"id": "rev_history_cli", "decision": "CONFIRMED", "reason": "命令行确认"}],
    }
    result = subprocess.run(
        [
            sys.executable,
            str(BACKEND_DIR / "tests" / "history_samples.py"),
            "--json",
            json.dumps(spec),
        ],
        cwd=BACKEND_DIR,
        env={
            **os.environ,
            "DATABASE_URL": settings.database_url,
            "REDIS_URL": settings.redis_url,
        },
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert result.returncode == 0, result.stderr
    loaded = json.loads(result.stdout)
    assert loaded == {
        "request_id": "req_history_cli",
        "exploration_id": "exp_history_cli",
        "review_ids": ["rev_history_cli"],
    }
    request = (await client.get("/api/v1/exploration-requests/req_history_cli")).json()
    assert request["result"]["id"] == "exp_history_cli"
    assert request["result"]["latest_review"]["id"] == "rev_history_cli"
    exploration = (await client.get("/api/v1/explorations/exp_history_cli")).json()
    assert exploration["missing_evidence"] == ["命令行样本缺证"]
    assert exploration["safe_actions"]
    # 历史样本不会生成托管执行记录。
    async with engine.connect() as conn:
        executions = await conn.scalar(
            text("SELECT count(*) FROM exploration_executions WHERE request_id = :id"),
            {"id": "req_history_cli"},
        )
    assert executions == 0
