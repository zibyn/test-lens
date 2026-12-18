import copy
import json

from conftest import fixture
from httpx import AsyncClient
from redis.asyncio import Redis

from test_lens.config import settings
from test_lens.worker import HEARTBEAT_KEY


async def test_target_revisions_are_immutable_and_optimistic(
    client: AsyncClient,
) -> None:
    v1 = fixture("approval-target-v1")
    first = await client.post("/api/v1/targets", json=v1)
    assert first.status_code == 201
    assert first.json() == {"id": "checkout", "rev": 1}

    replay = await client.post("/api/v1/targets", json=v1)
    assert replay.status_code == 409
    body = replay.json()
    assert body["code"] == "REV_CONFLICT"
    assert body["field"] == "expected_rev"
    assert body["retryable"] is False

    v2 = fixture("approval-target-v2")
    second = await client.post("/api/v1/targets", json=v2)
    assert second.json() == {"id": "checkout", "rev": 2}

    fetched = await client.get("/api/v1/targets/checkout/2")
    assert fetched.status_code == 200
    assert fetched.json()["spec"]["build"] == "v2"
    assert fetched.json()["rev"] == 2

    listed = (await client.get("/api/v1/targets", params={"id": "checkout"})).json()
    assert listed["total"] == 2
    assert [item["rev"] for item in listed["items"]] == [2, 1]

    missing = await client.get("/api/v1/targets/checkout/9")
    assert missing.status_code == 404
    assert missing.json()["code"] == "NOT_FOUND"


async def test_suite_validation_rejects_invalid_definitions(client: AsyncClient) -> None:
    base = fixture("approval-suite")

    duplicate = copy.deepcopy(base)
    duplicate["spec"]["cases"][0]["checks"][1]["id"] = "state"
    res = await client.post("/api/v1/suites", json=duplicate)
    assert res.status_code == 422
    assert res.json()["code"] == "VALIDATION_ERROR"

    unknown_op = copy.deepcopy(base)
    unknown_op["spec"]["cases"][0]["steps"][0]["uses"] = "refund.unknown@1"
    res = await client.post("/api/v1/suites", json=unknown_op)
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_OPERATOR"

    missing_col = copy.deepcopy(base)
    missing_col["spec"]["cases"][0]["checks"][0]["expected"] = {"$": "row.missing"}
    res = await client.post("/api/v1/suites", json=missing_col)
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    reserved = copy.deepcopy(base)
    reserved["spec"]["cases"][0]["checks"][0]["id"] = "sys_state"
    res = await client.post("/api/v1/suites", json=reserved)
    assert res.status_code == 422

    score_only = copy.deepcopy(base)
    score_only["spec"]["cases"][0]["checks"] = [
        {
            "id": "clarity",
            "op": "score",
            "actual": "facts.audit.count",
        }
    ]
    res = await client.post("/api/v1/suites", json=score_only)
    assert res.status_code == 422

    bad_op = copy.deepcopy(base)
    bad_op["spec"]["cases"][0]["checks"][0]["op"] = "in"
    res = await client.post("/api/v1/suites", json=bad_op)
    assert res.status_code == 422

    ok = await client.post("/api/v1/suites", json=base)
    assert ok.status_code == 201
    assert ok.json() == {"id": "approval", "rev": 1}
    listed = await client.get("/api/v1/suites")
    assert listed.status_code == 200
    stored_step = listed.json()["items"][0]["spec"]["cases"][0]["steps"][0]
    assert "when" not in stored_step
    fetched = await client.get("/api/v1/suites/approval/1")
    assert fetched.status_code == 200
    assert "when" not in fetched.json()["spec"]["cases"][0]["steps"][0]


async def test_strict_json_boundary_and_body_limit(client: AsyncClient, monkeypatch) -> None:
    duplicate_key = b'{"id":"a","id":"b","expected_rev":0,"spec":{}}'
    res = await client.post(
        "/api/v1/targets",
        content=duplicate_key,
        headers={"Content-Type": "application/json"},
    )
    assert res.status_code == 422
    assert res.json()["code"] == "VALIDATION_ERROR"

    invalid = await client.post(
        "/api/v1/targets",
        content=b"{not json",
        headers={"Content-Type": "application/json"},
    )
    assert invalid.status_code == 422
    assert invalid.json()["code"] == "VALIDATION_ERROR"

    monkeypatch.setattr(settings, "max_body_bytes", 16)
    big = await client.post(
        "/api/v1/targets",
        content=json.dumps(fixture("approval-target-v1")).encode(),
        headers={"Content-Type": "application/json"},
    )
    assert big.status_code == 413
    assert big.json()["code"] == "PAYLOAD_TOO_LARGE"


