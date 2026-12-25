import copy
import json
from typing import Any

from conftest import fixture, save_suite
from history_samples import seed_history_sample
from httpx import AsyncClient


def _checklist_content(**overrides: Any) -> dict[str, Any]:
    content: dict[str, Any] = {
        "name": "按编号找回已登记构建",
        "goal": "确认已登记的构建记录仍能按系统与编号取回且版本一致",
        "samples": [
            {
                "id": "sample-1",
                "systemId": "sample-system",
                "buildId": "bld_sample",
                "expectedBuild": "v1",
            }
        ],
    }
    content.update(overrides)
    return content


def _incomplete_checklist_content() -> dict[str, Any]:
    return {
        "name": "未完成清单",
        "goal": "",
        "samples": [{"id": "sample-1", "systemId": "", "buildId": "", "expectedBuild": ""}],
    }


async def _create_checklist_draft(
    client: AsyncClient,
    *,
    target_suite_id: str = "draft-conflict",
    base_version: int = 0,
    content: dict[str, Any] | None = None,
) -> dict[str, Any]:
    res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "checklist",
            "target_suite_id": target_suite_id,
            "base_version": base_version,
            "content": content if content is not None else _checklist_content(),
        },
    )
    assert res.status_code == 201, res.text
    return res.json()


async def test_draft_revision_conflict(client: AsyncClient) -> None:
    incomplete = _incomplete_checklist_content()
    created = await _create_checklist_draft(client, content=incomplete)

    assert created["id"].startswith("draft_")
    assert created["kind"] == "checklist"
    assert created["target_suite_id"] == "draft-conflict"
    assert created["base_version"] == 0
    assert created["revision"] == 1
    assert created["content"] == incomplete
    assert created["source"] is None
    assert created["published"] is None
    assert created["updated_ms"] >= created["created_ms"] > 0

    detail = await client.get(f"/api/v1/suite-drafts/{created['id']}")
    assert detail.status_code == 200, detail.text
    assert detail.json() == created
    listed = await client.get("/api/v1/suite-drafts")
    assert listed.status_code == 200, listed.text
    assert listed.json() == {"items": [created], "total": 1}
    # An unpublished draft is not a runnable suite version.
    assert (await client.get("/api/v1/suites/draft-conflict")).status_code == 404

    # Two sessions open revision 1; session A saves first.
    complete = _checklist_content(name="甲保存的清单")
    saved_a = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "draft-conflict",
            "base_version": 0,
            "content": complete,
        },
    )
    assert saved_a.status_code == 200, saved_a.text
    draft_a = saved_a.json()
    assert draft_a["revision"] == 2
    assert draft_a["content"] == complete
    assert draft_a["updated_ms"] >= created["updated_ms"]

    # Session B still holds revision 1 and must neither overwrite nor publish.
    stale_content = _checklist_content(name="乙保存的清单")
    saved_b = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "draft-conflict",
            "base_version": 0,
            "content": stale_content,
        },
    )
    assert saved_b.status_code == 409, saved_b.text
    assert saved_b.json()["code"] == "REVISION_CONFLICT"
    assert saved_b.json()["field"] == "expected_revision"
    conflict_publish = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "draft-conflict-publish-01"},
    )
    assert conflict_publish.status_code == 409, conflict_publish.text
    assert conflict_publish.json()["code"] == "REVISION_CONFLICT"
    assert conflict_publish.json()["field"] == "expected_revision"
    assert (await client.get("/api/v1/suites/draft-conflict")).status_code == 404
    after_conflict = (await client.get(f"/api/v1/suite-drafts/{created['id']}")).json()
    assert after_conflict == draft_a

    # Content type and size are bounded without bumping the revision.
    bad_type = copy.deepcopy(complete)
    bad_type["name"] = 7
    res = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 2,
            "target_suite_id": "draft-conflict",
            "base_version": 0,
            "content": bad_type,
        },
    )
    assert res.status_code == 422, res.text
    too_long = copy.deepcopy(complete)
    too_long["samples"][0]["buildId"] = "x" * 201
    res = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 2,
            "target_suite_id": "draft-conflict",
            "base_version": 0,
            "content": too_long,
        },
    )
    assert res.status_code == 422, res.text
    extra_field = {**complete, "unexpected": True}
    res = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 2,
            "target_suite_id": "draft-conflict",
            "base_version": 0,
            "content": extra_field,
        },
    )
    assert res.status_code == 422, res.text
    too_long_target = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "checklist",
            "target_suite_id": "x" * 65,
            "base_version": 0,
            "content": complete,
        },
    )
    assert too_long_target.status_code == 422, too_long_target.text
    assert (await client.get(f"/api/v1/suite-drafts/{created['id']}")).json()["revision"] == 2

    # Abandoning deletes the draft without creating a suite version.
    abandoned = await client.delete(f"/api/v1/suite-drafts/{created['id']}")
    assert abandoned.status_code == 204, abandoned.text
    assert (await client.get(f"/api/v1/suite-drafts/{created['id']}")).status_code == 404
    assert (await client.get("/api/v1/suite-drafts")).json() == {"items": [], "total": 0}
    assert (await client.get("/api/v1/suites/draft-conflict")).status_code == 404
    assert (await client.get("/api/v1/suites")).json()["total"] == 0


