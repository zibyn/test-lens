import copy
from typing import Any

from conftest import create_build, create_system, fixture, save_suite
from history_samples import seed_history_sample
from httpx import AsyncClient


def _external_spec() -> dict[str, Any]:
    return {
        "name": "订单提交核对",
        "goal": "重试后至多创建一条订单",
        "execution_binding": "external_sources",
        "cases": [
            {
                "id": "orders",
                "name": "订单与业务记录核对",
                "rows": [{"id": "order-a", "values": {"object": "订单-甲"}}],
                "sources": {"ledger": {"issued": "int"}},
                "checks": [
                    {
                        "id": "at_most_once",
                        "actual": "facts.ledger.issued",
                        "op": "lte",
                        "expected": 1,
                        "block": True,
                    }
                ],
            }
        ],
    }


async def _create_manual_draft(
    client: AsyncClient,
    spec: dict[str, Any],
    *,
    target_suite_id: str = "preview-suite",
) -> dict[str, Any]:
    res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "manual",
            "target_suite_id": target_suite_id,
            "base_version": 0,
            "content": {"spec": spec},
        },
    )
    assert res.status_code == 201, res.text
    return res.json()


async def test_preview_returns_substituted_check_results(client: AsyncClient) -> None:
    draft = await _create_manual_draft(client, _external_spec())
    res = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/preview",
        json={
            "expected_revision": 1,
            "case_id": "orders",
            "row_id": "order-a",
            "observation": {
                "source_id": "obs-1",
                "evidence": [
                    {
                        "source": "ledger",
                        "step": 1,
                        "object": "订单-甲",
                        "observed_at_ms": 1760000000000,
                        "facts": {"issued": 1},
                    }
                ],
            },
        },
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["revision"] == 1
    assert body["case_id"] == "orders"
    assert body["row_id"] == "order-a"
    assert body["rep"] == 1
    assert body["checks"] == [
        {
            "id": "at_most_once",
            "status": "PASS",
            "reason": None,
            "actual": 1,
            "expected": 1,
            "block": True,
        }
    ]
    assert body["verdict"] == "PASS"


def _two_case_spec_with_incomplete_second() -> dict[str, Any]:
    spec = _external_spec()
    spec["cases"].append(
        {
            "id": "unfinished",
            "name": "尚未补齐的用例",
            "rows": [{"id": "row-b", "values": {"object": "订单-乙"}}],
            "checks": [
                {
                    "id": "missing_evidence",
                    "actual": "facts.unknown.issued",
                    "op": "eq",
                    "expected": 1,
                    "block": True,
                }
            ],
        }
    )
    return spec


def _orders_observation() -> dict[str, Any]:
    return {
        "source_id": "obs-1",
        "evidence": [
            {
                "source": "ledger",
                "step": 1,
                "object": "订单-甲",
                "observed_at_ms": 1760000000000,
                "facts": {"issued": 1},
            }
        ],
    }


async def test_preview_selected_case_while_other_case_incomplete(client: AsyncClient) -> None:
    draft = await _create_manual_draft(client, _two_case_spec_with_incomplete_second())
    res = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/preview",
        json={
            "expected_revision": 1,
            "case_id": "orders",
            "row_id": "order-a",
            "observation": _orders_observation(),
        },
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["verdict"] == "PASS"
    assert body["publish_ready"] is False
    assert any(gap["code"] == "SUITE_NOT_READY" for gap in body["gaps"])
    suite_gap = next(gap for gap in body["gaps"] if gap["code"] == "SUITE_NOT_READY")
    assert "不具备整集发布条件" in suite_gap["message"]

    # Selecting the unfinished case itself is rejected rather than borrowing another case.
    rejected = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/preview",
        json={
            "expected_revision": 1,
            "case_id": "unfinished",
            "row_id": "row-b",
            "observation": {
                "source_id": "obs-2",
                "facts": {"unknown": {"issued": 1}},
            },
        },
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"

    # Missing selected row is rejected and never replaced by another row.
    missing = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/preview",
        json={
            "expected_revision": 1,
            "case_id": "orders",
            "row_id": "not-there",
            "observation": _orders_observation(),
        },
    )
    assert missing.status_code == 422, missing.text
    assert missing.json()["field"] == "row_id"

    # Another case can also be incomplete at the definition-schema level.
    schema_incomplete = _external_spec()
    schema_incomplete["cases"].append(
        {
            "id": "empty-case",
            "name": "尚未定义检查项的用例",
            "rows": [{"id": "row-c", "values": {"object": "订单-丙"}}],
            "checks": [],
        }
    )
    second = await _create_manual_draft(
        client, schema_incomplete, target_suite_id="preview-schema-incomplete"
    )
    res = await client.post(
        f"/api/v1/suite-drafts/{second['id']}/preview",
        json={
            "expected_revision": 1,
            "case_id": "orders",
            "row_id": "order-a",
            "observation": _orders_observation(),
        },
    )
    assert res.status_code == 200, res.text
    assert res.json()["publish_ready"] is False


