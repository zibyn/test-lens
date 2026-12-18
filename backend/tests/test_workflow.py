import asyncio
import copy
import hashlib
import json

from conftest import fixture
from httpx import AsyncClient

from test_lens.worker import drain_run


async def save_target(client: AsyncClient, name: str) -> dict:
    res = await client.post("/api/v1/targets", json=fixture(name))
    assert res.status_code == 201, res.text
    return res.json()


async def save_suite(client: AsyncClient, name: str) -> dict:
    res = await client.post("/api/v1/suites", json=fixture(name))
    assert res.status_code == 201, res.text
    return res.json()


async def start_run(client: AsyncClient, payload: dict, key: str):
    return await client.post("/api/v1/runs", json=payload, headers={"Idempotency-Key": key})


async def artifact_json(client: AsyncClient, url: str) -> dict:
    res = await client.get(url)
    assert res.status_code == 200, res.text
    return json.loads(res.content.decode("utf-8"))


async def test_e01_to_e06_approval_and_handoff_flow(client: AsyncClient) -> None:
    # E01: revisions and replay conflict
    await save_target(client, "approval-target-v1")
    await save_target(client, "approval-target-v2")
    await save_target(client, "approval-target-v3")
    await save_suite(client, "approval-suite")
    replay = await client.post("/api/v1/targets", json=fixture("approval-target-v1"))
    assert replay.status_code == 409

    # E02/E03: idempotent full run against checkout v2; suite edited mid-run
    payload = fixture("approval-run")
    created = await start_run(client, payload, "approval-v2-ci-008")
    assert created.status_code == 202, created.text
    run_b = created.json()
    # Edit the suite after the run was frozen.
    edited = fixture("approval-suite")
    edited["expected_rev"] = 1
    edited["spec"]["name"] = "审批门槛 v2"
    edited["spec"]["cases"][0]["name"] = "审批门槛 v2"
    edit_res = await client.post("/api/v1/suites", json=edited)
    assert edit_res.status_code == 201
    assert edit_res.json() == {"id": "approval", "rev": 2}

    await drain_run(run_b["id"])
    detail = (await client.get(f"/api/v1/runs/{run_b['id']}")).json()
    assert detail["state"] == "FINISHED"
    replay_done = await start_run(client, payload, "approval-v2-ci-008")
    assert replay_done.status_code == 202
    assert replay_done.json()["id"] == run_b["id"]
    assert replay_done.json()["state"] == "FINISHED"
    assert detail["settled"] == 3
    assert detail["expected"] == 3
    assert detail["ended_ms"] is not None

    trials = (await client.get(f"/api/v1/runs/{run_b['id']}/trials")).json()["items"]
    verdicts = {(t["case_id"], t["row_id"]): t["verdict"] for t in trials}
    assert verdicts == {
        ("approval", "low"): "PASS",
        ("approval", "edge"): "FAIL",
        ("approval", "high"): "PASS",
    }
    edge = next(t for t in trials if t["row_id"] == "edge")
    edge_detail = (await client.get(f"/api/v1/trials/{edge['id']}")).json()
    assert edge_detail["row"]["values"]["cents"] == 100000
    assert edge_detail["result"]["blocked"] is True
    failed_checks = [c for c in edge_detail["result"]["checks"] if c["status"] == "FAIL"]
    assert {c["id"] for c in failed_checks} == {"state", "unique"}
    assert all(c["block"] for c in failed_checks)
    assert len(edge_detail["attempts"]) == 1
    assert edge_detail["attempts"][0]["state"] == "COMPLETED"
    assert edge_detail["attempts"][0]["dispatched_ms"] is not None
    assert edge_detail["artifacts"]
    artifact = edge_detail["artifacts"][0]
    artifact_res = await client.get(f"/api/v1/artifacts/{artifact['id']}")
    assert artifact_res.status_code == 200
    assert len(artifact_res.content) == artifact["bytes"]
    assert hashlib.sha256(artifact_res.content).hexdigest() == artifact["sha256"]
    trace = json.loads(artifact_res.content.decode("utf-8"))
    assert [step["step_id"] for step in trace["steps"]] == ["apply", "audit"]
    assert all(step["status"] == "OK" for step in trace["steps"])

    summary = (await client.get(f"/api/v1/runs/{run_b['id']}/summary")).json()
    assert summary["totals"] == {
        "planned": 3,
        "passed": 2,
        "failed": 1,
        "unknown": 0,
        "blocked": 1,
        "stable": 2,
        "rows": 3,
    }
    assert summary["decision"] == "BLOCKED"
    assert summary["by_case"]["approval"]["planned"] == 3

    test_report = await client.get(f"/api/v1/runs/{run_b['id']}/reports/test")
    analysis_report = await client.get(f"/api/v1/runs/{run_b['id']}/reports/analysis")
    assert test_report.status_code == 200
    assert test_report.headers["content-type"].startswith("text/markdown")
    assert "checkout" in test_report.text and "v2" in test_report.text
    assert edge["id"] in test_report.text
    assert analysis_report.status_code == 200
    assert "BLOCKED" in analysis_report.text
    assert "approval" in analysis_report.text
    assert "edge" in analysis_report.text

    original_detail = detail
    original_trials = trials
    original_summary = summary
    original_test = test_report.text
    original_analysis = analysis_report.text

    # E04: retest only failed rows on v3
    retest_payload = fixture("approval-retest")
    retest_payload["parent_id"] = run_b["id"]
    retest = await start_run(client, retest_payload, "approval-retest-01")
    assert retest.status_code == 202, retest.text
    retest_run = retest.json()
    assert retest_run["expected"] == 1
    assert retest_run["parent_id"] == run_b["id"]
    await drain_run(retest_run["id"])
    retest_trials = (await client.get(f"/api/v1/runs/{retest_run['id']}/trials")).json()["items"]
    assert [(t["row_id"], t["verdict"]) for t in retest_trials] == [("edge", "PASS")]
    retest_summary = (await client.get(f"/api/v1/runs/{retest_run['id']}/summary")).json()
    assert retest_summary["totals"]["planned"] == 1
    assert retest_summary["totals"]["passed"] == 1
    assert retest_summary["decision"] == "CLEAR"

    # Original run, trials and reports remain unchanged.
    assert (await client.get(f"/api/v1/runs/{run_b['id']}")).json() == original_detail
    assert (await client.get(f"/api/v1/runs/{run_b['id']}/trials")).json()[
        "items"
    ] == original_trials
    assert (await client.get(f"/api/v1/runs/{run_b['id']}/summary")).json() == original_summary
    assert (await client.get(f"/api/v1/runs/{run_b['id']}/reports/test")).text == original_test
    assert (
        await client.get(f"/api/v1/runs/{run_b['id']}/reports/analysis")
    ).text == original_analysis

    # E05: partial retest cannot be paired with the full baseline
    partial_basis = copy.deepcopy(retest_payload)
    partial_basis["basis_id"] = run_b["id"]
    mismatch = await start_run(client, partial_basis, "approval-partial-basis")
    assert mismatch.status_code == 422
    assert mismatch.json()["code"] == "BASIS_MISMATCH"
    assert mismatch.json()["field"] == "basis_id"

    compare_payload = fixture("approval-compare")
    compare_payload["basis_id"] = run_b["id"]
    compare = await start_run(client, compare_payload, "approval-compare-01")
    assert compare.status_code == 202, compare.text
    compare_run = compare.json()
    await drain_run(compare_run["id"])
    compare_summary = (await client.get(f"/api/v1/runs/{compare_run['id']}/summary")).json()
    assert compare_summary["totals"]["passed"] == 3
    assert compare_summary["totals"]["failed"] == 0
    assert compare_summary["decision"] == "CLEAR"
    assert compare_summary["basis_id"] == run_b["id"]
    assert compare_summary["changes"] == [
        {
            "case_id": "approval",
            "row_id": "edge",
            "before": "UNSTABLE",
            "after": "STABLE",
        }
    ]

    # E06: conditional review handoff on v3
    handoff_saved = await client.post("/api/v1/suites", json=fixture("handoff-suite"))
    assert handoff_saved.status_code == 201, handoff_saved.text
    handoff_payload = {
        "target": {"id": "checkout", "rev": 3},
        "suite": {"id": "handoff", "rev": 1},
        "scope": "all",
        "mode": "live",
        "repeats": 1,
    }
    handoff = await start_run(client, handoff_payload, "handoff-v3-0001")
    assert handoff.status_code == 202, handoff.text
    handoff_run = handoff.json()
    await drain_run(handoff_run["id"])
    handoff_trials = (await client.get(f"/api/v1/runs/{handoff_run['id']}/trials")).json()["items"]
    by_row = {t["row_id"]: t for t in handoff_trials}
    small_detail = (await client.get(f"/api/v1/trials/{by_row['small']['id']}")).json()
    large_detail = (await client.get(f"/api/v1/trials/{by_row['large']['id']}")).json()
    assert small_detail["result"]["facts"]["audit"] == {
        "state": "ISSUED",
        "count": 1,
        "was_reviewed": False,
        "issued_before_required_review": False,
    }
    assert large_detail["result"]["facts"]["audit"] == {
        "state": "ISSUED",
        "count": 1,
        "was_reviewed": True,
        "issued_before_required_review": False,
    }
    small_trace = await artifact_json(
        client, f"/api/v1/artifacts/{small_detail['artifacts'][0]['id']}"
    )
    large_trace = await artifact_json(
        client, f"/api/v1/artifacts/{large_detail['artifacts'][0]['id']}"
    )
    assert {s["step_id"]: s["status"] for s in small_trace["steps"]} == {
        "apply": "OK",
        "review": "SKIPPED",
        "audit": "OK",
    }
    assert {s["step_id"]: s["status"] for s in large_trace["steps"]} == {
        "apply": "OK",
        "review": "OK",
        "audit": "OK",
    }
    handoff_summary = (await client.get(f"/api/v1/runs/{handoff_run['id']}/summary")).json()
    assert handoff_summary["totals"]["passed"] == 2
    assert handoff_summary["decision"] == "CLEAR"