def _checklist_spec(name: str) -> dict[str, Any]:
    return {
        "name": name,
        "goal": "确认已登记的构建记录仍能按系统与编号取回且版本一致",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "history",
                "name": "按编号核对被测版本历史",
                "rows": [
                    {
                        "id": "sample-1",
                        "values": {
                            "system_id": "sample-system",
                            "build_id": "bld_sample",
                            "expected_build": "v1",
                        },
                    }
                ],
                "steps": [
                    {
                        "id": "lookup",
                        "uses": "catalog.lookup@1",
                        "role": "reader",
                        "args": {
                            "system_id": {"$": "row.system_id"},
                            "build_id": {"$": "row.build_id"},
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
                    },
                    {
                        "id": "build_matches",
                        "actual": "facts.lookup.build",
                        "op": "eq",
                        "expected": {"$": "row.expected_build"},
                        "block": True,
                    },
                ],
            }
        ],
    }


async def test_publish_preview_replay(client: AsyncClient) -> None:
    content = _checklist_content(name="草稿发布")
    draft = await _create_checklist_draft(client, target_suite_id="fresh-suite", content=content)
    assert (await client.get("/api/v1/suites/fresh-suite")).status_code == 404

    publish_body = {"expected_revision": 1, "expected_version": 0}
    first = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json=publish_body,
        headers={"Idempotency-Key": "fresh-publish-0001"},
    )
    assert first.status_code == 201, first.text
    assert first.json() == {"id": "fresh-suite", "version": 1}
    replayed = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json=publish_body,
        headers={"Idempotency-Key": "fresh-publish-0001"},
    )
    assert replayed.status_code == 201
    assert replayed.json() == first.json()
    same_key_other_params = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "fresh-publish-0001"},
    )
    assert same_key_other_params.status_code == 409, same_key_other_params.text
    assert same_key_other_params.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert same_key_other_params.json()["field"] == "Idempotency-Key"
    duplicate_publish = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json=publish_body,
        headers={"Idempotency-Key": "fresh-publish-0002"},
    )
    assert duplicate_publish.status_code == 409, duplicate_publish.text
    assert duplicate_publish.json()["code"] == "DRAFT_PUBLISHED"

    suite = (await client.get("/api/v1/suites/fresh-suite")).json()
    assert [version["version"] for version in suite["versions"]] == [1]
    version = (await client.get("/api/v1/suites/fresh-suite/versions/1")).json()
    assert version["spec"] == _checklist_spec("草稿发布")
    assert version["source"] is None
    stored = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
    assert stored["published"] == {"id": "fresh-suite", "version": 1}
    assert stored["content"] == content
    assert stored["source"] is None

    # A published draft cannot be rewritten or deleted, and its version stays unchanged.
    edit_published = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "fresh-suite",
            "base_version": 0,
            "content": _checklist_content(name="改写已发布草稿"),
        },
    )
    assert edit_published.status_code == 409, edit_published.text
    assert edit_published.json()["code"] == "DRAFT_PUBLISHED"
    delete_published = await client.delete(f"/api/v1/suite-drafts/{draft['id']}")
    assert delete_published.status_code == 409, delete_published.text
    assert delete_published.json()["code"] == "DRAFT_PUBLISHED"
    assert (await client.get("/api/v1/suites/fresh-suite/versions/1")).json()[
        "spec"
    ] == _checklist_spec("草稿发布")

    # Preview freezes the draft revision and the target suite base version.
    existing_spec = _checklist_spec("已有清单")
    await save_suite(client, "preview-suite", existing_spec)
    preview_draft = await _create_checklist_draft(
        client,
        target_suite_id="preview-suite",
        base_version=1,
        content=_checklist_content(name="草稿版本"),
    )
    previewed = await client.put(
        f"/api/v1/suite-drafts/{preview_draft['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "preview-suite",
            "base_version": 1,
            "content": _checklist_content(name="草稿版本"),
        },
    )
    assert previewed.status_code == 200, previewed.text
    assert previewed.json()["revision"] == 2
    advanced = copy.deepcopy(existing_spec)
    advanced["name"] = "并发更新"
    await save_suite(client, "preview-suite", advanced, expected_version=1)
    stale_base = await client.post(
        f"/api/v1/suite-drafts/{preview_draft['id']}/publish",
        json={"expected_revision": 2, "expected_version": 1},
        headers={"Idempotency-Key": "preview-publish-0001"},
    )
    assert stale_base.status_code == 409, stale_base.text
    assert stale_base.json()["code"] == "VERSION_CONFLICT"
    assert stale_base.json()["field"] == "expected_version"
    assert [
        version["version"]
        for version in (await client.get("/api/v1/suites/preview-suite")).json()["versions"]
    ] == [2, 1]
    assert (await client.get(f"/api/v1/suite-drafts/{preview_draft['id']}")).json()[
        "published"
    ] is None

    # Re-previewing explicitly updates the frozen base version, then publishes.
    repreviewed = await client.put(
        f"/api/v1/suite-drafts/{preview_draft['id']}",
        json={
            "expected_revision": 2,
            "target_suite_id": "preview-suite",
            "base_version": 2,
            "content": _checklist_content(name="重新预览版本"),
        },
    )
    assert repreviewed.status_code == 200, repreviewed.text
    assert repreviewed.json()["revision"] == 3
    published_v3 = await client.post(
        f"/api/v1/suite-drafts/{preview_draft['id']}/publish",
        json={"expected_revision": 3, "expected_version": 2},
        headers={"Idempotency-Key": "preview-publish-0002"},
    )
    assert published_v3.status_code == 201, published_v3.text
    assert published_v3.json() == {"id": "preview-suite", "version": 3}
    assert (await client.get("/api/v1/suites/preview-suite/versions/3")).json()[
        "spec"
    ] == _checklist_spec("重新预览版本")
    assert [
        version["version"]
        for version in (await client.get("/api/v1/suites/preview-suite")).json()["versions"]
    ] == [3, 2, 1]

    # Incomplete drafts save but are rejected at publish without creating a version.
    incomplete = await _create_checklist_draft(
        client,
        target_suite_id="incomplete-suite",
        content=_incomplete_checklist_content(),
    )
    rejected = await client.post(
        f"/api/v1/suite-drafts/{incomplete['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "incomplete-publish-01"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"
    assert (await client.get("/api/v1/suites/incomplete-suite")).status_code == 404
    retained = (await client.get(f"/api/v1/suite-drafts/{incomplete['id']}")).json()
    assert retained["published"] is None
    assert retained["revision"] == 1


def _discovery_content(**overrides: Any) -> dict[str, Any]:
    content: dict[str, Any] = {
        "suiteId": "discovery-draft",
        "name": "发现草稿版本",
        "goal": "确认发布前后测试集版本数从零增加到一",
        "caseId": "history",
        "caseName": "测试集版本计数",
        "binding": "external_sources",
        "rows": [
            {
                "id": "ok",
                "fields": [
                    {"key": "before", "type": "int", "value": "0"},
                    {"key": "after", "type": "int", "value": "1"},
                ],
            }
        ],
        "sources": [
            {"name": "before", "fields": [{"name": "count", "type": "int"}]},
            {"name": "after", "fields": [{"name": "count", "type": "int"}]},
        ],
        "checks": [
            {
                "id": "before_empty",
                "actual": "facts.before.count",
                "op": "eq",
                "expectedMode": "literal",
                "expectedLiteral": "0",
                "expectedType": "int",
                "expectedRowKey": "",
                "block": True,
            },
            {
                "id": "after_published",
                "actual": "facts.after.count",
                "op": "eq",
                "expectedMode": "literal",
                "expectedLiteral": "1",
                "expectedType": "int",
                "expectedRowKey": "",
                "block": True,
            },
        ],
    }
    content.update(overrides)
    return content


def _discovery_spec() -> dict[str, Any]:
    return {
        "name": "发现草稿版本",
        "goal": "确认发布前后测试集版本数从零增加到一",
        "execution_binding": "external_sources",
        "cases": [
            {
                "id": "history",
                "name": "测试集版本计数",
                "rows": [{"id": "ok", "values": {"before": 0, "after": 1}}],
                "sources": {"before": {"count": "int"}, "after": {"count": "int"}},
                "checks": [
                    {
                        "id": "before_empty",
                        "actual": "facts.before.count",
                        "op": "eq",
                        "expected": 0,
                        "block": True,
                    },
                    {
                        "id": "after_published",
                        "actual": "facts.after.count",
                        "op": "eq",
                        "expected": 1,
                        "block": True,
                    },
                ],
            }
        ],
    }


async def test_stale_source_rejected(client: AsyncClient) -> None:
    exploration_goal = "核对测试集版本历史"
    exploration_steps: list[dict[str, Any]] = [
        {
            "source": "ui",
            "step": 1,
            "object": "/suites",
            "observed_at_ms": 1760000001000,
            "facts": {"action": "open", "path": "/suites"},
            "attachment_ref": None,
            "missing_reason": None,
        }
    ]
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/suites",
        goal=exploration_goal,
        stop_reason="goal_not_reached",
        steps=exploration_steps,
        missing_evidence=[],
    )
    exploration_id = seeded["exploration_id"]
    confirm1_res = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "CONFIRMED", "reason": "确认需要核对版本数"},
        headers={"Idempotency-Key": "stale-source-confirm-01"},
    )
    assert confirm1_res.status_code == 201, confirm1_res.text
    confirm1 = confirm1_res.json()
    source1 = {"exploration_id": exploration_id, "review_id": confirm1["id"]}

    incomplete_content = {
        "suiteId": "discovery-draft",
        "name": "",
        "goal": "",
        "caseId": "",
        "caseName": "",
        "binding": "",
        "rows": [],
        "sources": [],
        "checks": [],
    }
    created_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "discovery-draft",
            "base_version": 0,
            "source": source1,
            "content": incomplete_content,
        },
    )
    assert created_res.status_code == 201, created_res.text
    created = created_res.json()
    assert created["id"].startswith("draft_")
    assert created["kind"] == "discovery"
    assert created["source"] == source1
    assert created["revision"] == 1
    assert created["content"] == incomplete_content

    filtered = await client.get(
        "/api/v1/suite-drafts", params={"source_exploration_id": exploration_id}
    )
    assert filtered.status_code == 200, filtered.text
    assert filtered.json() == {"items": [created], "total": 1}
    only_checklist = await client.get("/api/v1/suite-drafts", params={"kind": "checklist"})
    assert only_checklist.json() == {"items": [], "total": 0}

    content = _discovery_content()
    updated = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "discovery-draft",
            "base_version": 0,
            "source": source1,
            "content": content,
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["revision"] == 2
    assert updated.json()["content"] == content

    # A newer non-confirmed review makes the draft source stale.
    rejected_res = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "REJECTED", "reason": "先补充证据"},
        headers={"Idempotency-Key": "stale-source-reject-01"},
    )
    assert rejected_res.status_code == 201, rejected_res.text
    stale = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "discovery-draft-publish-01"},
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["code"] == "REVIEW_NOT_CONFIRMED"
    assert stale.json()["field"] == "source.review_id"
    assert (await client.get("/api/v1/suites/discovery-draft")).status_code == 404
    assert (await client.get(f"/api/v1/suite-drafts/{created['id']}")).json()["published"] is None

    # Even when a newer confirmation exists, the draft still points at the old review.
    confirm2_res = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "CONFIRMED", "reason": "重新确认版本数"},
        headers={"Idempotency-Key": "stale-source-confirm-02"},
    )
    assert confirm2_res.status_code == 201, confirm2_res.text
    confirm2 = confirm2_res.json()
    still_stale = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "discovery-draft-publish-02"},
    )
    assert still_stale.status_code == 409, still_stale.text
    assert still_stale.json()["code"] == "REVIEW_NOT_CONFIRMED"

    source2 = {"exploration_id": exploration_id, "review_id": confirm2["id"]}
    resourced = await client.put(
        f"/api/v1/suite-drafts/{created['id']}",
        json={
            "expected_revision": 2,
            "target_suite_id": "discovery-draft",
            "base_version": 0,
            "source": source2,
            "content": content,
        },
    )
    assert resourced.status_code == 200, resourced.text
    assert resourced.json()["revision"] == 3
    assert resourced.json()["source"] == source2
    published = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 3, "expected_version": 0},
        headers={"Idempotency-Key": "discovery-draft-publish-03"},
    )
    assert published.status_code == 201, published.text
    assert published.json() == {"id": "discovery-draft", "version": 1}
    version = (await client.get("/api/v1/suites/discovery-draft/versions/1")).json()
    assert version["source"] == source2
    assert version["spec"] == _discovery_spec()
    draft_after = (await client.get(f"/api/v1/suite-drafts/{created['id']}")).json()
    assert draft_after["published"] == {"id": "discovery-draft", "version": 1}
    assert draft_after["content"] == content
    original = (await client.get(f"/api/v1/explorations/{exploration_id}")).json()
    assert original["goal"] == exploration_goal
    assert original["steps"] == exploration_steps
    assert [item["decision"] for item in original["reviews"]] == [
        "CONFIRMED",
        "REJECTED",
        "CONFIRMED",
    ]