async def test_run_idempotency_contract_and_pending_reads(client: AsyncClient) -> None:
    await client.post("/api/v1/targets", json=fixture("approval-target-v1"))
    await client.post("/api/v1/targets", json=fixture("approval-target-v2"))
    await client.post("/api/v1/suites", json=fixture("approval-suite"))
    payload = fixture("approval-run")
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
    assert run["basis_id"] is None
    assert run["parent_id"] is None
    assert run["ended_ms"] is None
    assert run["target"] == {"id": "checkout", "rev": 2}
    assert run["suite"] == {"id": "approval", "rev": 1}

    replay = await client.post("/api/v1/runs", json=payload, headers={"Idempotency-Key": key})
    assert replay.status_code == 202
    assert replay.json()["id"] == run["id"]

    conflict_payload = dict(
        payload, repeats=1, scope="selected", selection=[{"case_id": "approval", "row_id": "low"}]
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

    pending_summary = await client.get(f"/api/v1/runs/{run['id']}/summary")
    assert pending_summary.status_code == 409
    assert pending_summary.json()["code"] == "REPORT_PENDING"

    pending_report = await client.get(f"/api/v1/runs/{run['id']}/reports/test")
    assert pending_report.status_code == 409
    assert pending_report.json()["code"] == "REPORT_PENDING"

    missing = await client.get("/api/v1/runs/run_doesnotexist")
    assert missing.status_code == 404
    assert missing.json()["code"] == "NOT_FOUND"

    missing_trial = await client.get("/api/v1/trials/tr_missing")
    assert missing_trial.status_code == 404
    assert missing_trial.json()["code"] == "NOT_FOUND"

    missing_artifact = await client.get("/api/v1/artifacts/art_missing")
    assert missing_artifact.status_code == 404
    assert missing_artifact.json()["code"] == "NOT_FOUND"


async def test_scope_observations_and_reference_errors(client: AsyncClient) -> None:
    await client.post("/api/v1/targets", json=fixture("approval-target-v1"))
    await client.post("/api/v1/targets", json=fixture("approval-target-v2"))
    await client.post("/api/v1/suites", json=fixture("approval-suite"))

    async def submit(body: dict, key: str):
        return await client.post("/api/v1/runs", json=body, headers={"Idempotency-Key": key})

    base = fixture("approval-run")
    dup = copy.deepcopy(base)
    dup.update(
        scope="selected",
        selection=[
            {"case_id": "approval", "row_id": "low"},
            {"case_id": "approval", "row_id": "low"},
        ],
    )
    res = await submit(dup, "scope-dup-0001")
    assert res.status_code == 422

    bad_ref = copy.deepcopy(base)
    bad_ref.update(
        scope="selected",
        selection=[{"case_id": "approval", "row_id": "nope"}],
    )
    res = await submit(bad_ref, "scope-bad-0001")
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    empty = copy.deepcopy(base)
    empty.update(scope="selected", selection=[])
    res = await submit(empty, "scope-empty-0001")
    assert res.status_code == 422
    assert res.json()["code"] == "EMPTY_SCOPE"

    all_with_selection = copy.deepcopy(base)
    all_with_selection["selection"] = [{"case_id": "approval", "row_id": "low"}]
    res = await submit(all_with_selection, "scope-all-0001")
    assert res.status_code == 422

    import_without_obs = copy.deepcopy(base)
    import_without_obs["mode"] = "import"
    res = await submit(import_without_obs, "import-empty-0001")
    assert res.status_code == 422

    live_with_obs = copy.deepcopy(base)
    live_with_obs["observations"] = [
        {
            "case_id": "approval",
            "row_id": "low",
            "rep": 1,
            "source_id": "s1",
            "facts": {},
        }
    ]
    res = await submit(live_with_obs, "live-obs-0001")
    assert res.status_code == 422

    failed_without_parent = copy.deepcopy(base)
    failed_without_parent["scope"] = "failed"
    res = await submit(failed_without_parent, "failed-noparent-0001")
    assert res.status_code == 422

    missing_target = copy.deepcopy(base)
    missing_target["target"] = {"id": "checkout", "rev": 99}
    res = await submit(missing_target, "missing-target-0001")
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"
    assert res.json()["field"] == "target"

    bad_kind = await client.get("/api/v1/runs/run_anything/reports/html")
    assert bad_kind.status_code == 422
    assert set(bad_kind.json()) == {"code", "message", "field", "retryable"}

    bad_id = await client.get("/api/v1/runs/bad%20id")
    assert bad_id.status_code == 422
    assert bad_id.json()["code"] == "VALIDATION_ERROR"


async def test_trial_limit_exceeded(client: AsyncClient) -> None:
    await client.post("/api/v1/targets", json=fixture("approval-target-v1"))
    rows = [{"id": f"r{i}", "values": {"cents": 1}} for i in range(101)]
    suite = {
        "id": "many",
        "expected_rev": 0,
        "spec": {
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
        },
    }
    saved = await client.post("/api/v1/suites", json=suite)
    assert saved.status_code == 201, saved.text
    body = {
        "target": {"id": "checkout", "rev": 1},
        "suite": {"id": "many", "rev": 1},
        "scope": "all",
        "mode": "live",
        "repeats": 10,
    }
    res = await client.post("/api/v1/runs", json=body, headers={"Idempotency-Key": "limit-0001"})
    assert res.status_code == 422
    assert res.json()["code"] == "LIMIT_EXCEEDED"


async def test_worker_offline_and_storage_low(client: AsyncClient, monkeypatch) -> None:
    await client.post("/api/v1/targets", json=fixture("approval-target-v1"))
    await client.post("/api/v1/targets", json=fixture("approval-target-v2"))
    await client.post("/api/v1/suites", json=fixture("approval-suite"))
    body = fixture("approval-run")

    redis = Redis.from_url(settings.redis_url)
    await redis.delete(HEARTBEAT_KEY)
    await redis.aclose()

    offline = await client.post(
        "/api/v1/runs", json=body, headers={"Idempotency-Key": "offline-0001"}
    )
    assert offline.status_code == 503
    assert offline.json()["code"] == "WORKER_OFFLINE"
    assert offline.json()["retryable"] is True

    # Bring worker heartbeat back and ensure idempotent replay still works offline.
    redis = Redis.from_url(settings.redis_url)
    from test_lens.worker import now_ms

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