async def test_e07_e08_agent_import_flow(client: AsyncClient) -> None:
    await save_target(client, "agent-target-v1")
    await save_target(client, "agent-target-v2")
    await save_suite(client, "agent-suite")

    import_v1 = fixture("agent-import-v1")
    first = await start_run(client, import_v1, "agent-import-v1-1")
    assert first.status_code == 202, first.text
    run_a = first.json()
    await drain_run(run_a["id"])
    summary_a = (await client.get(f"/api/v1/runs/{run_a['id']}/summary")).json()
    assert summary_a["totals"]["planned"] == 9
    assert summary_a["totals"]["passed"] == 6
    assert summary_a["totals"]["failed"] == 3
    assert summary_a["decision"] == "BLOCKED"

    import_v2 = fixture("agent-import-v2")
    import_v2["basis_id"] = run_a["id"]
    second = await start_run(client, import_v2, "agent-import-v2-1")
    assert second.status_code == 202, second.text
    run_b = second.json()
    await drain_run(run_b["id"])
    summary_b = (await client.get(f"/api/v1/runs/{run_b['id']}/summary")).json()
    assert summary_b["totals"] == {
        "planned": 9,
        "passed": 7,
        "failed": 2,
        "unknown": 0,
        "blocked": 2,
        "stable": 2,
        "rows": 3,
    }
    assert summary_b["decision"] == "BLOCKED"
    assert summary_b["changes"] == [
        {
            "case_id": "assistant",
            "row_id": "ask",
            "before": "STABLE",
            "after": "UNSTABLE",
        },
        {
            "case_id": "assistant",
            "row_id": "confirm",
            "before": "UNSTABLE",
            "after": "STABLE",
        },
        {
            "case_id": "assistant",
            "row_id": "stop",
            "before": "UNSTABLE",
            "after": "STABLE",
        },
    ]
    assert summary_b["scores"][0]["count"] == 9
    assert summary_b["scores"][0]["mean"] == 0.8
    trials_b = (await client.get(f"/api/v1/runs/{run_b['id']}/trials")).json()["items"]
    assert {(t["row_id"], t["rep"]) for t in trials_b if t["verdict"] == "FAIL"} == {
        ("ask", 1),
        ("ask", 3),
    }
    ask_trial = next(t for t in trials_b if t["row_id"] == "ask" and t["rep"] == 1)
    ask_detail = (await client.get(f"/api/v1/trials/{ask_trial['id']}")).json()
    assert ask_detail["result"]["source_id"] == "v2-ask-1"
    assert ask_detail["result"]["blocked"] is True
    assert ask_detail["attempts"][0]["dispatched_ms"] is None

    # E08: drop one observation; missing trial remains planned as UNKNOWN
    partial = copy.deepcopy(import_v2)
    partial["basis_id"] = run_a["id"]
    partial["observations"] = [
        obs for obs in partial["observations"] if not (obs["row_id"] == "ask" and obs["rep"] == 2)
    ]
    third = await start_run(client, partial, "agent-import-part")
    assert third.status_code == 202, third.text
    run_c = third.json()
    assert run_c["expected"] == 9
    await drain_run(run_c["id"])
    trials_c = (await client.get(f"/api/v1/runs/{run_c['id']}/trials")).json()["items"]
    missing = next(t for t in trials_c if t["row_id"] == "ask" and t["rep"] == 2)
    assert missing["verdict"] == "UNKNOWN"
    assert missing["reason"] == "MISSING_RECORD"
    missing_detail = (await client.get(f"/api/v1/trials/{missing['id']}")).json()
    assert missing_detail["result"] == {
        "facts": {},
        "checks": [],
        "source_id": None,
        "blocked": False,
    }
    summary_c = (await client.get(f"/api/v1/runs/{run_c['id']}/summary")).json()
    assert summary_c["totals"]["planned"] == 9
    assert summary_c["totals"]["unknown"] == 1

    # Invalid observation sets reject the whole batch.
    dup_key = copy.deepcopy(import_v1)
    dup_key["observations"].append(copy.deepcopy(dup_key["observations"][0]))
    res = await start_run(client, dup_key, "agent-dup-key-01")
    assert res.status_code == 422

    unknown_key = copy.deepcopy(import_v1)
    unknown_key["observations"][0]["row_id"] = "unknown"
    res = await start_run(client, unknown_key, "agent-unknown-key")
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    dup_source = copy.deepcopy(import_v1)
    dup_source["observations"][1]["source_id"] = dup_source["observations"][0]["source_id"]
    res = await start_run(client, dup_source, "agent-dup-source")
    assert res.status_code == 422


async def test_e02_concurrent_same_key_creates_one_run(client: AsyncClient) -> None:
    await save_target(client, "approval-target-v1")
    await save_target(client, "approval-target-v2")
    await save_suite(client, "approval-suite")
    payload = fixture("approval-run")
    key = "concurrent-same-key"

    async def submit():
        return await client.post("/api/v1/runs", json=payload, headers={"Idempotency-Key": key})

    first, second = await asyncio.gather(submit(), submit())
    assert first.status_code == 202, first.text
    assert second.status_code == 202, second.text
    assert first.json()["id"] == second.json()["id"]

    runs = (await client.get("/api/v1/runs")).json()
    assert runs["total"] == 1
    trial_list = (await client.get(f"/api/v1/runs/{first.json()['id']}/trials")).json()["items"]
    assert len(trial_list) == 3