async def test_external_discovery_window_dependency_round_trip(client: AsyncClient) -> None:
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/suites",
        goal="核对后台数量是否依赖完整观察窗口",
        stop_reason="GOAL_REACHED",
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/suites",
                "observed_at_ms": 1760000001000,
                "facts": {"action": "open", "path": "/suites"},
                "attachment_ref": None,
                "missing_reason": None,
            }
        ],
        missing_evidence=[],
    )
    exploration_id = seeded["exploration_id"]
    confirmed_res = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "CONFIRMED", "reason": "确认窗口依赖规则"},
        headers={"Idempotency-Key": "window-dependency-confirm-01"},
    )
    assert confirmed_res.status_code == 201, confirmed_res.text
    source = {"exploration_id": exploration_id, "review_id": confirmed_res.json()["id"]}
    checks = _discovery_content()["checks"]
    checks[1]["op"] = "lte"
    checks[1]["expectedLiteral"] = "1"
    checks[1]["dependsOnWindow"] = True
    content = _discovery_content(suiteId="window-external", checks=checks)

    created_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "window-external",
            "base_version": 0,
            "source": source,
            "content": content,
        },
    )
    assert created_res.status_code == 201, created_res.text
    created = created_res.json()
    assert created["content"]["checks"][1]["dependsOnWindow"] is True
    assert "dependsOnWindow" not in created["content"]["checks"][0]

    published_res = await client.post(
        f"/api/v1/suite-drafts/{created['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "window-dependency-publish-01"},
    )
    assert published_res.status_code == 201, published_res.text
    version = (await client.get("/api/v1/suites/window-external/versions/1")).json()
    spec_checks = version["spec"]["cases"][0]["checks"]
    assert spec_checks[1]["depends_on_window"] is True
    assert "depends_on_window" not in spec_checks[0]


