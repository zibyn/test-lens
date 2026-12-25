"""Reviewed read-only exploration replay: steps drafts, runtime and retest."""

from __future__ import annotations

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
from conftest import (
    create_build,
    create_system,
    save_suite,
    seed_browser_targets,
)
from history_samples import seed_history_sample
from httpx import AsyncClient

from test_lens.config import settings
from test_lens.execution.worker import drain_run


def _exploration_steps() -> list[dict[str, Any]]:
    return [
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


async def _create_exploration() -> dict[str, Any]:
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/selftest",
        goal="展开健康检查并核对 Redis 状态",
        stop_reason="GOAL_REACHED",
        steps=_exploration_steps(),
        missing_evidence=[],
    )
    return {"id": seeded["exploration_id"]}


async def _review(
    client: AsyncClient,
    exploration_id: str,
    decision: str,
    key: str,
) -> dict[str, Any]:
    res = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": decision, "reason": "核对只读路径"},
        headers={"Idempotency-Key": key},
    )
    assert res.status_code == 201, res.text
    return res.json()


def _replay_content(**overrides: Any) -> dict[str, Any]:
    content: dict[str, Any] = {
        "suiteId": "replay-health",
        "name": "回放健康检查",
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
    content.update(overrides)
    return content


async def test_only_confirmed_steps_publish(client: AsyncClient) -> None:
    exploration = await _create_exploration()
    rejected = await _review(client, exploration["id"], "REJECTED", "replay-reject-01")
    rejected_source = {"exploration_id": exploration["id"], "review_id": rejected["id"]}
    denied = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-health",
            "base_version": 0,
            "source": rejected_source,
            "content": _replay_content(),
        },
    )
    assert denied.status_code == 409, denied.text
    assert denied.json()["code"] == "REVIEW_NOT_CONFIRMED"

    needs = await _review(client, exploration["id"], "NEEDS_EVIDENCE", "replay-needs-01")
    needs_source = {"exploration_id": exploration["id"], "review_id": needs["id"]}
    denied_needs = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-health",
            "base_version": 0,
            "source": needs_source,
            "content": _replay_content(),
        },
    )
    assert denied_needs.status_code == 409, denied_needs.text
    assert denied_needs.json()["code"] == "REVIEW_NOT_CONFIRMED"

    # Existing external-fact discovery drafts keep their original save behavior.
    external = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "external-still",
            "base_version": 0,
            "source": rejected_source,
            "content": {
                "suiteId": "external-still",
                "name": "",
                "goal": "",
                "caseId": "",
                "caseName": "",
                "binding": "",
                "rows": [],
                "sources": [],
                "checks": [],
            },
        },
    )
    assert external.status_code == 201, external.text

    confirmed = await _review(client, exploration["id"], "CONFIRMED", "replay-confirm-01")
    source = {"exploration_id": exploration["id"], "review_id": confirmed["id"]}
    created_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-health",
            "base_version": 0,
            "source": source,
            "content": _replay_content(),
        },
    )
    assert created_res.status_code == 201, created_res.text
    created = created_res.json()
    assert created["kind"] == "discovery"
    assert created["source"] == source
    assert created["content"]["binding"] == "steps"
    assert created["content"]["steps"][1]["name"] == "展开"

    # Incomplete replay drafts save, refresh and can be completed before publish.
    incomplete = _replay_content(
        steps=[
            {
                "id": "open",
                "action": "open",
                "path": "/selftest",
                "locatorMode": "",
                "role": "",
                "name": "",
                "testid": "",
                "observedText": "",
            }
        ],
        checks=[],
    )
    updated = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "replay-health",
            "base_version": 0,
            "source": source,
            "content": incomplete,
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["revision"] == 2
    restored = (await client.get(f"/api/v1/suite-drafts/{created['id']}")).json()
    assert restored["content"]["steps"] == incomplete["steps"]

    completed = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 2,
            "target_suite_id": "replay-health",
            "base_version": 0,
            "source": source,
            "content": _replay_content(),
        },
    )
    assert completed.status_code == 200, completed.text
    published = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 3, "expected_version": 0},
        headers={"Idempotency-Key": "replay-publish-01"},
    )
    assert published.status_code == 201, published.text
    assert published.json() == {"id": "replay-health", "version": 1}
    replayed = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 3, "expected_version": 0},
        headers={"Idempotency-Key": "replay-publish-01"},
    )
    assert replayed.status_code == 201, replayed.text
    assert replayed.json() == published.json()

    version = (await client.get("/api/v1/suites/replay-health/versions/1")).json()
    assert version["source"] == source
    spec = version["spec"]
    assert spec["execution_binding"] == "steps"
    assert spec["name"] == "回放健康检查"
    case = spec["cases"][0]
    assert case["id"] == "health"
    assert "sources" not in case
    assert case["rows"] == [{"id": "sample-1", "values": {}}]
    assert case["steps"] == [
        {
            "id": "open",
            "uses": "browser.open@1",
            "role": "reader",
            "args": {"path": "/selftest"},
            "timeout_ms": 30000,
        },
        {
            "id": "expand",
            "uses": "browser.click@1",
            "role": "reader",
            "args": {"role": "button", "name": "展开"},
            "timeout_ms": 15000,
        },
        {
            "id": "status",
            "uses": "browser.read@1",
            "role": "reader",
            "args": {"testid": "health-redis-status"},
            "timeout_ms": 15000,
        },
    ]
    assert case["checks"] == [
        {
            "id": "redis_text",
            "actual": "facts.status.text",
            "op": "eq",
            "expected": "正常",
            "block": True,
        }
    ]
    original = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    assert [item["decision"] for item in original["reviews"]] == [
        "REJECTED",
        "NEEDS_EVIDENCE",
        "CONFIRMED",
    ]
    assert original["safe_actions"][0]["action"] == "open"


async def test_stale_steps_draft_rejected_after_review_change(client: AsyncClient) -> None:
    exploration = await _create_exploration()
    confirm1 = await _review(client, exploration["id"], "CONFIRMED", "replay-stale-confirm-01")
    source1 = {"exploration_id": exploration["id"], "review_id": confirm1["id"]}
    created_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-stale",
            "base_version": 0,
            "source": source1,
            "content": _replay_content(),
        },
    )
    assert created_res.status_code == 201, created_res.text
    created = created_res.json()
    revised = await _review(client, exploration["id"], "NEEDS_EVIDENCE", "replay-stale-needs-01")
    stale_publish = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-stale-publish-01"},
    )
    assert stale_publish.status_code == 409, stale_publish.text
    assert stale_publish.json()["code"] == "REVIEW_NOT_CONFIRMED"
    assert stale_publish.json()["field"] == "source.review_id"
    assert (await client.get("/api/v1/suites/replay-stale")).status_code == 404
    stale_update = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "replay-stale",
            "base_version": 0,
            "source": source1,
            "content": _replay_content(name="旧来源草稿"),
        },
    )
    assert stale_update.status_code == 409, stale_update.text
    assert stale_update.json()["code"] == "REVIEW_NOT_CONFIRMED"

    confirm2 = await _review(client, exploration["id"], "CONFIRMED", "replay-stale-confirm-02")
    still_stale = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-stale-publish-02"},
    )
    assert still_stale.status_code == 409, still_stale.text
    assert still_stale.json()["code"] == "REVIEW_NOT_CONFIRMED"
    assert revised["id"] != confirm2["id"]
    source2 = {"exploration_id": exploration["id"], "review_id": confirm2["id"]}
    updated = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "replay-stale",
            "base_version": 0,
            "source": source2,
            "content": _replay_content(),
        },
    )
    assert updated.status_code == 200, updated.text
    published = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "replay-stale-publish-03"},
    )
    assert published.status_code == 201, published.text
    version = (await client.get("/api/v1/suites/replay-stale/versions/1")).json()
    assert version["source"] == source2