async def test_preview_marks_invalid_target_suite_id_as_not_publish_ready(
    client: AsyncClient,
) -> None:
    for index, target_suite_id in enumerate(("", "invalid target-id")):
        draft = await _create_manual_draft(
            client, _external_spec(), target_suite_id=target_suite_id
        )
        res = await client.post(
            f"/api/v1/suite-drafts/{draft['id']}/preview",
            json={
                "expected_revision": 1,
                "case_id": "orders",
                "row_id": "order-a",
                "observation": _orders_observation(),
            },
        )
        assert res.status_code == 200, res.text
        body = res.json()
        assert body["publish_ready"] is False, (index, body)
        gap = next(gap for gap in body["gaps"] if gap["code"] == "SUITE_NOT_READY")
        assert "target_suite_id" in gap["message"]


def _assistant_spec() -> dict[str, Any]:
    return copy.deepcopy(fixture("assistant-outcomes")["suite"]["spec"])


def _assistant_observations(spec: dict[str, Any]) -> list[dict[str, Any]]:
    case = spec["cases"][0]
    by_row = {
        "ex-01-created-once": {"facts": {"issued_count": 1}, "window": "complete"},
        "ex-02-created-zero": {"facts": {"issued_count": 0}, "window": "complete"},
        "ex-03-created-twice": {"facts": {"issued_count": 2}, "window": "complete"},
        "ex-04-missing-window": {
            "facts": {},
            "window": "incomplete",
            "missing": True,
        },
    }
    observations: list[dict[str, Any]] = []
    for index, row in enumerate(case["rows"]):
        obj = row["values"]["object"]
        plan = by_row[row["id"]]
        business: dict[str, Any] = {
            "source": "business",
            "step": 2,
            "object": obj,
            "observed_at_ms": 1760000500001 + index,
            "facts": plan["facts"],
            "window_completeness": plan["window"],
        }
        if plan.get("missing"):
            business.update(
                {
                    "missing_reason": "业务记录缺失",
                    "missing_target": "fact",
                    "missing_fact_fields": ["issued_count"],
                }
            )
        observations.append(
            {
                "case_id": case["id"],
                "row_id": row["id"],
                "rep": 1,
                "source_id": f"obs-{row['id']}",
                "evidence": [
                    {
                        "source": "assistant",
                        "step": 1,
                        "object": obj,
                        "observed_at_ms": 1760000500000 + index,
                        "facts": {"claim_created": True},
                    },
                    business,
                ],
            }
        )
    return observations


async def _formal_import(
    client: AsyncClient,
    spec: dict[str, Any],
    observations: list[dict[str, Any]],
    *,
    key: str,
    selected: list[tuple[str, str]] | None = None,
) -> dict[str, dict[str, Any]]:
    system_id = f"sys_{key}"
    suite_id = f"suite_{key}"
    await create_system(client, system_id)
    build = await create_build(client, system_id, "bld_preview")
    await save_suite(client, suite_id, spec)
    if selected is None:
        selection: dict[str, Any] = {"kind": "all"}
    else:
        selection = {
            "kind": "selected",
            "pairs": [{"case_id": case_id, "row_id": row_id} for case_id, row_id in selected],
        }
    res = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": system_id,
            "build_id": build["id"],
            "suite": {"id": suite_id, "version": 1},
            "repeats": 1,
            "selection": selection,
            "source_label": key,
            "observations": observations,
        },
        headers={"Idempotency-Key": key},
    )
    assert res.status_code == 202, res.text
    run = res.json()
    trials = (await client.get(f"/api/v1/runs/{run['id']}/trials?limit=100")).json()["items"]
    details: dict[str, dict[str, Any]] = {}
    for trial in trials:
        detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
        details[trial["row_id"]] = {
            "verdict": trial["verdict"],
            "reason": trial["reason"],
            "blocked": detail["result"]["blocked"],
            "checks": detail["result"]["checks"],
        }
    return details