async def test_manual_and_checklist_drafts_cannot_forge_review_source(
    client: AsyncClient,
) -> None:
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/suites",
        goal="核对手工草稿来源限制",
        stop_reason="GOAL_REACHED",
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/suites",
                "observed_at_ms": 1760000001000,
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
        json={"decision": "CONFIRMED", "reason": "确认来源限制"},
        headers={"Idempotency-Key": "forged-source-confirm-01"},
    )
    assert review_res.status_code == 201, review_res.text
    source = {"exploration_id": exploration_id, "review_id": review_res.json()["id"]}

    checklist_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "checklist",
            "target_suite_id": "forged-checklist",
            "base_version": 0,
            "source": source,
            "content": _checklist_content(),
        },
    )
    assert checklist_res.status_code == 422, checklist_res.text
    assert checklist_res.json()["field"] == "source"

    manual_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "manual",
            "target_suite_id": "forged-manual",
            "base_version": 0,
            "source": source,
            "content": {"spec": _manual_spec()},
        },
    )
    assert manual_res.status_code == 422, manual_res.text
    assert manual_res.json()["field"] == "source"

    manual = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "manual",
            "target_suite_id": "forged-manual",
            "base_version": 0,
            "content": {"spec": _manual_spec()},
        },
    )
    assert manual.status_code == 201, manual.text
    forged_update = await client.put(
        f"/api/v1/suite-drafts/{manual.json()['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "forged-manual",
            "base_version": 0,
            "source": source,
            "content": {"spec": _manual_spec()},
        },
    )
    assert forged_update.status_code == 422, forged_update.text
    assert forged_update.json()["field"] == "source"