async def test_manual_gap_excluded_from_replay(client: AsyncClient) -> None:
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/selftest",
        goal="展开健康检查并核对 Redis 状态",
        stop_reason="GOAL_REACHED",
        missing_evidence=[],
        steps=[
            *_exploration_steps(),
            {
                "source": "manual",
                "step": 4,
                "object": "/selftest",
                "observed_at_ms": 1760000000003,
                "facts": {
                    "action": "manual_intervention",
                    "started_ms": 1760000000100,
                    "ended_ms": 1760000000200,
                    "duration_ms": 100,
                    "result": "handed_back",
                    "control_used": True,
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "agent",
                "step": 5,
                "object": "/selftest",
                "observed_at_ms": 1760000000004,
                "facts": {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "Redis 状态正常",
                    "goal_basis": "读取到 Redis 正常",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
        ],
    )
    exploration_id = seeded["exploration_id"]
    review = await _review(client, exploration_id, "CONFIRMED", "replay-manual-gap-confirm-01")
    reviewed = (await client.get(f"/api/v1/explorations/{exploration_id}")).json()
    assert [action["step"] for action in reviewed["safe_actions"]] == [1, 2, 3]
    assert all(action["action"] != "manual_intervention" for action in reviewed["safe_actions"])
    report = reviewed["report"]
    assert report["manual_interventions"] == [
        {
            "step": 4,
            "started_ms": 1760000000100,
            "ended_ms": 1760000000200,
            "duration_ms": 100,
            "result": "handed_back",
            "control_used": True,
            "direction": None,
        }
    ]
    assert [gap["step"] for gap in report["replay_gaps"]] == [4]
    assert "补充" in report["replay_gaps"][0]["reason"]
    assert "片段" in report["replay_gaps"][0]["reason"]
    assert report["latest_review_id"] == review["id"]
    assert report["review_status"] == "CONFIRMED"
    source = {"exploration_id": exploration_id, "review_id": review["id"]}
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-manual-gap",
            "base_version": 0,
            "source": source,
            "content": _replay_content(),
        },
    )
    assert created.status_code == 201, created.text


async def test_replay_requires_confirmed_expected_value(client: AsyncClient) -> None:
    exploration = await _create_exploration()
    review = await _review(client, exploration["id"], "CONFIRMED", "replay-expected-confirm-01")
    source = {"exploration_id": exploration["id"], "review_id": review["id"]}

    checked = _replay_content()
    checked["checks"][0]["expectedLiteral"] = ""
    unchecked = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-expected",
            "base_version": 0,
            "source": source,
            "content": checked,
        },
    )
    assert unchecked.status_code == 201, unchecked.text
    draft = unchecked.json()
    assert draft["content"]["steps"][2]["observedText"] == "正常"
    rejected = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-expected-publish-01"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"
    assert rejected.json()["field"] == "content.checks"
    assert "第 1 项检查项" in rejected.json()["message"]
    assert "观察值" in rejected.json()["message"]
    assert (await client.get("/api/v1/suites/replay-expected")).status_code == 404
    assert (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()["published"] is None

    # An observed value alone is never used as the independent expectation.
    blank = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-observed",
            "base_version": 0,
            "source": source,
            "content": _replay_content(
                checks=[
                    {
                        "id": "redis_text",
                        "actual": "facts.status.text",
                        "op": "eq",
                        "expectedMode": "observed",
                        "expectedLiteral": "",
                        "expectedType": "text",
                        "expectedRowKey": "",
                        "block": True,
                    }
                ]
            ),
        },
    )
    assert blank.status_code == 422, blank.text

    # Row-based expectations require a non-empty independent value for every row.
    row_checked = _replay_content(
        rows=[
            {"id": "row-1", "fields": [{"key": "expected", "type": "text", "value": "正常"}]},
            {"id": "row-2", "fields": [{"key": "expected", "type": "text", "value": ""}]},
        ],
        checks=[
            {
                "id": "redis_text",
                "actual": "facts.status.text",
                "op": "eq",
                "expectedMode": "row",
                "expectedLiteral": "",
                "expectedType": "text",
                "expectedRowKey": "expected",
                "block": True,
            }
        ],
    )
    row_draft_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-row-expected",
            "base_version": 0,
            "source": source,
            "content": row_checked,
        },
    )
    assert row_draft_res.status_code == 201, row_draft_res.text
    row_rejected = await client.post(
        f"/api/v1/suite-drafts/{row_draft_res.json()['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-row-publish-01"},
    )
    assert row_rejected.status_code == 422, row_rejected.text
    assert row_rejected.json()["code"] == "VALIDATION_ERROR"
    assert row_rejected.json()["field"] == "content.rows"
    assert "第 2 行" in row_rejected.json()["message"]
    assert "缺少独立期望值" in row_rejected.json()["message"]

    # Confirming a literal expectation publishes exactly that independent value.
    confirmed_draft = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "replay-expected",
            "base_version": 0,
            "source": source,
            "content": _replay_content(),
        },
    )
    assert confirmed_draft.status_code == 200, confirmed_draft.text
    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "replay-expected-publish-02"},
    )
    assert published.status_code == 201, published.text
    version = (await client.get("/api/v1/suites/replay-expected/versions/1")).json()
    check = version["spec"]["cases"][0]["checks"][0]
    assert check["expected"] == "正常"
    assert "observedText" not in version["spec"]["cases"][0]["steps"][2]


async def test_replay_locator_variants(client: AsyncClient) -> None:
    exploration = await _create_exploration()
    review = await _review(client, exploration["id"], "CONFIRMED", "replay-variants-confirm-01")
    source = {"exploration_id": exploration["id"], "review_id": review["id"]}
    content = _replay_content(
        steps=[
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
                "locatorMode": "testid",
                "role": "",
                "name": "",
                "testid": "expand",
                "observedText": "",
            },
            {
                "id": "label",
                "action": "read",
                "path": "",
                "locatorMode": "role",
                "role": "button",
                "name": "展开",
                "testid": "",
                "observedText": "展开",
            },
        ],
        checks=[
            {
                "id": "label_text",
                "actual": "facts.label.text",
                "op": "eq",
                "expectedMode": "literal",
                "expectedLiteral": "展开",
                "expectedType": "text",
                "expectedRowKey": "",
                "block": True,
            }
        ],
    )
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-variants",
            "base_version": 0,
            "source": source,
            "content": content,
        },
    )
    assert created.status_code == 201, created.text
    published = await client.post(
        f"/api/v1/suite-drafts/{created.json()['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-variants-publish-01"},
    )
    assert published.status_code == 201, published.text
    spec = (await client.get("/api/v1/suites/replay-variants/versions/1")).json()["spec"]
    assert spec["cases"][0]["steps"][1]["args"] == {"testid": "expand"}
    assert spec["cases"][0]["steps"][2]["args"] == {"role": "button", "name": "展开"}