def _preview_body(
    revision: int,
    observation: dict[str, Any],
    *,
    case_id: str | None = None,
    row_id: str | None = None,
) -> dict[str, Any]:
    return {
        "expected_revision": revision,
        "case_id": case_id if case_id is not None else observation["case_id"],
        "row_id": row_id if row_id is not None else observation["row_id"],
        "observation": observation,
    }


async def _preview(client: AsyncClient, draft_id: str, body: dict[str, Any]):
    return await client.post(f"/api/v1/suite-drafts/{draft_id}/preview", json=body)


async def test_preview_matches_formal_import_for_external_window_cases(
    client: AsyncClient,
) -> None:
    spec = _assistant_spec()
    draft = await _create_manual_draft(client, spec, target_suite_id="preview-external")
    observations = _assistant_observations(spec)
    formal = await _formal_import(client, spec, observations, key="preview-formal-external-01")
    for observation in observations:
        res = await _preview(client, draft["id"], _preview_body(1, observation))
        assert res.status_code == 200, res.text
        body = res.json()
        expected = formal[observation["row_id"]]
        assert body["verdict"] == expected["verdict"], observation["row_id"]
        assert body["reason"] == expected["reason"], observation["row_id"]
        assert body["blocked"] == expected["blocked"], observation["row_id"]
        assert body["checks"] == expected["checks"], observation["row_id"]
        assert body["publish_ready"] is True
        assert body["values"] == {
            "object": next(
                row["values"]["object"]
                for row in spec["cases"][0]["rows"]
                if row["id"] == observation["row_id"]
            )
        }
    assert {row_id: value["verdict"] for row_id, value in formal.items()} == {
        "ex-01-created-once": "PASS",
        "ex-02-created-zero": "FAIL",
        "ex-03-created-twice": "FAIL",
        "ex-04-missing-window": "UNKNOWN",
    }

    # Unverified and incomplete windows stay UNKNOWN and match formal import.
    base = copy.deepcopy(observations[0])
    incomplete = copy.deepcopy(base)
    business = next(item for item in incomplete["evidence"] if item["source"] == "business")
    business["window_completeness"] = "incomplete"
    formal_incomplete = await _formal_import(
        client,
        spec,
        [incomplete],
        key="preview-formal-window-incomplete",
        selected=[("assistant-outcomes", incomplete["row_id"])],
    )
    res = await _preview(client, draft["id"], _preview_body(1, incomplete))
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["verdict"] == "UNKNOWN"
    assert body["reason"] == "WINDOW_INCOMPLETE"
    assert body["checks"] == formal_incomplete[incomplete["row_id"]]["checks"]
    assert any(gap["code"] == "WINDOW_INCOMPLETE" for gap in body["gaps"])

    undeclared = copy.deepcopy(base)
    business = next(item for item in undeclared["evidence"] if item["source"] == "business")
    business.pop("window_completeness", None)
    formal_unknown = await _formal_import(
        client,
        spec,
        [undeclared],
        key="preview-formal-window-unknown",
        selected=[("assistant-outcomes", undeclared["row_id"])],
    )
    res = await _preview(client, draft["id"], _preview_body(1, undeclared))
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["verdict"] == "UNKNOWN"
    assert body["reason"] == "WINDOW_UNKNOWN"
    assert body["checks"] == formal_unknown[undeclared["row_id"]]["checks"]