async def test_legacy_ownerless_draft_can_be_edited_published_and_deleted(
    client: AsyncClient,
    client_factory: Any,
) -> None:
    from sqlalchemy import text

    from test_lens.identity import service as identity_service
    from test_lens.shared.db import engine

    exploration_id = "exp_legacy_drafts01"
    review_id = "rev_legacy_drafts01"
    editable_id = "draft_legacy_a01"
    deletable_id = "draft_legacy_b01"
    source = {"exploration_id": exploration_id, "review_id": review_id}
    await identity_service.create_user("bob", "bob-password-1", "usr_bob")
    bob = client_factory()
    login = await bob.post(
        "/api/v1/session", json={"username": "bob", "password": "bob-password-1"}
    )
    assert login.status_code == 200, login.text
    bob.headers["X-CSRF-Token"] = login.json()["csrf_token"]

    # 升级前遗留的无主草稿与无主来源（owner_user_id 均为 NULL）是团队历史。
    async with engine.begin() as conn:
        await conn.execute(
            text(
                "INSERT INTO explorations (id, url, goal, stop_reason, steps, "
                "missing_evidence, created_ms) VALUES (:id, :url, :goal, :stop, "
                "CAST(:steps AS jsonb), CAST('[]' AS jsonb), :created_ms)"
            ),
            {
                "id": exploration_id,
                "url": "http://127.0.0.1:9/suites",
                "goal": "核对团队历史外部事实",
                "stop": "GOAL_NOT_REACHED",
                "steps": "[]",
                "created_ms": 1760000000000,
            },
        )
        await conn.execute(
            text(
                "INSERT INTO exploration_reviews (id, exploration_id, decision, reason, "
                "created_ms) VALUES (:id, :exploration_id, 'CONFIRMED', :reason, :created_ms)"
            ),
            {
                "id": review_id,
                "exploration_id": exploration_id,
                "reason": "确认团队历史外部事实",
                "created_ms": 1760000000001,
            },
        )
        for draft_id, target, name, created_ms in (
            (editable_id, "legacy-external-facts", "团队历史草稿", 1760000000002),
            (deletable_id, "legacy-delete-me", "待删除团队历史", 1760000000003),
        ):
            await conn.execute(
                text(
                    "INSERT INTO suite_drafts (id, kind, content, target_suite_id, "
                    "base_version, revision, source_exploration_id, source_review_id, "
                    "created_ms, updated_ms) VALUES (:id, 'discovery', CAST(:content AS jsonb), "
                    ":target, 0, 1, :exploration_id, :review_id, :created_ms, :created_ms)"
                ),
                {
                    "id": draft_id,
                    "content": json.dumps(
                        _discovery_content(suiteId=target, name=name), ensure_ascii=False
                    ),
                    "target": target,
                    "exploration_id": exploration_id,
                    "review_id": review_id,
                    "created_ms": created_ms,
                },
            )

    assert (await bob.get(f"/api/v1/suite-drafts/{editable_id}")).status_code == 200
    updated_content = _discovery_content(name="团队历史草稿已更新")
    updated = await bob.put(
        f"/api/v1/suite-drafts/{editable_id}",
        json={
            "expected_revision": 1,
            "target_suite_id": "legacy-external-facts",
            "base_version": 0,
            "source": source,
            "content": updated_content,
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["revision"] == 2
    assert updated.json()["content"] == updated_content

    # 编辑不改变归属：另一名团队成员仍可发布这份团队历史草稿。
    published = await client.post(
        f"/api/v1/suite-drafts/{editable_id}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "legacy-draft-publish-01"},
    )
    assert published.status_code == 201, published.text
    assert published.json() == {"id": "legacy-external-facts", "version": 1}
    version = (await client.get("/api/v1/suites/legacy-external-facts/versions/1")).json()
    assert version["source"] == source
    assert version["spec"]["name"] == "团队历史草稿已更新"

    deleted = await bob.delete(f"/api/v1/suite-drafts/{deletable_id}")
    assert deleted.status_code == 204, deleted.text
    assert (await bob.get(f"/api/v1/suite-drafts/{deletable_id}")).status_code == 404

    # 其他账号也可以读取、修改和发布已有草稿。
    personal = await _create_checklist_draft(
        client, target_suite_id="personal-draft", content=_checklist_content(name="个人草稿")
    )
    assert (await bob.get(f"/api/v1/suite-drafts/{personal['id']}")).status_code == 200
    personal_update = await bob.put(
        f"/api/v1/suite-drafts/{personal['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "personal-draft",
            "base_version": 0,
            "content": _checklist_content(name="跨账号修改"),
        },
    )
    assert personal_update.status_code == 200, personal_update.text
    assert personal_update.json()["revision"] == 2
    personal_publish = await bob.post(
        f"/api/v1/suite-drafts/{personal['id']}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "personal-draft-publish-01"},
    )
    assert personal_publish.status_code == 201, personal_publish.text
    assert personal_publish.json() == {"id": "personal-draft", "version": 1}


def _manual_spec(name: str = "手动测试集") -> dict[str, Any]:
    return {
        "name": name,
        "goal": "确认自定义用例可以发布",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "case-1",
                "name": "打开自检页",
                "rows": [{"id": "sample-1", "values": {"input": "hello"}}],
                "steps": [
                    {
                        "id": "step-1",
                        "uses": "browser.open@1",
                        "role": "reader",
                        "args": {"path": "/selftest"},
                        "timeout_ms": 30000,
                    }
                ],
                "checks": [
                    {
                        "id": "check-1",
                        "actual": "facts.step-1.url",
                        "op": "eq",
                        "expected": "/selftest",
                        "block": True,
                    }
                ],
            }
        ],
    }