async def test_replay_fill_press_draft_and_publish(client: AsyncClient) -> None:
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/form",
        goal="填写标题并提交表单",
        stop_reason="GOAL_REACHED",
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/form",
                "observed_at_ms": 1760000000000,
                "facts": {"action": "open", "path": "/form"},
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 2,
                "object": "/form",
                "observed_at_ms": 1760000000001,
                "facts": {
                    "action": "fill",
                    "path": "/form",
                    "target": "标题",
                    "locator": {"testid": "form-title"},
                    "value": "原始标题",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 3,
                "object": "/form",
                "observed_at_ms": 1760000000002,
                "facts": {
                    "action": "fill",
                    "path": "/form",
                    "target": "敏感字段",
                    "locator": {"label": "敏感字段", "nth": 1},
                    "value": "[redacted]",
                    "sensitive": True,
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 4,
                "object": "/form",
                "observed_at_ms": 1760000000003,
                "facts": {
                    "action": "press",
                    "path": "/form",
                    "target": "Enter",
                    "key": "Enter",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 5,
                "object": "/form",
                "observed_at_ms": 1760000000004,
                "facts": {
                    "action": "read",
                    "path": "/form",
                    "target": "标题结果",
                    "locator": {"testid": "form-title-result"},
                    "text": "列值",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
        ],
        missing_evidence=[],
    )
    exploration = {"id": seeded["exploration_id"]}
    review = await _review(client, exploration["id"], "CONFIRMED", "replay-fill-confirm-01")
    source = {"exploration_id": exploration["id"], "review_id": review["id"]}
    reviewed = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    actions = reviewed["safe_actions"]
    assert [item["action"] for item in actions] == ["open", "fill", "fill", "press", "read"]
    assert actions[1]["locator"]["testid"] == "form-title"
    assert actions[1]["value"] == "原始标题"
    assert actions[2]["locator"]["label"] == "敏感字段"
    assert actions[2]["locator"]["nth"] == 1
    assert actions[2]["value"] == "[redacted]"
    assert actions[3]["key"] == "Enter"

    content = {
        "suiteId": "replay-fill",
        "name": "填写与提交表单",
        "goal": "填写标题并提交表单",
        "caseId": "form",
        "caseName": "填写回放",
        "binding": "steps",
        "rows": [
            {"id": "row-1", "fields": [{"key": "title", "type": "text", "value": "列值"}]},
        ],
        "sources": [],
        "steps": [
            {
                "id": "open",
                "action": "open",
                "path": "/form",
                "locatorMode": "",
                "role": "",
                "name": "",
                "testid": "",
                "label": "",
                "placeholder": "",
                "nth": None,
                "valueMode": "",
                "value": "",
                "valueRowKey": "",
                "key": "",
                "observedText": "",
            },
            {
                "id": "fill-title",
                "action": "fill",
                "path": "",
                "locatorMode": "testid",
                "role": "",
                "name": "",
                "testid": "form-title",
                "label": "",
                "placeholder": "",
                "nth": None,
                "valueMode": "row",
                "value": "",
                "valueRowKey": "title",
                "key": "",
                "observedText": "",
            },
            {
                "id": "fill-secret",
                "action": "fill",
                "path": "",
                "locatorMode": "label",
                "role": "",
                "name": "",
                "testid": "",
                "label": "敏感字段",
                "placeholder": "",
                "nth": 1,
                "valueMode": "literal",
                "value": "[redacted]",
                "valueRowKey": "",
                "key": "",
                "observedText": "",
            },
            {
                "id": "submit",
                "action": "press",
                "path": "",
                "locatorMode": "",
                "role": "",
                "name": "",
                "testid": "",
                "label": "",
                "placeholder": "",
                "nth": None,
                "valueMode": "",
                "value": "",
                "valueRowKey": "",
                "key": "Enter",
                "observedText": "",
            },
            {
                "id": "result",
                "action": "read",
                "path": "",
                "locatorMode": "testid",
                "role": "",
                "name": "",
                "testid": "form-title-result",
                "label": "",
                "placeholder": "",
                "nth": None,
                "valueMode": "",
                "value": "",
                "valueRowKey": "",
                "key": "",
                "observedText": "列值",
            },
        ],
        "checks": [
            {
                "id": "title_text",
                "actual": "facts.result.text",
                "op": "eq",
                "expectedMode": "literal",
                "expectedLiteral": "列值",
                "expectedType": "text",
                "expectedRowKey": "",
                "block": True,
            }
        ],
    }
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-fill",
            "base_version": 0,
            "source": source,
            "content": content,
        },
    )
    assert created.status_code == 201, created.text
    draft = created.json()
    assert draft["content"]["steps"][1]["valueMode"] == "row"

    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-fill-publish-01"},
    )
    assert published.status_code == 201, published.text
    version = (await client.get("/api/v1/suites/replay-fill/versions/1")).json()
    case = version["spec"]["cases"][0]
    assert case["rows"] == [{"id": "row-1", "values": {"title": "列值"}}]
    assert case["steps"] == [
        {
            "id": "open",
            "uses": "browser.open@1",
            "role": "reader",
            "args": {"path": "/form"},
            "timeout_ms": 30000,
        },
        {
            "id": "fill-title",
            "uses": "browser.fill@1",
            "role": "reader",
            "args": {"testid": "form-title", "value": {"$": "row.title"}},
            "timeout_ms": 15000,
        },
        {
            "id": "fill-secret",
            "uses": "browser.fill@1",
            "role": "reader",
            "args": {"label": "敏感字段", "nth": 1, "value": "[redacted]"},
            "timeout_ms": 15000,
        },
        {
            "id": "submit",
            "uses": "browser.press@1",
            "role": "reader",
            "args": {"key": "Enter"},
            "timeout_ms": 15000,
        },
        {
            "id": "result",
            "uses": "browser.read@1",
            "role": "reader",
            "args": {"testid": "form-title-result"},
            "timeout_ms": 15000,
        },
    ]

    for index, patch in (
        (1, {"valueRowKey": "missing"}),
        (2, {"value": "x" * 1001}),
        (3, {"key": "Enter and then Tab"}),
    ):
        bad = {**content, "steps": [dict(step) for step in content["steps"]]}
        bad["steps"][index].update(patch)
        res = await client.post(
            "/api/v1/suite-drafts",
            json={
                "kind": "discovery",
                "target_suite_id": "replay-fill-bad",
                "base_version": 0,
                "source": source,
                "content": bad,
            },
        )
        assert res.status_code == 201, res.text
        rejected = await client.post(
            f"/api/v1/suite-drafts/{res.json()['id']}/publish",
            json={"expected_revision": 1, "expected_version": 0},
            headers={"Idempotency-Key": f"replay-fill-bad-publish-{index}"},
        )
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["code"] == "VALIDATION_ERROR"