def _steps_spec() -> dict[str, Any]:
    return {
        "name": "步骤输出核对",
        "goal": "核对已采集的步骤输出",
        "execution_binding": "steps",
        "cases": [
            {
                "id": "lookup",
                "name": "构建查询结果核对",
                "rows": [
                    {
                        "id": "row-a",
                        "values": {"object": "订单-甲", "expected_build": "v1"},
                    }
                ],
                "steps": [
                    {
                        "id": "lookup",
                        "uses": "catalog.lookup@1",
                        "role": "reader",
                        "args": {"system_id": "preview-system", "build_id": "bld_preview"},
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


async def test_preview_matches_formal_import_for_step_source_facts(
    client: AsyncClient,
) -> None:
    spec = _steps_spec()
    draft = await _create_manual_draft(client, spec, target_suite_id="preview-steps")
    observation = {
        "case_id": "lookup",
        "row_id": "row-a",
        "rep": 1,
        "source_id": "collected-1",
        "facts": {"lookup": {"found": True, "build": "v1"}},
    }
    formal = await _formal_import(
        client,
        spec,
        [observation],
        key="preview-formal-steps-01",
        selected=[("lookup", "row-a")],
    )
    res = await _preview(client, draft["id"], _preview_body(1, observation))
    assert res.status_code == 200, res.text
    body = res.json()
    expected = formal["row-a"]
    assert body["verdict"] == expected["verdict"] == "PASS"
    assert body["checks"] == expected["checks"]
    assert body["checks"][1]["expected"] == "v1"
    assert body["checks"][1]["actual"] == "v1"

    # A step case still rejects external evidence lists.
    invalid = {
        "case_id": "lookup",
        "row_id": "row-a",
        "rep": 1,
        "evidence": [
            {
                "source": "lookup",
                "step": 1,
                "object": "订单-甲",
                "observed_at_ms": 1760000000000,
                "facts": {"found": True},
            }
        ],
    }
    res = await _preview(client, draft["id"], _preview_body(1, invalid))
    assert res.status_code == 422, res.text
    assert res.json()["code"] == "VALIDATION_ERROR"


async def test_preview_rejects_expired_revision_published_draft_and_client_verdict(
    client: AsyncClient, client_factory: Any
) -> None:
    draft = await _create_manual_draft(client, _external_spec())
    observation = _orders_observation()

    conflict = await _preview(
        client, draft["id"], _preview_body(2, observation, case_id="orders", row_id="order-a")
    )
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["code"] == "REVISION_CONFLICT"
    assert conflict.json()["field"] == "expected_revision"

    forged = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/preview",
        json={
            "expected_revision": 1,
            "case_id": "orders",
            "row_id": "order-a",
            "verdict": "PASS",
            "observation": observation,
        },
    )
    assert forged.status_code == 422, forged.text
    assert forged.json()["code"] == "VALIDATION_ERROR"

    forged_observation = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/preview",
        json={
            "expected_revision": 1,
            "case_id": "orders",
            "row_id": "order-a",
            "observation": {**observation, "status": "PASS"},
        },
    )
    assert forged_observation.status_code == 422, forged_observation.text

    wrong_case = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/preview",
        json={
            "expected_revision": 1,
            "case_id": "other-case",
            "row_id": "order-a",
            "observation": observation,
        },
    )
    assert wrong_case.status_code == 422, wrong_case.text
    assert wrong_case.json()["field"] == "case_id"

    wrong_observation_identity = await _preview(
        client,
        draft["id"],
        {
            "expected_revision": 1,
            "case_id": "orders",
            "row_id": "order-a",
            "observation": {
                **observation,
                "case_id": "other-case",
                "row_id": "other-row",
                "rep": 1,
            },
        },
    )
    assert wrong_observation_identity.status_code == 422, wrong_observation_identity.text

    second_rep = await _preview(
        client,
        draft["id"],
        {
            "expected_revision": 1,
            "case_id": "orders",
            "row_id": "order-a",
            "observation": {**observation, "case_id": "orders", "row_id": "order-a", "rep": 2},
        },
    )
    assert second_rep.status_code == 422, second_rep.text

    unauthorized = client_factory()
    denied = await _preview(
        unauthorized, draft["id"], _preview_body(1, observation, case_id="orders", row_id="order-a")
    )
    assert denied.status_code == 401, denied.text

    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 1, "expected_version": 0},
        headers={"Idempotency-Key": "preview-publish-reject-01"},
    )
    assert published.status_code == 201, published.text
    after_publish = await _preview(
        client, draft["id"], _preview_body(1, observation, case_id="orders", row_id="order-a")
    )
    assert after_publish.status_code == 409, after_publish.text
    assert after_publish.json()["code"] == "DRAFT_PUBLISHED"


def _discovery_content() -> dict[str, Any]:
    return {
        "suiteId": "preview-discovery",
        "name": "发现草稿试判",
        "goal": "确认发现草稿的外部来源规则可试判",
        "caseId": "history",
        "caseName": "版本数量核对",
        "binding": "external_sources",
        "rows": [
            {
                "id": "row-a",
                "fields": [{"key": "object", "type": "text", "value": "订单-甲"}],
            }
        ],
        "sources": [{"name": "ledger", "fields": [{"name": "issued", "type": "int"}]}],
        "checks": [
            {
                "id": "at_most_once",
                "actual": "facts.ledger.issued",
                "op": "lte",
                "expectedMode": "literal",
                "expectedLiteral": "1",
                "expectedType": "int",
                "expectedRowKey": "",
                "block": True,
            }
        ],
    }