async def test_manual_draft_round_trip_and_publish_validates_spec(client: AsyncClient) -> None:
    spec = _manual_spec()
    content = {
        "spec": spec,
        "ui": {"columns": [[{"key": "input", "type": "text"}]]},
    }
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "manual",
            "target_suite_id": "manual-suite",
            "base_version": 0,
            "content": content,
        },
    )
    assert created.status_code == 201, created.text
    draft = created.json()
    assert draft["kind"] == "manual"
    assert draft["content"] == content
    assert draft["source"] is None

    updated_spec = _manual_spec("手动测试集二版")
    updated = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "manual-suite",
            "base_version": 0,
            "content": {"spec": updated_spec},
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["content"] == {"spec": updated_spec, "ui": {}}

    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 2, "expected_version": 0},
        headers={"Idempotency-Key": "manual-draft-publish-01"},
    )
    assert published.status_code == 201, published.text
    assert published.json() == {"id": "manual-suite", "version": 1}
    version = (await client.get("/api/v1/suites/manual-suite/versions/1")).json()
    assert version["spec"] == updated_spec

    invalid = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "manual",
            "target_suite_id": "invalid-manual",
            "base_version": 0,
            "content": {"spec": {"name": "缺少用例", "cases": []}},
        },
    )
    assert invalid.status_code == 201, invalid.text
    rejected = await client.post(
        f"/api/v1/suite-drafts/{invalid.json()['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "manual-draft-publish-02"},
    )
    assert rejected.status_code == 422, rejected.text
    assert (await client.get("/api/v1/suites/invalid-manual")).status_code == 404