async def test_replay_select_check_hover_wait_draft_and_publish(client: AsyncClient) -> None:
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/controls",
        goal="选择城市、勾选并等待异步区域",
        stop_reason="GOAL_REACHED",
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/controls",
                "observed_at_ms": 1760000000000,
                "facts": {"action": "open", "path": "/controls"},
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 2,
                "object": "/controls",
                "observed_at_ms": 1760000000001,
                "facts": {
                    "action": "select",
                    "path": "/controls",
                    "target": "城市",
                    "locator": {"label": "城市"},
                    "value": "sh",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 3,
                "object": "/controls",
                "observed_at_ms": 1760000000002,
                "facts": {
                    "action": "select",
                    "path": "/controls",
                    "target": "城市选择",
                    "locator": {"testid": "city-select"},
                    "label": "北京",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 4,
                "object": "/controls",
                "observed_at_ms": 1760000000003,
                "facts": {
                    "action": "check",
                    "path": "/controls",
                    "target": "同意条款",
                    "locator": {"role": "checkbox", "name": "同意条款"},
                    "checked": True,
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 5,
                "object": "/controls",
                "observed_at_ms": 1760000000004,
                "facts": {
                    "action": "hover",
                    "path": "/controls",
                    "target": "悬停菜单",
                    "locator": {"testid": "hover-target"},
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 6,
                "object": "/controls",
                "observed_at_ms": 1760000000005,
                "facts": {
                    "action": "wait",
                    "path": "/controls",
                    "target": "/async",
                    "wait_path": "/async",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 7,
                "object": "/async",
                "observed_at_ms": 1760000000006,
                "facts": {
                    "action": "wait",
                    "path": "/async",
                    "target": "异步区域",
                    "locator": {"testid": "async-region"},
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "ui",
                "step": 8,
                "object": "/controls",
                "observed_at_ms": 1760000000007,
                "facts": {
                    "action": "read",
                    "path": "/controls",
                    "target": "控件状态",
                    "locator": {"testid": "control-state"},
                    "text": "状态文本",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
        ],
        missing_evidence=[],
    )
    exploration = {"id": seeded["exploration_id"]}
    review = await _review(client, exploration["id"], "CONFIRMED", "replay-controls-confirm-01")
    source = {"exploration_id": exploration["id"], "review_id": review["id"]}
    reviewed = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    actions = reviewed["safe_actions"]
    assert [item["action"] for item in actions] == [
        "open",
        "select",
        "select",
        "check",
        "hover",
        "wait",
        "wait",
        "read",
    ]
    assert actions[1]["value"] == "sh"
    assert actions[2]["label"] == "北京"
    assert actions[3]["checked"] is True
    assert actions[4]["locator"]["testid"] == "hover-target"
    assert actions[5]["path"] == "/async"
    assert actions[6]["locator"]["testid"] == "async-region"

    content = {
        "suiteId": "replay-controls",
        "name": "控件与等待回放",
        "goal": "选择城市、勾选并等待异步区域",
        "caseId": "controls",
        "caseName": "控件回放",
        "binding": "steps",
        "rows": [
            {
                "id": "row-1",
                "fields": [
                    {"key": "city", "type": "text", "value": "北京"},
                    {"key": "agree", "type": "bool", "value": "true"},
                ],
            }
        ],
        "sources": [],
        "steps": [
            {
                "id": "open",
                "action": "open",
                "path": "/controls",
            },
            {
                "id": "select-value",
                "action": "select",
                "locatorMode": "label",
                "label": "城市",
                "optionType": "value",
                "valueMode": "literal",
                "value": "sh",
            },
            {
                "id": "select-label",
                "action": "select",
                "locatorMode": "testid",
                "testid": "city-select",
                "optionType": "label",
                "valueMode": "row",
                "valueRowKey": "city",
            },
            {
                "id": "check-agree",
                "action": "check",
                "locatorMode": "role",
                "role": "checkbox",
                "name": "同意条款",
                "valueMode": "row",
                "valueRowKey": "agree",
            },
            {
                "id": "check-newsletter",
                "action": "check",
                "locatorMode": "testid",
                "testid": "newsletter-check",
                "valueMode": "literal",
                "value": "false",
            },
            {
                "id": "hover",
                "action": "hover",
                "locatorMode": "testid",
                "testid": "hover-target",
            },
            {
                "id": "wait-path",
                "action": "wait",
                "waitMode": "path",
                "path": "/async",
            },
            {
                "id": "wait-target",
                "action": "wait",
                "waitMode": "target",
                "locatorMode": "testid",
                "testid": "async-region",
            },
            {
                "id": "result",
                "action": "read",
                "locatorMode": "testid",
                "testid": "control-state",
                "observedText": "状态文本",
            },
        ],
        "checks": [
            {
                "id": "state_text",
                "actual": "facts.result.text",
                "op": "eq",
                "expectedMode": "literal",
                "expectedLiteral": "状态文本",
                "expectedType": "text",
                "expectedRowKey": "",
                "block": True,
            }
        ],
    }
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-controls",
            "base_version": 0,
            "source": source,
            "content": content,
        },
    )
    assert created.status_code == 201, created.text
    draft = created.json()
    assert draft["content"]["steps"][1]["optionType"] == "value"
    assert draft["content"]["steps"][6]["waitMode"] == "path"

    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-controls-publish-01"},
    )
    assert published.status_code == 201, published.text
    version = (await client.get("/api/v1/suites/replay-controls/versions/1")).json()
    case = version["spec"]["cases"][0]
    assert case["rows"] == [
        {"id": "row-1", "values": {"city": "北京", "agree": True}},
    ]
    assert case["steps"] == [
        {
            "id": "open",
            "uses": "browser.open@1",
            "role": "reader",
            "args": {"path": "/controls"},
            "timeout_ms": 30000,
        },
        {
            "id": "select-value",
            "uses": "browser.select@1",
            "role": "reader",
            "args": {"label": "城市", "value": "sh"},
            "timeout_ms": 15000,
        },
        {
            "id": "select-label",
            "uses": "browser.select@1",
            "role": "reader",
            "args": {"testid": "city-select", "option_label": {"$": "row.city"}},
            "timeout_ms": 15000,
        },
        {
            "id": "check-agree",
            "uses": "browser.check@1",
            "role": "reader",
            "args": {
                "role": "checkbox",
                "name": "同意条款",
                "checked": {"$": "row.agree"},
            },
            "timeout_ms": 15000,
        },
        {
            "id": "check-newsletter",
            "uses": "browser.check@1",
            "role": "reader",
            "args": {"testid": "newsletter-check", "checked": False},
            "timeout_ms": 15000,
        },
        {
            "id": "hover",
            "uses": "browser.hover@1",
            "role": "reader",
            "args": {"testid": "hover-target"},
            "timeout_ms": 15000,
        },
        {
            "id": "wait-path",
            "uses": "browser.wait@1",
            "role": "reader",
            "args": {"path": "/async"},
            "timeout_ms": 15000,
        },
        {
            "id": "wait-target",
            "uses": "browser.wait@1",
            "role": "reader",
            "args": {"testid": "async-region"},
            "timeout_ms": 15000,
        },
        {
            "id": "result",
            "uses": "browser.read@1",
            "role": "reader",
            "args": {"testid": "control-state"},
            "timeout_ms": 15000,
        },
    ]

    for index, patch in (
        (1, {"value": "x" * 201}),
        (2, {"valueRowKey": "missing"}),
        (3, {"valueRowKey": "city"}),
        (4, {"value": "yes"}),
        (6, {"path": "async"}),
    ):
        bad = {**content, "steps": [dict(step) for step in content["steps"]]}
        bad["steps"][index].update(patch)
        res = await client.post(
            "/api/v1/suite-drafts",
            json={
                "kind": "discovery",
                "target_suite_id": "replay-controls-bad",
                "base_version": 0,
                "source": source,
                "content": bad,
            },
        )
        assert res.status_code == 201, res.text
        rejected = await client.post(
            f"/api/v1/suite-drafts/{res.json()['id']}/publish",
            json={"expected_revision": 1, "expected_version": 0},
            headers={"Idempotency-Key": f"replay-controls-bad-publish-{index}"},
        )
        assert rejected.status_code == 422, rejected.text
        assert rejected.json()["code"] == "VALIDATION_ERROR"


ROOT = Path(__file__).resolve().parents[2]
RUNNER_DIR = ROOT / "runner"
EXECUTOR_IMAGE = "test-lens-browser-executor:test-replay"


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
    name = f"tl-replay-exec-{os.getpid()}-{secrets.token_hex(3)}"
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


class _ReplaySite:
    def __init__(self) -> None:
        self.port = _free_port()
        self.origin = f"http://127.0.0.1:{self.port}"
        env = {
            **os.environ,
            "BROWSER_TESTSITE_HOST": "127.0.0.1",
            "BROWSER_TESTSITE_PORT": str(self.port),
        }
        self.proc = subprocess.Popen(
            ["node", str(RUNNER_DIR / "testsite" / "server.mjs"), "normal"],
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

    def set_health_mode(self, mode: str) -> None:
        with urllib.request.urlopen(f"{self.origin}/__health-mode?mode={mode}", timeout=5) as res:
            assert res.status == 200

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
def replay_site() -> Any:
    site = _ReplaySite()
    yield site
    site.close()


@pytest.fixture
def replay_runtime(browser_executor: dict[str, Any], monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.setattr(settings, "browser_executor_url", browser_executor["url"])
    monkeypatch.setattr(settings, "browser_executor_token", browser_executor["token"])
    return browser_executor


async def _configure_replay_target(
    monkeypatch: pytest.MonkeyPatch,
    site_origin: str,
    *,
    capture_region: str = "body",
    entry_path: str = "/selftest",
) -> None:
    target = {
        "id": "health",
        "name": "回放健康检查",
        "entry_url": f"{site_origin}{entry_path}",
        "allowed_origins": [site_origin],
        "dependency_origins": [],
        "login_mode": "none",
        "system_id": "replay-sys",
        "capture": {
            "region": capture_region,
            "mask_selectors": [],
            "sensitive_page_selectors": [],
        },
    }
    await seed_browser_targets([target])


def _replay_suite(*, rows: int = 1, name: str = "回放健康检查") -> dict[str, Any]:
    return {
        "name": name,
        "goal": "展开健康检查并核对三项依赖状态",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "health",
                "name": "只读回放",
                "rows": [
                    {"id": f"row-{index}", "values": {"expected": "正常"}}
                    for index in range(1, rows + 1)
                ],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": "/selftest"},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "expand",
                        "uses": "browser.click@1",
                        "role": "reader",
                        "args": {"role": "button", "name": "展开"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "database",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "health-database-status"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "redis",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "health-redis-status"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "storage",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "health-storage-status"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "database_text",
                        "actual": "facts.database.text",
                        "op": "eq",
                        "expected": {"$": "row.expected"},
                        "block": True,
                    },
                    {
                        "id": "redis_text",
                        "actual": "facts.redis.text",
                        "op": "eq",
                        "expected": {"$": "row.expected"},
                        "block": True,
                    },
                    {
                        "id": "storage_text",
                        "actual": "facts.storage.text",
                        "op": "eq",
                        "expected": {"$": "row.expected"},
                        "block": True,
                    },
                ],
            }
        ],
    }


async def _seed_replay(
    client: AsyncClient,
    monkeypatch: pytest.MonkeyPatch,
    site_origin: str,
    *,
    rows: int = 1,
) -> dict[str, str]:
    await create_system(client, "replay-sys")
    builds = {
        label: await create_build(client, "replay-sys", label) for label in ("v1", "v2", "v3")
    }
    await save_suite(client, "replay-health", _replay_suite(rows=rows))
    await _configure_replay_target(monkeypatch, site_origin)
    return {label: item["id"] for label, item in builds.items()}


async def _start_replay_run(
    client: AsyncClient,
    build_id: str,
    key: str,
    *,
    selection: dict[str, Any] | None = None,
    suite_version: int = 1,
) -> dict[str, Any]:
    res = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "replay-sys",
            "build_id": build_id,
            "target_id": "health",
            "suite": {"id": "replay-health", "version": suite_version},
            "repeats": 1,
            "selection": selection or {"kind": "all"},
        },
        headers={"Idempotency-Key": key},
    )
    assert res.status_code == 202, res.text
    run = res.json()
    await drain_run(run["id"])
    return run