async def test_preview_rejects_stale_discovery_source(client: AsyncClient) -> None:
    seeded = await seed_history_sample(
        url="http://127.0.0.1:9/suites",
        goal="核对发现草稿来源",
        stop_reason="goal_not_reached",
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
    confirmed = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "CONFIRMED", "reason": "确认用于试判"},
        headers={"Idempotency-Key": "preview-discovery-confirm-01"},
    )
    assert confirmed.status_code == 201, confirmed.text
    source = {"exploration_id": exploration_id, "review_id": confirmed.json()["id"]}
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "discovery",
            "target_suite_id": "preview-discovery",
            "base_version": 0,
            "source": source,
            "content": _discovery_content(),
        },
    )
    assert created.status_code == 201, created.text
    draft = created.json()
    observation = {
        "source_id": "obs-discovery-1",
        "evidence": [
            {
                "source": "ledger",
                "step": 1,
                "object": "订单-甲",
                "observed_at_ms": 1760000002000,
                "facts": {"issued": 1},
            }
        ],
    }
    ok = await _preview(
        client,
        draft["id"],
        {
            "expected_revision": 1,
            "case_id": "history",
            "row_id": "row-a",
            "observation": observation,
        },
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["verdict"] == "PASS"
    assert ok.json()["sources"] == {"ledger": {"issued": "int"}}

    rejected = await client.post(
        f"/api/v1/explorations/{exploration_id}/reviews",
        json={"decision": "NEEDS_EVIDENCE", "reason": "先补充证据"},
        headers={"Idempotency-Key": "preview-discovery-reject-01"},
    )
    assert rejected.status_code == 201, rejected.text
    stale = await _preview(
        client,
        draft["id"],
        {
            "expected_revision": 1,
            "case_id": "history",
            "row_id": "row-a",
            "observation": observation,
        },
    )
    assert stale.status_code == 409, stale.text
    assert stale.json()["code"] == "REVIEW_NOT_CONFIRMED"
    assert stale.json()["field"] == "source.review_id"
    assert (await client.get("/api/v1/suites/preview-discovery")).status_code == 404


async def _formal_import_error(
    client: AsyncClient,
    spec: dict[str, Any],
    observations: list[dict[str, Any]],
    *,
    key: str,
) -> dict[str, Any]:
    system_id = f"sys_{key}"
    suite_id = f"suite_{key}"
    await create_system(client, system_id)
    build = await create_build(client, system_id, "bld_preview")
    await save_suite(client, suite_id, spec)
    res = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": system_id,
            "build_id": build["id"],
            "suite": {"id": suite_id, "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": key,
            "observations": observations,
        },
        headers={"Idempotency-Key": key},
    )
    assert res.status_code == 422, res.text
    return res.json()


async def test_preview_rejects_wrong_object_and_invalid_type_like_formal_import(
    client: AsyncClient,
) -> None:
    spec = _assistant_spec()
    draft = await _create_manual_draft(client, spec, target_suite_id="preview-invalid")
    base = _assistant_observations(spec)[0]

    wrong_object = copy.deepcopy(base)
    business = next(item for item in wrong_object["evidence"] if item["source"] == "business")
    business["object"] = "研究任务-其他"
    preview_res = await _preview(client, draft["id"], _preview_body(1, wrong_object))
    assert preview_res.status_code == 422, preview_res.text
    formal_res = await _formal_import_error(
        client, spec, [wrong_object], key="preview-formal-wrong-object-01"
    )
    assert preview_res.json() == formal_res

    wrong_type = copy.deepcopy(base)
    business = next(item for item in wrong_type["evidence"] if item["source"] == "business")
    business["facts"] = {"issued_count": "1"}
    preview_res = await _preview(client, draft["id"], _preview_body(1, wrong_type))
    assert preview_res.status_code == 422, preview_res.text
    formal_res = await _formal_import_error(
        client, spec, [wrong_type], key="preview-formal-wrong-type-01"
    )
    assert preview_res.json() == formal_res
    assert preview_res.json()["code"] == "VALIDATION_ERROR"

    # Preview rejects without creating any run.
    assert (await client.get("/api/v1/runs")).json()["total"] == 0
    retained = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
    assert retained == draft