async def test_fidelity_definitions_survive_draft_publish_and_version_readback(
    client: AsyncClient,
) -> None:
    fidelity = fixture("suite-fidelity")
    ui = {"columns": [[{"key": "expected", "type": "int"}]]}
    for index, (suite_id, spec) in enumerate(fidelity["definitions"].items()):
        content = {"spec": spec, "ui": ui}
        created = await client.post(
            "/api/v1/suite-drafts",
            json={
                "kind": "manual",
                "target_suite_id": suite_id,
                "base_version": 0,
                "content": content,
            },
        )
        assert created.status_code == 201, created.text
        draft = created.json()
        assert draft["content"] == content
        restored = await client.get(f"/api/v1/suite-drafts/{draft['id']}")
        assert restored.status_code == 200, restored.text
        assert restored.json() == draft
        updated_content = {"spec": copy.deepcopy(spec), "ui": ui}
        updated = await client.put(
            f"/api/v1/suite-drafts/{draft['id']}",
            json={
                "expected_revision": 1,
                "target_suite_id": suite_id,
                "base_version": 0,
                "content": updated_content,
            },
        )
        assert updated.status_code == 200, updated.text
        assert updated.json()["revision"] == 2
        assert updated.json()["content"] == updated_content
        published = await client.post(
            f"/api/v1/suite-drafts/{draft['id']}/publish",
            json={"expected_revision": 2, "expected_version": 0},
            headers={"Idempotency-Key": f"fidelity-draft-publish-{index}"},
        )
        assert published.status_code == 201, published.text
        assert published.json() == {"id": suite_id, "version": 1}
        version = await client.get(f"/api/v1/suites/{suite_id}/versions/1")
        assert version.status_code == 200, version.text
        assert version.json()["spec"] == spec
        stored = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
        assert stored["content"] == updated_content
        assert stored["published"] == {"id": suite_id, "version": 1}