async def _run_trials(
    client: AsyncClient, run_id: str
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    return run, trials


async def test_replay_comparison_conditions(
    client: AsyncClient,
    replay_runtime: dict[str, Any],
    replay_site: _ReplaySite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from test_lens.execution import service as execution_service

    builds = await _seed_replay(client, monkeypatch, replay_site.origin, rows=1)
    baseline_run = await _start_replay_run(client, builds["v1"], "replay-compare-baseline-01")
    baseline_state, baseline_trials = await _run_trials(client, baseline_run["id"])
    assert baseline_state["state"] == "FINISHED"
    assert [trial["verdict"] for trial in baseline_trials] == ["PASS"]

    replay_site.set_health_mode("abnormal")
    candidate_run = await _start_replay_run(client, builds["v2"], "replay-compare-candidate-01")
    candidate_state, candidate_trials = await _run_trials(client, candidate_run["id"])
    assert candidate_state["state"] == "FINISHED"
    assert [trial["verdict"] for trial in candidate_trials] == ["FAIL"]
    failed_detail = (await client.get(f"/api/v1/trials/{candidate_trials[0]['id']}")).json()
    redis_check = next(
        item for item in failed_detail["result"]["checks"] if item["id"] == "redis_text"
    )
    assert (redis_check["status"], redis_check["actual"], redis_check["expected"]) == (
        "FAIL",
        "异常",
        "正常",
    )
    assert any(artifact["media_type"] == "image/png" for artifact in failed_detail["artifacts"])

    compared = await client.post(
        f"/api/v1/runs/{candidate_run['id']}/comparisons",
        json={"basis_run_id": baseline_run["id"]},
    )
    assert compared.status_code == 200, compared.text
    result = compared.json()
    changes = result["comparison"]["changes"]
    assert [(item["row_id"], item["before"], item["after"]) for item in changes] == [
        ("row-1", "STABLE", "UNSTABLE")
    ]
    evidence = result["comparison"]["rule_evidence"]
    candidate_evidence = next(
        item
        for item in evidence
        if item["side"] == "candidate" and item["check_id"] == "redis_text"
    )
    assert candidate_evidence["row_id"] == "row-1"
    assert candidate_evidence["status"] == "FAIL"
    assert candidate_evidence["actual"] == "异常"
    assert candidate_evidence["expected"] == "正常"
    assert candidate_evidence["blocking"] is True
    assert candidate_evidence["trial_id"] == candidate_trials[0]["id"]
    assert candidate_evidence["artifact_ids"]
    assert "browser" in candidate_evidence["sources"]
    assert result["sealed_decision"]["decision"] == "BLOCKED"

    # A new suite version is not comparable with the original baseline.
    await save_suite(
        client, "replay-health", _replay_suite(name="回放健康检查 v2"), expected_version=1
    )
    replay_site.set_health_mode("normal")
    version_run = await _start_replay_run(
        client, builds["v2"], "replay-compare-version-02", suite_version=2
    )
    version_state, version_trials = await _run_trials(client, version_run["id"])
    assert version_state["state"] == "FINISHED"
    assert [trial["verdict"] for trial in version_trials] == ["PASS"]
    version_mismatch = await client.post(
        f"/api/v1/runs/{version_run['id']}/comparisons",
        json={"basis_run_id": baseline_run["id"]},
    )
    assert version_mismatch.status_code == 422, version_mismatch.text
    assert version_mismatch.json()["code"] == "BASIS_MISMATCH"
    assert "测试集版本" in version_mismatch.json()["message"]
    assert "suite_version" in version_mismatch.json()["message"]

    # A changed executor version is not comparable.
    original_ready = execution_service.check_executor_ready
    try:
        monkeypatch.setattr(
            execution_service,
            "check_executor_ready",
            lambda: {
                "executor_version": "playwright 0.0.0",
                "browser_version": replay_runtime["browser_version"],
            },
        )
        executor_run = await _start_replay_run(client, builds["v2"], "replay-compare-executor-01")
    finally:
        monkeypatch.setattr(execution_service, "check_executor_ready", original_ready)
    await _run_trials(client, executor_run["id"])
    executor_mismatch = await client.post(
        f"/api/v1/runs/{executor_run['id']}/comparisons",
        json={"basis_run_id": baseline_run["id"]},
    )
    assert executor_mismatch.status_code == 422, executor_mismatch.text
    assert executor_mismatch.json()["code"] == "BASIS_MISMATCH"
    assert "执行器版本" in executor_mismatch.json()["message"]
    assert "executor_version" in executor_mismatch.json()["message"]

    # A key target policy change is not comparable.
    await _configure_replay_target(monkeypatch, replay_site.origin, capture_region="#health-checks")
    policy_run = await _start_replay_run(client, builds["v2"], "replay-compare-policy-01")
    policy_state, policy_trials = await _run_trials(client, policy_run["id"])
    assert policy_state["state"] == "FINISHED"
    assert [trial["verdict"] for trial in policy_trials] == ["PASS"]
    policy_mismatch = await client.post(
        f"/api/v1/runs/{policy_run['id']}/comparisons",
        json={"basis_run_id": baseline_run["id"]},
    )
    assert policy_mismatch.status_code == 422, policy_mismatch.text
    assert policy_mismatch.json()["code"] == "BASIS_MISMATCH"
    assert "访问入口策略" in policy_mismatch.json()["message"]
    assert "target_policy_version" in policy_mismatch.json()["message"]


async def test_replay_fill_press_runtime(
    client: AsyncClient,
    replay_runtime: dict[str, Any],
    replay_site: _ReplaySite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await create_system(client, "replay-sys")
    build = await create_build(client, "replay-sys", "v1")
    await _configure_replay_target(monkeypatch, replay_site.origin, entry_path="/form")
    suite = {
        "name": "填写与按键回放",
        "goal": "填写标题并提交表单",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "form",
                "name": "填写回放",
                "rows": [{"id": "row-1", "values": {"title": "订单 789"}}],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": "/form"},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "fill-title",
                        "uses": "browser.fill@1",
                        "role": "reader",
                        "args": {"label": "标题", "value": {"$": "row.title"}},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "fill-secret",
                        "uses": "browser.fill@1",
                        "role": "reader",
                        "args": {"testid": "form-secret", "value": "SUPERSECRET-77"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "submit",
                        "uses": "browser.press@1",
                        "role": "reader",
                        "args": {"key": "Enter"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "result",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "form-title-result"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "title_text",
                        "actual": "facts.result.text",
                        "op": "eq",
                        "expected": {"$": "row.title"},
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "replay-form", suite)
    res = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "replay-sys",
            "build_id": build["id"],
            "target_id": "health",
            "suite": {"id": "replay-form", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "replay-fill-runtime-01"},
    )
    assert res.status_code == 202, res.text
    await drain_run(res.json()["id"])
    run, trials = await _run_trials(client, res.json()["id"])
    assert run["state"] == "FINISHED"
    assert [trial["verdict"] for trial in trials] == ["PASS"], trials
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    assert [(step["step_id"], step["status"]) for step in trace["steps"]] == [
        ("open", "OK"),
        ("fill-title", "OK"),
        ("fill-secret", "OK"),
        ("submit", "OK"),
        ("result", "OK"),
    ]
    action_ops = [
        item
        for item in trace["operations"]
        if item.get("kind") == "action" and item.get("action") in ("fill", "press")
    ]
    assert [(item["action"], item.get("value"), item.get("key")) for item in action_ops] == [
        ("fill", "订单 789", None),
        ("fill", "[redacted]", None),
        ("press", None, "Enter"),
    ]
    assert action_ops[0]["target"] == {"label": "标题"}
    assert action_ops[1]["target"] == {"testid": "form-secret"}
    assert "SUPERSECRET-77" not in json.dumps(trace, ensure_ascii=False)
    assert "SUPERSECRET-77" not in json.dumps(detail, ensure_ascii=False)
    stats = replay_site.stats()
    assert stats["writes"].count("POST /form-submit") == 1
    assert "SUPERSECRET-77" in stats["forms"][0]
    assert "title=" in stats["forms"][0]


async def test_replay_select_check_hover_wait_runtime(
    client: AsyncClient,
    replay_runtime: dict[str, Any],
    replay_site: _ReplaySite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await create_system(client, "replay-sys")
    build = await create_build(client, "replay-sys", "v1")
    await _configure_replay_target(monkeypatch, replay_site.origin, entry_path="/controls")
    suite = {
        "name": "选择、勾选、悬停与等待回放",
        "goal": "操作控件并等待异步页面",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "controls",
                "name": "控件回放",
                "rows": [{"id": "row-1", "values": {"city": "bj"}}],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": "/controls"},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "select-label",
                        "uses": "browser.select@1",
                        "role": "reader",
                        "args": {"label": "城市", "option_label": "上海"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "select-value",
                        "uses": "browser.select@1",
                        "role": "reader",
                        "args": {"testid": "city-select", "value": {"$": "row.city"}},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "check-agree",
                        "uses": "browser.check@1",
                        "role": "reader",
                        "args": {"testid": "agree-check", "checked": True},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "check-newsletter",
                        "uses": "browser.check@1",
                        "role": "reader",
                        "args": {"testid": "newsletter-check", "checked": False},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "state",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "control-state"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "hover",
                        "uses": "browser.hover@1",
                        "role": "reader",
                        "args": {"testid": "hover-target"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "hover-state",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "hover-status"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "async-click",
                        "uses": "browser.click@1",
                        "role": "reader",
                        "args": {"testid": "async-trigger"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "wait-target",
                        "uses": "browser.wait@1",
                        "role": "reader",
                        "args": {"testid": "async-region"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "async-result",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "async-result"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "path-click",
                        "uses": "browser.click@1",
                        "role": "reader",
                        "args": {"testid": "path-nav"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "wait-path",
                        "uses": "browser.wait@1",
                        "role": "reader",
                        "args": {"path": "/async"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "async-marker",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "async-marker"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "state_text",
                        "actual": "facts.state.text",
                        "op": "eq",
                        "expected": (
                            '{"city":"bj","agree":true,"newsletter":false,'
                            '"level":"pro","dup":"a,b"}'
                        ),
                        "block": True,
                    },
                    {
                        "id": "hover_text",
                        "actual": "facts.hover-state.text",
                        "op": "eq",
                        "expected": "已悬停",
                        "block": True,
                    },
                    {
                        "id": "async_text",
                        "actual": "facts.async-result.text",
                        "op": "eq",
                        "expected": "加载完成",
                        "block": True,
                    },
                    {
                        "id": "marker_text",
                        "actual": "facts.async-marker.text",
                        "op": "eq",
                        "expected": "已到达异步页面",
                        "block": True,
                    },
                ],
            }
        ],
    }
    await save_suite(client, "replay-controls", suite)
    res = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "replay-sys",
            "build_id": build["id"],
            "target_id": "health",
            "suite": {"id": "replay-controls", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "replay-controls-runtime-01"},
    )
    assert res.status_code == 202, res.text
    await drain_run(res.json()["id"])
    run, trials = await _run_trials(client, res.json()["id"])
    assert run["state"] == "FINISHED"
    assert [trial["verdict"] for trial in trials] == ["PASS"], trials
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    assert [step["status"] for step in trace["steps"]] == ["OK"] * 14
    action_ops = [
        item
        for item in trace["operations"]
        if item.get("kind") == "action"
        and item.get("action") in ("select", "check", "hover", "wait")
    ]
    assert [
        (
            item["action"],
            item.get("target"),
            item.get("value"),
            item.get("label"),
            item.get("checked"),
        )
        for item in action_ops
    ] == [
        ("select", {"label": "城市"}, None, "上海", None),
        ("select", {"testid": "city-select"}, "bj", None, None),
        ("check", {"testid": "agree-check"}, None, None, True),
        ("check", {"testid": "newsletter-check"}, None, None, False),
        ("hover", {"testid": "hover-target"}, None, None, None),
        ("wait", {"testid": "async-region"}, None, None, None),
        ("wait", {"path": "/async"}, None, None, None),
    ]
    assert all(item.get("ok") is True for item in action_ops)
    assert replay_site.stats()["writes"] == []


async def test_replay_skips_write_steps_after_previous_error(
    client: AsyncClient,
    replay_runtime: dict[str, Any],
    replay_site: _ReplaySite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await create_system(client, "replay-sys")
    build = await create_build(client, "replay-sys", "v1")
    await _configure_replay_target(monkeypatch, replay_site.origin, entry_path="/form")
    suite = {
        "name": "错误后跳过写步骤",
        "goal": "前一步失败后不填写也不提交",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "form",
                "name": "填写跳过",
                "rows": [{"id": "row-1", "values": {"title": "不应填写"}}],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": "/form"},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "bad-click",
                        "uses": "browser.click@1",
                        "role": "reader",
                        "args": {"testid": "does-not-exist"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "fill-title",
                        "uses": "browser.fill@1",
                        "role": "reader",
                        "args": {"label": "标题", "value": {"$": "row.title"}},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "submit",
                        "uses": "browser.press@1",
                        "role": "reader",
                        "args": {"key": "Enter"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "result",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "form-result"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "still_empty",
                        "actual": "facts.result.text",
                        "op": "eq",
                        "expected": "尚未提交",
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "replay-skip", suite)
    res = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "replay-sys",
            "build_id": build["id"],
            "target_id": "health",
            "suite": {"id": "replay-skip", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "replay-fill-skip-01"},
    )
    assert res.status_code == 202, res.text
    await drain_run(res.json()["id"])
    run, trials = await _run_trials(client, res.json()["id"])
    assert run["state"] == "FINISHED"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    assert [(step["step_id"], step["status"]) for step in trace["steps"]] == [
        ("open", "OK"),
        ("bad-click", "ERROR"),
        ("fill-title", "SKIPPED"),
        ("submit", "SKIPPED"),
        ("result", "OK"),
    ]
    skipped = {
        step["step_id"]: step["error_code"]
        for step in trace["steps"]
        if step["status"] == "SKIPPED"
    }
    assert skipped == {
        "fill-title": "BLOCKED_BY_PREVIOUS_ERROR",
        "submit": "BLOCKED_BY_PREVIOUS_ERROR",
    }
    stats = replay_site.stats()
    assert "POST /form-submit" not in stats["writes"]
    assert stats["forms"] == []


async def test_replay_skips_new_write_actions_after_error(
    client: AsyncClient,
    replay_runtime: dict[str, Any],
    replay_site: _ReplaySite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await create_system(client, "replay-sys")
    build = await create_build(client, "replay-sys", "v1")
    await _configure_replay_target(monkeypatch, replay_site.origin, entry_path="/controls")
    suite = {
        "name": "控件步骤副作用保护",
        "goal": "错误后跳过选择与勾选，仍执行观察动作",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "controls",
                "name": "控件跳过",
                "rows": [{"id": "row-1", "values": {}}],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": "/controls"},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "bad-click",
                        "uses": "browser.click@1",
                        "role": "reader",
                        "args": {"testid": "does-not-exist"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "select",
                        "uses": "browser.select@1",
                        "role": "reader",
                        "args": {"testid": "city-select", "value": "bj"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "check",
                        "uses": "browser.check@1",
                        "role": "reader",
                        "args": {"testid": "agree-check", "checked": True},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "hover",
                        "uses": "browser.hover@1",
                        "role": "reader",
                        "args": {"testid": "hover-target"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "wait",
                        "uses": "browser.wait@1",
                        "role": "reader",
                        "args": {"testid": "hover-target"},
                        "timeout_ms": 15000,
                    },
                    {
                        "id": "state",
                        "uses": "browser.read@1",
                        "role": "reader",
                        "args": {"testid": "control-state"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "initial_state",
                        "actual": "facts.state.text",
                        "op": "eq",
                        "expected": (
                            '{"city":"","agree":false,"newsletter":true,"level":"pro","dup":"a,b"}'
                        ),
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "replay-controls-skip", suite)
    res = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "replay-sys",
            "build_id": build["id"],
            "target_id": "health",
            "suite": {"id": "replay-controls-skip", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "replay-controls-skip-01"},
    )
    assert res.status_code == 202, res.text
    await drain_run(res.json()["id"])
    run, trials = await _run_trials(client, res.json()["id"])
    assert run["state"] == "FINISHED"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    assert [(step["step_id"], step["status"]) for step in trace["steps"]] == [
        ("open", "OK"),
        ("bad-click", "ERROR"),
        ("select", "SKIPPED"),
        ("check", "SKIPPED"),
        ("hover", "OK"),
        ("wait", "OK"),
        ("state", "OK"),
    ]
    skipped = {
        step["step_id"]: step["error_code"]
        for step in trace["steps"]
        if step["status"] == "SKIPPED"
    }
    assert skipped == {
        "select": "BLOCKED_BY_PREVIOUS_ERROR",
        "check": "BLOCKED_BY_PREVIOUS_ERROR",
    }
    hover_ops = [
        item
        for item in trace["operations"]
        if item.get("kind") == "action"
        and item.get("action") in ("select", "check", "hover", "wait")
    ]
    assert [item["action"] for item in hover_ops if item.get("ok") is True] == ["hover", "wait"]


async def test_replay_wait_timeout_records_operation(
    client: AsyncClient,
    replay_runtime: dict[str, Any],
    replay_site: _ReplaySite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await create_system(client, "replay-sys")
    build = await create_build(client, "replay-sys", "v1")
    await _configure_replay_target(monkeypatch, replay_site.origin, entry_path="/controls")
    suite = {
        "name": "等待超时",
        "goal": "等待不存在的站内路径",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "controls",
                "name": "等待超时",
                "rows": [{"id": "row-1", "values": {}}],
                "steps": [
                    {
                        "id": "open",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": "/controls"},
                        "timeout_ms": 30000,
                    },
                    {
                        "id": "wait-path",
                        "uses": "browser.wait@1",
                        "role": "reader",
                        "args": {"path": "/never-reached"},
                        "timeout_ms": 15000,
                    },
                ],
                "checks": [
                    {
                        "id": "placeholder",
                        "actual": "facts.wait-path.waited",
                        "op": "eq",
                        "expected": True,
                        "block": True,
                    }
                ],
            }
        ],
    }
    # The check references an output that never arrives, so the trial stays
    # incomplete while the wait failure is recorded in the trace.
    await save_suite(client, "replay-wait-timeout", suite)
    res = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "replay-sys",
            "build_id": build["id"],
            "target_id": "health",
            "suite": {"id": "replay-wait-timeout", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "replay-controls-timeout-01"},
    )
    assert res.status_code == 202, res.text
    await drain_run(res.json()["id"])
    run, trials = await _run_trials(client, res.json()["id"])
    assert run["state"] == "FINISHED"
    detail = (await client.get(f"/api/v1/trials/{trials[0]['id']}")).json()
    trace_artifact = next(item for item in detail["artifacts"] if item["step_id"] == "trace")
    trace_res = await client.get(f"/api/v1/artifacts/{trace_artifact['id']}")
    trace = json.loads(trace_res.content.decode("utf-8"))
    assert [(step["step_id"], step["status"], step["error_code"]) for step in trace["steps"]] == [
        ("open", "OK", None),
        ("wait-path", "ERROR", "WAIT_TIMEOUT"),
    ]
    wait_ops = [
        item
        for item in trace["operations"]
        if item.get("kind") == "action" and item.get("action") == "wait"
    ]
    assert len(wait_ops) == 1
    assert wait_ops[0]["ok"] is False
    assert wait_ops[0]["code"] == "WAIT_TIMEOUT"
    assert wait_ops[0]["target"] == {"path": "/never-reached"}


async def _snapshot_run(client: AsyncClient, run_id: str) -> dict[str, Any]:
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials", params={"limit": 100})).json()
    details = [
        (await client.get(f"/api/v1/trials/{trial['id']}")).json() for trial in trials["items"]
    ]
    return {
        "run": (await client.get(f"/api/v1/runs/{run_id}")).json(),
        "trials": trials,
        "details": details,
        "summary": (await client.get(f"/api/v1/runs/{run_id}/summary")).json(),
        "gate": (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json(),
        "test_report": (await client.get(f"/api/v1/runs/{run_id}/reports/test")).text,
        "analysis_report": (await client.get(f"/api/v1/runs/{run_id}/reports/analysis")).text,
    }


async def test_retest_keeps_original_report(
    client: AsyncClient,
    replay_runtime: dict[str, Any],
    replay_site: _ReplaySite,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    builds = await _seed_replay(client, monkeypatch, replay_site.origin, rows=2)
    replay_site.set_health_mode("abnormal")
    original_run = await _start_replay_run(client, builds["v1"], "replay-retest-original-01")
    original_state, original_trials = await _run_trials(client, original_run["id"])
    assert original_state["state"] == "FINISHED"
    assert [trial["verdict"] for trial in original_trials] == ["FAIL", "FAIL"]
    failed_trial = next(trial for trial in original_trials if trial["row_id"] == "row-1")
    original_before = await _snapshot_run(client, original_run["id"])
    assert original_before["gate"]["decision"] == "BLOCKED"
    failed_check = next(
        item
        for item in original_before["details"][0]["result"]["checks"]
        if item["id"] == "redis_text"
    )
    assert (failed_check["status"], failed_check["actual"]) == ("FAIL", "异常")

    finding_res = await client.post(
        "/api/v1/findings",
        json={
            "run_id": original_run["id"],
            "trial_id": failed_trial["id"],
            "check_id": "redis_text",
            "title": "Redis 状态显示异常",
            "review_note": "修复后先复测目标行再跑全量",
        },
    )
    assert finding_res.status_code == 201, finding_res.text
    finding_id = finding_res.json()["id"]
    assert finding_res.json()["state"] == "OPEN"
    assert finding_res.json()["origin"]["check"]["actual"] == "异常"

    replay_site.set_health_mode("normal")
    selected_run = await _start_replay_run(
        client,
        builds["v2"],
        "replay-retest-selected-01",
        selection={"kind": "selected", "pairs": [{"case_id": "health", "row_id": "row-1"}]},
    )
    selected_state, selected_trials = await _run_trials(client, selected_run["id"])
    assert selected_state["state"] == "FINISHED"
    assert [trial["verdict"] for trial in selected_trials] == ["PASS"]
    selected_before = await _snapshot_run(client, selected_run["id"])

    selected_assoc = await client.post(
        f"/api/v1/findings/{finding_id}/retests",
        json={"run_id": selected_run["id"]},
    )
    assert selected_assoc.status_code == 201, selected_assoc.text
    partial = selected_assoc.json()
    assert partial["scope"] == "selected"
    assert partial["state"] == "PARTIAL_NOT_REPRODUCED"
    partial_finding = (await client.get(f"/api/v1/findings/{finding_id}")).json()
    assert partial_finding["state"] == "PARTIAL_NOT_REPRODUCED"
    assert any("全量" in action for action in partial_finding["next_actions"])
    assert partial_finding["full_gate"] is None
    assert await _snapshot_run(client, original_run["id"]) == original_before
    assert await _snapshot_run(client, selected_run["id"]) == selected_before

    full_run = await _start_replay_run(client, builds["v2"], "replay-retest-full-01")
    full_state, full_trials = await _run_trials(client, full_run["id"])
    assert full_state["state"] == "FINISHED"
    assert [trial["verdict"] for trial in full_trials] == ["PASS", "PASS"]
    full_before = await _snapshot_run(client, full_run["id"])
    assert full_run["id"] not in {original_run["id"], selected_run["id"]}

    full_assoc = await client.post(
        f"/api/v1/findings/{finding_id}/retests",
        json={"run_id": full_run["id"]},
    )
    assert full_assoc.status_code == 201, full_assoc.text
    verified = full_assoc.json()
    assert verified["scope"] == "all"
    assert verified["state"] == "FULL_VERIFIED"
    final_finding = (await client.get(f"/api/v1/findings/{finding_id}")).json()
    assert final_finding["state"] == "FULL_VERIFIED"
    assert final_finding["full_gate"]["run_id"] == full_run["id"]
    assert final_finding["full_gate"]["decision"] == "CLEAR"
    assert final_finding["full_gate"]["passed"] == 2
    assert [item["state"] for item in final_finding["retests"]] == [
        "PARTIAL_NOT_REPRODUCED",
        "FULL_VERIFIED",
    ]
    assert await _snapshot_run(client, original_run["id"]) == original_before
    assert await _snapshot_run(client, selected_run["id"]) == selected_before
    assert await _snapshot_run(client, full_run["id"]) == full_before

    compared = await client.post(
        f"/api/v1/runs/{full_run['id']}/comparisons",
        json={"basis_run_id": original_run["id"]},
    )
    assert compared.status_code == 200, compared.text
    assert compared.json()["comparison_decision"]["decision"] == "CLEAR"
    assert await _snapshot_run(client, original_run["id"]) == original_before


async def test_replay_rejects_unexecutable_steps(client: AsyncClient) -> None:
    exploration = await _create_exploration()
    review = await _review(client, exploration["id"], "CONFIRMED", "replay-unsafe-confirm-01")
    source = {"exploration_id": exploration["id"], "review_id": review["id"]}

    def draft(content: dict[str, Any]) -> dict[str, Any]:
        return {
            "kind": "discovery",
            "target_suite_id": "replay-unsafe",
            "base_version": 0,
            "source": source,
            "content": content,
        }

    for extra in ({"action": "navigate"},):
        steps = _replay_content()["steps"]
        steps[1] = {**steps[1], **extra}
        res = await client.post("/api/v1/suite-drafts", json=draft(_replay_content(steps=steps)))
        assert res.status_code == 422, res.text

    dangerous = _replay_content()
    dangerous["steps"][1]["selector"] = "#tmp-3"
    res = await client.post("/api/v1/suite-drafts", json=draft(dangerous))
    assert res.status_code == 422, res.text
    scripted = _replay_content()
    scripted["steps"][1]["script"] = "document.cookie"
    res = await client.post("/api/v1/suite-drafts", json=draft(scripted))
    assert res.status_code == 422, res.text
    indexed = _replay_content()
    indexed["steps"][1]["role"] = "div"
    indexed["steps"][1]["name"] = "第 3 个控件"
    res = await client.post("/api/v1/suite-drafts", json=draft(indexed))
    assert res.status_code == 201, res.text
    rejected = await client.post(
        f"/api/v1/suite-drafts/{res.json()['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-unsafe-publish-01"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["field"] == "content.steps[1]"
    assert "角色不受支持" in rejected.json()["message"]

    absolute = _replay_content()
    absolute["steps"][0]["path"] = "https://evil.example/selftest"
    res = await client.post("/api/v1/suite-drafts", json=draft(absolute))
    assert res.status_code == 201, res.text
    rejected = await client.post(
        f"/api/v1/suite-drafts/{res.json()['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-unsafe-publish-02"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["field"] == "content.steps[0]"
    assert "站内路径" in rejected.json()["message"]

    missing_open = _replay_content()
    missing_open["steps"] = missing_open["steps"][1:]
    res = await client.post("/api/v1/suite-drafts", json=draft(missing_open))
    assert res.status_code == 201, res.text
    rejected = await client.post(
        f"/api/v1/suite-drafts/{res.json()['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-unsafe-publish-03"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["field"] == "content.steps[0]"
    assert "必须先打开" in rejected.json()["message"]

    no_reads = _replay_content(
        steps=_replay_content()["steps"][:2],
        checks=[],
    )
    res = await client.post("/api/v1/suite-drafts", json=draft(no_reads))
    assert res.status_code == 201, res.text
    rejected = await client.post(
        f"/api/v1/suite-drafts/{res.json()['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "replay-unsafe-publish-04"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["field"] in ("content.checks", "content.steps")
    assert "文本读取步骤" in rejected.json()["message"]

    empty_seeded = await seed_history_sample(
        url="http://127.0.0.1:9/selftest",
        goal="只有说明没有可回放动作",
        stop_reason="GOAL_NOT_REACHED",
        steps=[
            {
                "source": "agent",
                "step": 1,
                "object": "/selftest",
                "observed_at_ms": 1760000000000,
                "facts": {"action": "finish", "goal_reached": False},
            }
        ],
        missing_evidence=[],
        reviews=[
            {
                "id": "rev_replay_empty_history",
                "decision": "CONFIRMED",
                "reason": "历史确认样本",
            }
        ],
    )
    empty_exploration = {"id": empty_seeded["exploration_id"]}
    empty_review = {"id": empty_seeded["review_ids"][0]}
    unverifiable = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-empty",
            "base_version": 0,
            "source": {
                "exploration_id": empty_exploration["id"],
                "review_id": empty_review["id"],
            },
            "content": _replay_content(),
        },
    )
    assert unverifiable.status_code == 409, unverifiable.text
    assert unverifiable.json()["code"] == "REPLAY_SOURCE_UNVERIFIABLE"

    # 纯模型说明的新确认被拒绝；历史确认仍可读取原决定。
    model_only = await seed_history_sample(
        url="http://127.0.0.1:9/selftest",
        goal="只有模型说明",
        stop_reason="GOAL_NOT_REACHED",
        steps=[
            {
                "source": "agent",
                "step": 1,
                "object": "/selftest",
                "observed_at_ms": 1760000000000,
                "facts": {
                    "action": "finish",
                    "goal_reached": False,
                    "goal_basis": "模型自述",
                },
            }
        ],
        missing_evidence=[],
    )
    rejected = await client.post(
        f"/api/v1/explorations/{model_only['exploration_id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "纯模型确认"},
        headers={"Idempotency-Key": "replay-model-only-confirm-01"},
    )
    assert rejected.status_code == 409, rejected.text
    assert rejected.json()["code"] == "REVIEW_EVIDENCE_REQUIRED"
    model_detail = (await client.get(f"/api/v1/explorations/{model_only['exploration_id']}")).json()
    assert model_detail["reviews"] == []
    historical = (await client.get(f"/api/v1/explorations/{empty_exploration['id']}")).json()
    assert [item["decision"] for item in historical["reviews"]] == ["CONFIRMED"]


async def test_check_suggestion_rejects_draft_after_review_no_longer_latest(
    client: AsyncClient,
) -> None:
    exploration = await _create_exploration()
    confirmed = await _review(client, exploration["id"], "CONFIRMED", "replay-suggest-confirm-01")
    source = {"exploration_id": exploration["id"], "review_id": confirmed["id"]}
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "replay-suggest-review",
            "base_version": 0,
            "source": source,
            "content": _replay_content(),
        },
    )
    assert created.status_code == 201, created.text
    draft = created.json()

    await _review(client, exploration["id"], "NEEDS_EVIDENCE", "replay-suggest-needs-01")
    denied = await client.post(
        "/api/v1/suite-suggestions",
        json={
            "goal": "展开健康检查并核对 Redis 状态",
            "draft_id": draft["id"],
            "draft_revision": draft["revision"],
            "mode": "checks",
        },
        headers={"Idempotency-Key": "replay-suggest-stale-review-001"},
    )
    assert denied.status_code == 409, denied.text
    assert denied.json()["code"] == "REVIEW_NOT_CONFIRMED"
