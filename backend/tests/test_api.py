import copy
import json
from typing import Any

from conftest import (
    create_build,
    create_environment,
    create_system,
    fixture,
    save_suite,
)
from httpx import AsyncClient
from redis.asyncio import Redis
from sqlalchemy import text

from test_lens.config import settings
from test_lens.execution.heartbeat import HEARTBEAT_KEY
from test_lens.shared.clock import now_ms
from test_lens.shared.db import engine


async def test_catalog_and_suite_validation(client: AsyncClient) -> None:
    created = await create_system(client, "checkout", "收银台", "结算系统")
    assert created["id"] == "checkout"
    assert created["description"] == "结算系统"

    duplicate = await client.post(
        "/api/v1/systems", json={"id": "checkout", "name": "重复", "description": ""}
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "SYSTEM_EXISTS"

    patched = await client.patch(
        "/api/v1/systems/checkout", json={"name": "收银台 v2", "description": "更新"}
    )
    assert patched.status_code == 200
    assert patched.json()["name"] == "收银台 v2"
    assert patched.json()["description"] == "更新"

    empty_patch = await client.patch("/api/v1/systems/checkout", json={})
    assert empty_patch.status_code == 422
    null_patch = await client.patch("/api/v1/systems/checkout", json={"name": None})
    assert null_patch.status_code == 422

    systems = (await client.get("/api/v1/systems")).json()
    assert systems["total"] == 1
    assert systems["items"][0]["name"] == "收银台 v2"

    build_v1 = await create_build(client, "checkout", "v1", "abc123")
    assert build_v1["system_id"] == "checkout"
    assert build_v1["commit"] == "abc123"
    await create_build(client, "checkout", "v2")
    duplicate_build = await client.post("/api/v1/systems/checkout/builds", json={"build": "v2"})
    assert duplicate_build.status_code == 409
    assert duplicate_build.json()["code"] == "BUILD_EXISTS"
    builds = (await client.get("/api/v1/systems/checkout/builds")).json()
    assert builds["total"] == 2
    assert {b["build"] for b in builds["items"]} == {"v1", "v2"}
    assert (await client.get("/api/v1/systems/missing/builds")).status_code == 404

    env = await create_environment(client, "sandbox")
    assert env["adapter"] == "sandbox"
    bad_adapter = await client.post(
        "/api/v1/environments",
        json={"id": "real", "name": "Real", "adapter": "http", "config": {}},
    )
    assert bad_adapter.status_code == 422
    assert bad_adapter.json()["field"] == "adapter"
    bad_config = await client.post(
        "/api/v1/environments",
        json={"id": "other", "name": "Other", "adapter": "sandbox", "config": {"x": 1}},
    )
    assert bad_config.status_code == 422
    assert bad_config.json()["field"] == "config"
    duplicate_env = await client.post(
        "/api/v1/environments",
        json={"id": "sandbox", "name": "Sandbox", "adapter": "sandbox", "config": {}},
    )
    assert duplicate_env.status_code == 409
    envs = (await client.get("/api/v1/environments")).json()
    assert envs["total"] == 1

    base = fixture("approval-suite")["spec"]
    duplicate_check = copy.deepcopy(base)
    duplicate_check["cases"][0]["checks"][1]["id"] = "state"
    res = await client.post(
        "/api/v1/suites/approval/versions",
        json={"expected_version": 0, "spec": duplicate_check},
    )
    assert res.status_code == 422
    assert res.json()["code"] == "VALIDATION_ERROR"

    unknown_op = copy.deepcopy(base)
    unknown_op["cases"][0]["steps"][0]["uses"] = "refund.unknown@1"
    res = await client.post(
        "/api/v1/suites/approval/versions",
        json={"expected_version": 0, "spec": unknown_op},
    )
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_OPERATOR"

    missing_col = copy.deepcopy(base)
    missing_col["cases"][0]["checks"][0]["expected"] = {"$": "row.missing"}
    res = await client.post(
        "/api/v1/suites/approval/versions",
        json={"expected_version": 0, "spec": missing_col},
    )
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    reserved = copy.deepcopy(base)
    reserved["cases"][0]["checks"][0]["id"] = "sys_state"
    res = await client.post(
        "/api/v1/suites/approval/versions",
        json={"expected_version": 0, "spec": reserved},
    )
    assert res.status_code == 422

    score_only = copy.deepcopy(base)
    score_only["cases"][0]["checks"] = [
        {"id": "clarity", "op": "score", "actual": "facts.audit.count"}
    ]
    res = await client.post(
        "/api/v1/suites/approval/versions",
        json={"expected_version": 0, "spec": score_only},
    )
    assert res.status_code == 422

    saved = await save_suite(client, "approval", base)
    assert saved == {"id": "approval", "version": 1}
    replay = await client.post(
        "/api/v1/suites/approval/versions",
        json={"expected_version": 0, "spec": base},
    )
    assert replay.status_code == 409
    assert replay.json()["code"] == "VERSION_CONFLICT"
    assert replay.json()["field"] == "expected_version"

    edited = copy.deepcopy(base)
    edited["name"] = "审批门槛 v2"
    edited["cases"][0]["name"] = "审批门槛 v2"
    saved_v2 = await save_suite(client, "approval", edited, expected_version=1)
    assert saved_v2 == {"id": "approval", "version": 2}

    listed = (await client.get("/api/v1/suites")).json()
    assert listed["total"] == 1
    assert listed["items"][0]["latest_version"] == 2
    assert listed["items"][0]["name"] == "审批门槛 v2"

    detail = (await client.get("/api/v1/suites/approval")).json()
    assert [v["version"] for v in detail["versions"]] == [2, 1]
    assert detail["versions"][1]["case_count"] == 1

    v1 = (await client.get("/api/v1/suites/approval/versions/1")).json()
    assert "when" not in v1["spec"]["cases"][0]["steps"][0]
    assert v1["spec"]["name"] == "审批门槛"
    assert (await client.get("/api/v1/suites/approval/versions/9")).status_code == 404
    assert (await client.get("/api/v1/suites/missing")).status_code == 404


async def test_strict_json_boundary_and_body_limit(client: AsyncClient, monkeypatch) -> None:
    duplicate_key = b'{"id":"a","id":"b","name":"x","description":""}'
    res = await client.post(
        "/api/v1/systems",
        content=duplicate_key,
        headers={"Content-Type": "application/json"},
    )
    assert res.status_code == 422
    assert res.json()["code"] == "VALIDATION_ERROR"

    invalid = await client.post(
        "/api/v1/systems",
        content=b"{not json",
        headers={"Content-Type": "application/json"},
    )
    assert invalid.status_code == 422
    assert invalid.json()["code"] == "VALIDATION_ERROR"

    monkeypatch.setattr(settings, "max_body_bytes", 16)
    big = await client.post(
        "/api/v1/systems",
        content=json.dumps({"id": "big", "name": "Big", "description": "x"}).encode(),
        headers={"Content-Type": "application/json"},
    )
    assert big.status_code == 413
    assert big.json()["code"] == "PAYLOAD_TOO_LARGE"


async def test_run_idempotency_contract_and_pending_reads(client: AsyncClient) -> None:
    await create_system(client, "checkout")
    await create_build(client, "checkout", "v1")
    build_v2 = await create_build(client, "checkout", "v2")
    await create_environment(client, "sandbox")
    await save_suite(client, "approval", fixture("approval-suite")["spec"])
    payload = {
        "system_id": "checkout",
        "build_id": build_v2["id"],
        "environment_id": "sandbox",
        "suite": {"id": "approval", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
    }
    key = "approval-v2-ci-008"

    missing_header = await client.post("/api/v1/runs", json=payload)
    assert missing_header.status_code == 422
    assert missing_header.json()["code"] == "VALIDATION_ERROR"
    assert missing_header.json()["field"] == "Idempotency-Key"

    res = await client.post("/api/v1/runs", json=payload, headers={"Idempotency-Key": key})
    assert res.status_code == 202
    run = res.json()
    assert run["state"] == "QUEUED"
    assert run["expected"] == 3
    assert run["settled"] == 0
    assert run["ended_ms"] is None
    assert run["system"] == {"id": "checkout", "name": "checkout"}
    assert run["build"] == {"id": build_v2["id"], "build": "v2", "commit": None}
    assert run["environment"] == {"id": "sandbox", "name": "Sandbox", "adapter": "sandbox"}
    assert run["suite"] == {"id": "approval", "version": 1, "name": "审批门槛"}
    assert run["selection"] == {"kind": "all"}
    assert run["source"] == {"kind": "live"}

    replay = await client.post("/api/v1/runs", json=payload, headers={"Idempotency-Key": key})
    assert replay.status_code == 202
    assert replay.json()["id"] == run["id"]

    conflict_payload = dict(
        payload,
        repeats=1,
        selection={"kind": "selected", "pairs": [{"case_id": "approval", "row_id": "low"}]},
    )
    conflict = await client.post(
        "/api/v1/runs",
        json=conflict_payload,
        headers={"Idempotency-Key": key},
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"

    listed = (await client.get("/api/v1/runs")).json()
    assert listed["total"] == 1
    assert listed["items"][0]["id"] == run["id"]

    detail = await client.get(f"/api/v1/runs/{run['id']}")
    assert detail.status_code == 200
    assert detail.json()["id"] == run["id"]

    trials = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()
    assert trials["total"] == 3
    assert [(t["row_id"], t["rep"]) for t in trials["items"]] == [
        ("edge", 1),
        ("high", 1),
        ("low", 1),
    ]
    assert all(t["state"] == "READY" and t["verdict"] is None for t in trials["items"])

    for path in (
        f"/api/v1/runs/{run['id']}/summary",
        f"/api/v1/runs/{run['id']}/reports/test",
        f"/api/v1/runs/{run['id']}/gate-decision",
    ):
        pending = await client.get(path)
        assert pending.status_code == 409, path
        assert pending.json()["code"] == "REPORT_PENDING"

    missing = await client.get("/api/v1/runs/run_doesnotexist")
    assert missing.status_code == 404
    assert missing.json()["code"] == "NOT_FOUND"
    missing_trial = await client.get("/api/v1/trials/tr_missing")
    assert missing_trial.status_code == 404
    missing_artifact = await client.get("/api/v1/artifacts/art_missing")
    assert missing_artifact.status_code == 404


async def test_selection_reference_and_validation_errors(client: AsyncClient) -> None:
    await create_system(client, "checkout")
    await create_system(client, "other")
    build_v1 = await create_build(client, "checkout", "v1")
    other_build = await create_build(client, "other", "v1")
    await create_environment(client, "sandbox")
    await save_suite(client, "approval", fixture("approval-suite")["spec"])

    base = {
        "system_id": "checkout",
        "build_id": build_v1["id"],
        "environment_id": "sandbox",
        "suite": {"id": "approval", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
    }

    async def submit(body: dict, key: str):
        return await client.post("/api/v1/runs", json=body, headers={"Idempotency-Key": key})

    dup = copy.deepcopy(base)
    dup["selection"] = {
        "kind": "selected",
        "pairs": [
            {"case_id": "approval", "row_id": "low"},
            {"case_id": "approval", "row_id": "low"},
        ],
    }
    res = await submit(dup, "select-dup-0001")
    assert res.status_code == 422

    bad_ref = copy.deepcopy(base)
    bad_ref["selection"] = {
        "kind": "selected",
        "pairs": [{"case_id": "approval", "row_id": "nope"}],
    }
    res = await submit(bad_ref, "select-bad-0001")
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    empty = copy.deepcopy(base)
    empty["selection"] = {"kind": "selected", "pairs": []}
    res = await submit(empty, "select-empty-01")
    assert res.status_code == 422

    all_with_pairs = copy.deepcopy(base)
    all_with_pairs["selection"] = {
        "kind": "all",
        "pairs": [{"case_id": "approval", "row_id": "low"}],
    }
    res = await submit(all_with_pairs, "select-all-001")
    assert res.status_code == 422

    failed_without_parent = copy.deepcopy(base)
    failed_without_parent["selection"] = {"kind": "failed"}
    res = await submit(failed_without_parent, "failed-noparent")
    assert res.status_code == 422

    missing_parent = copy.deepcopy(base)
    missing_parent["selection"] = {"kind": "failed", "parent_run_id": "run_missing"}
    res = await submit(missing_parent, "failed-missing")
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    live_with_obs = copy.deepcopy(base)
    live_with_obs["observations"] = []
    res = await submit(live_with_obs, "live-obs-0001")
    assert res.status_code == 422

    missing_system = copy.deepcopy(base)
    missing_system["system_id"] = "missing"
    res = await submit(missing_system, "missing-system")
    assert res.status_code == 422
    assert res.json()["field"] == "system_id"

    wrong_build = copy.deepcopy(base)
    wrong_build["build_id"] = other_build["id"]
    res = await submit(wrong_build, "wrong-build-01")
    assert res.status_code == 422
    assert res.json()["field"] == "build_id"

    missing_env = copy.deepcopy(base)
    missing_env["environment_id"] = "missing"
    res = await submit(missing_env, "missing-env-01")
    assert res.status_code == 422
    assert res.json()["field"] == "environment_id"

    missing_suite = copy.deepcopy(base)
    missing_suite["suite"] = {"id": "approval", "version": 99}
    res = await submit(missing_suite, "missing-suite1")
    assert res.status_code == 422
    assert res.json()["field"] == "suite"

    bad_kind = await client.get("/api/v1/runs/run_anything/reports/html")
    assert bad_kind.status_code == 422
    assert set(bad_kind.json()) == {"code", "message", "field", "retryable"}

    bad_id = await client.get("/api/v1/runs/bad%20id")
    assert bad_id.status_code == 422
    assert bad_id.json()["code"] == "VALIDATION_ERROR"

    import_base: dict[str, Any] = {
        "system_id": "checkout",
        "build_id": build_v1["id"],
        "suite": {"id": "approval", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
        "source_label": "ci-import-1",
        "observations": [
            {
                "case_id": "approval",
                "row_id": "low",
                "rep": 1,
                "source_id": "s1",
                "facts": {},
            }
        ],
    }
    no_label = copy.deepcopy(import_base)
    no_label.pop("source_label")
    res = await client.post(
        "/api/v1/runs/import", json=no_label, headers={"Idempotency-Key": "import-bad-01"}
    )
    assert res.status_code == 422

    with_env = copy.deepcopy(import_base)
    with_env["environment_id"] = "sandbox"
    res = await client.post(
        "/api/v1/runs/import", json=with_env, headers={"Idempotency-Key": "import-bad-02"}
    )
    assert res.status_code == 422

    dup_obs = copy.deepcopy(import_base)
    dup_obs["observations"].append(copy.deepcopy(dup_obs["observations"][0]))
    res = await client.post(
        "/api/v1/runs/import", json=dup_obs, headers={"Idempotency-Key": "import-bad-03"}
    )
    assert res.status_code == 422

    unknown_key = copy.deepcopy(import_base)
    unknown_key["observations"][0]["row_id"] = "unknown"
    res = await client.post(
        "/api/v1/runs/import", json=unknown_key, headers={"Idempotency-Key": "import-bad-04"}
    )
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    dup_source = copy.deepcopy(import_base)
    second = copy.deepcopy(import_base["observations"][0])
    second["row_id"] = "edge"
    second["source_id"] = "s1"
    dup_source["observations"].append(second)
    res = await client.post(
        "/api/v1/runs/import", json=dup_source, headers={"Idempotency-Key": "import-bad-05"}
    )
    assert res.status_code == 422


async def test_trial_limit_exceeded(client: AsyncClient) -> None:
    await create_system(client, "checkout")
    build = await create_build(client, "checkout", "v1")
    await create_environment(client, "sandbox")
    rows = [{"id": f"r{i}", "values": {"cents": 1}} for i in range(101)]
    spec = {
        "name": "many",
        "cases": [
            {
                "id": "many",
                "name": "many",
                "rows": rows,
                "steps": [
                    {
                        "id": "apply",
                        "uses": "refund.submit@1",
                        "role": "staff",
                        "args": {"cents": {"$": "row.cents"}},
                        "timeout_ms": 1000,
                    }
                ],
                "checks": [
                    {
                        "id": "count",
                        "actual": "facts.apply.order_id",
                        "op": "eq",
                        "expected": "ord-1",
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "many", spec)
    body = {
        "system_id": "checkout",
        "build_id": build["id"],
        "environment_id": "sandbox",
        "suite": {"id": "many", "version": 1},
        "repeats": 10,
        "selection": {"kind": "all"},
    }
    res = await client.post("/api/v1/runs", json=body, headers={"Idempotency-Key": "limit-0001"})
    assert res.status_code == 422
    assert res.json()["code"] == "LIMIT_EXCEEDED"


async def test_worker_offline_and_storage_low(client: AsyncClient, monkeypatch) -> None:
    await create_system(client, "checkout")
    await create_build(client, "checkout", "v1")
    build_v2 = await create_build(client, "checkout", "v2")
    await create_environment(client, "sandbox")
    await save_suite(client, "approval", fixture("approval-suite")["spec"])
    body = {
        "system_id": "checkout",
        "build_id": build_v2["id"],
        "environment_id": "sandbox",
        "suite": {"id": "approval", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
    }

    redis = Redis.from_url(settings.redis_url)
    await redis.delete(HEARTBEAT_KEY)
    await redis.aclose()

    offline = await client.post(
        "/api/v1/runs", json=body, headers={"Idempotency-Key": "offline-0001"}
    )
    assert offline.status_code == 503
    assert offline.json()["code"] == "WORKER_OFFLINE"
    assert offline.json()["retryable"] is True

    redis = Redis.from_url(settings.redis_url)
    await redis.set(HEARTBEAT_KEY, str(now_ms()), ex=120)
    await redis.aclose()
    created = await client.post(
        "/api/v1/runs", json=body, headers={"Idempotency-Key": "storage-base-0001"}
    )
    assert created.status_code == 202

    redis = Redis.from_url(settings.redis_url)
    await redis.delete(HEARTBEAT_KEY)
    await redis.aclose()
    replay = await client.post(
        "/api/v1/runs", json=body, headers={"Idempotency-Key": "storage-base-0001"}
    )
    assert replay.status_code == 202
    assert replay.json()["id"] == created.json()["id"]

    redis = Redis.from_url(settings.redis_url)
    await redis.set(HEARTBEAT_KEY, str(now_ms()), ex=120)
    await redis.aclose()

    monkeypatch.setattr(settings, "min_free_bytes", 10**18)
    low = await client.post(
        "/api/v1/runs", json=body, headers={"Idempotency-Key": "storage-low-0001"}
    )
    assert low.status_code == 503
    assert low.json()["code"] == "STORAGE_LOW"


async def test_immutable_catalog_and_version_rows(client: AsyncClient) -> None:
    await create_system(client, "checkout")
    build = await create_build(client, "checkout", "v1")
    await save_suite(client, "approval", fixture("approval-suite")["spec"])

    import pytest
    from sqlalchemy.exc import DBAPIError

    with pytest.raises(DBAPIError):
        async with engine.begin() as conn:
            await conn.execute(
                text("UPDATE builds SET build = 'v9' WHERE id = :id"), {"id": build["id"]}
            )
    with pytest.raises(DBAPIError):
        async with engine.begin() as conn:
            await conn.execute(text("DELETE FROM builds WHERE id = :id"), {"id": build["id"]})
    with pytest.raises(DBAPIError):
        async with engine.begin() as conn:
            await conn.execute(
                text("UPDATE suite_versions SET name = 'changed' WHERE suite_id = 'approval'")
            )
    with pytest.raises(DBAPIError):
        async with engine.begin() as conn:
            await conn.execute(text("UPDATE systems SET created_ms = 1 WHERE id = 'checkout'"))