async def test_preview_checklist_draft_compiles_and_substitutes_row_expected(
    client: AsyncClient,
) -> None:
    content = {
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
    created = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "checklist",
            "target_suite_id": "preview-checklist",
            "base_version": 0,
            "content": content,
        },
    )
    assert created.status_code == 201, created.text
    draft = created.json()
    res = await _preview(
        client,
        draft["id"],
        {
            "expected_revision": 1,
            "case_id": "history",
            "row_id": "sample-1",
            "observation": {
                "source_id": "collected-checklist-1",
                "facts": {"lookup": {"found": True, "build": "v1", "query": {}}},
            },
        },
    )
    assert res.status_code == 200, res.text
    body = res.json()
    assert body["verdict"] == "PASS"
    assert body["publish_ready"] is True
    assert [check["id"] for check in body["checks"]] == ["found", "build_matches"]
    assert body["checks"][1]["expected"] == "v1"
    assert body["checks"][1]["actual"] == "v1"

    incomplete = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "checklist",
            "target_suite_id": "preview-checklist-incomplete",
            "base_version": 0,
            "content": {
                "name": "未完成清单",
                "goal": "",
                "samples": [{"id": "sample-1", "systemId": "", "buildId": "", "expectedBuild": ""}],
            },
        },
    )
    assert incomplete.status_code == 201, incomplete.text
    rejected = await _preview(
        client,
        incomplete.json()["id"],
        {
            "expected_revision": 1,
            "case_id": "history",
            "row_id": "sample-1",
            "observation": {"source_id": "collected-1", "facts": {"lookup": {"found": True}}},
        },
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"
    assert (await client.get("/api/v1/suites/preview-checklist")).status_code == 404


async def test_preview_produces_no_version_run_report_or_worker_task(
    client: AsyncClient,
) -> None:
    from redis.asyncio import Redis
    from sqlalchemy import text

    from test_lens.config import settings
    from test_lens.shared.db import engine

    spec = _assistant_spec()
    draft = await _create_manual_draft(client, spec, target_suite_id="preview-no-effect")
    observation = _assistant_observations(spec)[0]

    async def redis_snapshot() -> dict[str, tuple[str, Any]]:
        redis = Redis.from_url(settings.redis_url)
        try:
            snapshot: dict[str, tuple[str, Any]] = {}
            for raw_key in sorted(await redis.keys("*")):
                key = raw_key if isinstance(raw_key, str) else raw_key.decode()
                raw_kind = await redis.type(key)
                kind = raw_kind if isinstance(raw_kind, str) else raw_kind.decode()
                if kind == "string":
                    value: Any = await redis.get(key)
                elif kind == "stream":
                    value = await redis.xlen(key)
                elif kind == "list":
                    value = await redis.llen(key)
                elif kind == "set":
                    value = await redis.scard(key)
                elif kind == "zset":
                    value = await redis.zcard(key)
                elif kind == "hash":
                    value = await redis.hlen(key)
                else:
                    value = kind
                snapshot[key] = (kind, value)
            return snapshot
        finally:
            await redis.aclose()

    async def table_counts() -> dict[str, int]:
        tables = (
            "suite_versions",
            "suites",
            "runs",
            "trials",
            "attempts",
            "trial_results",
            "observations",
            "findings",
            "reports",
            "summaries",
            "comparisons",
            "browser_sessions",
            "artifacts",
        )
        async with engine.connect() as conn:
            return {
                table: int(await conn.scalar(text(f"SELECT count(*) FROM {table}")))  # noqa: S608
                for table in tables
            }

    redis_before = await redis_snapshot()
    counts_before = await table_counts()
    res = await _preview(client, draft["id"], _preview_body(1, observation))
    assert res.status_code == 200, res.text
    assert res.json()["verdict"] == "PASS"
    assert await redis_snapshot() == redis_before
    assert await table_counts() == counts_before
    retained = (await client.get(f"/api/v1/suite-drafts/{draft['id']}")).json()
    assert retained == draft
    assert retained["published"] is None
    assert (await client.get("/api/v1/suites")).json()["total"] == 0
    assert (await client.get("/api/v1/runs")).json()["total"] == 0
