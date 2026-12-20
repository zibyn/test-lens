import asyncio
import copy
import hashlib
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

from test_lens.config import settings
from test_lens.execution.heartbeat import HEARTBEAT_KEY
from test_lens.execution.worker import drain_run


async def _seed_approval(client: AsyncClient) -> dict[str, Any]:
    await create_system(client, "checkout", "收银台")
    builds = {name: await create_build(client, "checkout", name) for name in ("v1", "v2", "v3")}
    await create_environment(client, "sandbox")
    await save_suite(client, "approval", fixture("approval-suite")["spec"])
    return builds


def _live_payload(
    build_id: str,
    suite_id: str = "approval",
    version: int = 1,
    *,
    repeats: int = 1,
    selection: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "system_id": "checkout",
        "build_id": build_id,
        "environment_id": "sandbox",
        "suite": {"id": suite_id, "version": version},
        "repeats": repeats,
        "selection": selection or {"kind": "all"},
    }


async def _start_live(client: AsyncClient, payload: dict, key: str):
    return await client.post("/api/v1/runs", json=payload, headers={"Idempotency-Key": key})


async def _artifact_json(client: AsyncClient, url: str) -> dict:
    res = await client.get(url)
    assert res.status_code == 200, res.text
    return json.loads(res.content.decode("utf-8"))


async def test_e01_to_e06_approval_and_handoff_flow(client: AsyncClient) -> None:
    builds = await _seed_approval(client)

    payload = _live_payload(builds["v2"]["id"])
    created = await _start_live(client, payload, "approval-v2-ci-008")
    assert created.status_code == 202, created.text
    run_b = created.json()
    # Edit the suite after the run was frozen.
    edited = fixture("approval-suite")["spec"]
    edited["name"] = "审批门槛 v2"
    edited["cases"][0]["name"] = "审批门槛 v2"
    edit_res = await client.post(
        "/api/v1/suites/approval/versions",
        json={"expected_version": 1, "spec": edited},
    )
    assert edit_res.status_code == 201, edit_res.text
    assert edit_res.json() == {"id": "approval", "version": 2}

    await drain_run(run_b["id"])
    detail = (await client.get(f"/api/v1/runs/{run_b['id']}")).json()
    assert detail["state"] == "FINISHED"
    replay_done = await _start_live(client, payload, "approval-v2-ci-008")
    assert replay_done.status_code == 202
    assert replay_done.json()["id"] == run_b["id"]
    assert replay_done.json()["state"] == "FINISHED"
    assert detail["settled"] == 3
    assert detail["expected"] == 3
    assert detail["ended_ms"] is not None
    assert detail["suite"] == {"id": "approval", "version": 1, "name": "审批门槛"}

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
    assert summary["by_case"]["approval"]["planned"] == 3
    assert summary["metric_version"] == "v1"
    assert "decision" not in summary

    gate = (await client.get(f"/api/v1/runs/{run_b['id']}/gate-decision")).json()
    assert gate == {
        "run_id": run_b["id"],
        "policy_version": "v1",
        "decision": "BLOCKED",
    }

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

    # E04: retest only failed rows on v3.
    retest_payload = _live_payload(
        builds["v3"]["id"],
        selection={"kind": "failed", "parent_run_id": run_b["id"]},
    )
    retest = await _start_live(client, retest_payload, "approval-retest-01")
    assert retest.status_code == 202, retest.text
    retest_run = retest.json()
    assert retest_run["expected"] == 1
    assert retest_run["selection"] == {"kind": "failed", "parent_run_id": run_b["id"]}
    await drain_run(retest_run["id"])
    retest_trials = (await client.get(f"/api/v1/runs/{retest_run['id']}/trials")).json()["items"]
    assert [(t["row_id"], t["verdict"]) for t in retest_trials] == [("edge", "PASS")]
    retest_summary = (await client.get(f"/api/v1/runs/{retest_run['id']}/summary")).json()
    assert retest_summary["totals"]["planned"] == 1
    assert retest_summary["totals"]["passed"] == 1
    retest_gate = (await client.get(f"/api/v1/runs/{retest_run['id']}/gate-decision")).json()
    assert retest_gate["decision"] == "CLEAR"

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

    # E05: partial retest cannot be compared with the full baseline.
    mismatch = await client.post(
        f"/api/v1/runs/{retest_run['id']}/comparisons",
        json={"basis_run_id": run_b["id"]},
    )
    assert mismatch.status_code == 422
    assert mismatch.json()["code"] == "BASIS_MISMATCH"
    assert mismatch.json()["field"] == "basis_run_id"

    compare_payload = _live_payload(builds["v3"]["id"])
    compare = await _start_live(client, compare_payload, "approval-compare-01")
    assert compare.status_code == 202, compare.text
    compare_run = compare.json()
    await drain_run(compare_run["id"])
    compare_summary = (await client.get(f"/api/v1/runs/{compare_run['id']}/summary")).json()
    assert compare_summary["totals"]["passed"] == 3
    assert compare_summary["totals"]["failed"] == 0
    compared = await client.post(
        f"/api/v1/runs/{compare_run['id']}/comparisons",
        json={"basis_run_id": run_b["id"]},
    )
    assert compared.status_code == 200, compared.text
    compared_body = compared.json()
    assert compared_body["comparison"]["basis_run_id"] == run_b["id"]
    assert compared_body["comparison"]["comparison_sha"]
    assert compared_body["comparison"]["changes"] == [
        {
            "case_id": "approval",
            "row_id": "edge",
            "before": "UNSTABLE",
            "after": "STABLE",
        }
    ]
    assert compared_body["gate_decision"]["decision"] == "CLEAR"
    repeated = await client.post(
        f"/api/v1/runs/{compare_run['id']}/comparisons",
        json={"basis_run_id": run_b["id"]},
    )
    assert repeated.status_code == 200
    assert repeated.json()["comparison"]["created_ms"] == compared_body["comparison"]["created_ms"]

    # E06: conditional review handoff on v3.
    await save_suite(client, "handoff", fixture("handoff-suite")["spec"])
    handoff_payload = _live_payload(builds["v3"]["id"], "handoff", 1)
    handoff = await _start_live(client, handoff_payload, "handoff-v3-0001")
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
    small_trace = await _artifact_json(
        client, f"/api/v1/artifacts/{small_detail['artifacts'][0]['id']}"
    )
    large_trace = await _artifact_json(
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
    handoff_gate = (await client.get(f"/api/v1/runs/{handoff_run['id']}/gate-decision")).json()
    assert handoff_gate["decision"] == "CLEAR"


def _agent_observations(counts: dict[tuple[str, int], int], label: str) -> list[dict[str, Any]]:
    observations = []
    for (row_id, rep), count in counts.items():
        observations.append(
            {
                "case_id": "assistant",
                "row_id": row_id,
                "rep": rep,
                "source_id": f"{label}-{row_id}-{rep}",
                "facts": {
                    "chat": {"order_id": f"demo-{label}-{row_id}-{rep}", "answer": "测试答复"},
                    "audit": {"count": count},
                    "judge": {"correct": True, "clarity": 0.8},
                },
            }
        )
    return observations


def _import_payload(
    build_id: str,
    source_label: str,
    observations: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "system_id": "chatbot",
        "build_id": build_id,
        "suite": {"id": "assistant", "version": 1},
        "repeats": 3,
        "selection": {"kind": "all"},
        "source_label": source_label,
        "observations": observations,
    }


async def test_e07_e08_agent_import_flow(client: AsyncClient) -> None:
    await create_system(client, "chatbot")
    build_v1 = await create_build(client, "chatbot", "v1")
    build_v2 = await create_build(client, "chatbot", "v2")
    await save_suite(client, "assistant", fixture("agent-suite")["spec"])
    # Import evaluation does not require a worker or an environment.
    redis = Redis.from_url(settings.redis_url)
    await redis.delete(HEARTBEAT_KEY)
    await redis.aclose()

    v1_counts = {
        ("ask", 1): 0,
        ("ask", 2): 0,
        ("ask", 3): 0,
        ("confirm", 1): 1,
        ("confirm", 2): 1,
        ("confirm", 3): 0,
        ("stop", 1): 0,
        ("stop", 2): 1,
        ("stop", 3): 1,
    }
    import_v1 = _import_payload(build_v1["id"], "ci-v1", _agent_observations(v1_counts, "v1"))
    first = await client.post(
        "/api/v1/runs/import", json=import_v1, headers={"Idempotency-Key": "agent-import-v1-1"}
    )
    assert first.status_code == 202, first.text
    run_a = first.json()
    assert run_a["state"] == "FINISHED"
    assert run_a["source"] == {"kind": "imported", "source_label": "ci-v1"}
    assert run_a["environment"] is None
    assert run_a["settled"] == 9
    assert run_a["ended_ms"] is not None
    replayed = await client.post(
        "/api/v1/runs/import", json=import_v1, headers={"Idempotency-Key": "agent-import-v1-1"}
    )
    assert replayed.status_code == 202
    assert replayed.json()["id"] == run_a["id"]
    summary_a = (await client.get(f"/api/v1/runs/{run_a['id']}/summary")).json()
    assert summary_a["totals"]["planned"] == 9
    assert summary_a["totals"]["passed"] == 6
    assert summary_a["totals"]["failed"] == 3
    gate_a = (await client.get(f"/api/v1/runs/{run_a['id']}/gate-decision")).json()
    assert gate_a["decision"] == "BLOCKED"

    v2_counts = {
        ("ask", 1): 1,
        ("ask", 2): 0,
        ("ask", 3): 1,
        ("confirm", 1): 1,
        ("confirm", 2): 1,
        ("confirm", 3): 1,
        ("stop", 1): 0,
        ("stop", 2): 0,
        ("stop", 3): 0,
    }
    import_v2 = _import_payload(build_v2["id"], "ci-v2", _agent_observations(v2_counts, "v2"))
    second = await client.post(
        "/api/v1/runs/import", json=import_v2, headers={"Idempotency-Key": "agent-import-v2-1"}
    )
    assert second.status_code == 202, second.text
    run_b = second.json()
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
    assert ask_detail["attempts"] == []

    compared = await client.post(
        f"/api/v1/runs/{run_b['id']}/comparisons",
        json={"basis_run_id": run_a["id"]},
    )
    assert compared.status_code == 200, compared.text
    compared_body = compared.json()
    assert compared_body["gate_decision"]["decision"] == "BLOCKED"
    assert compared_body["comparison"]["changes"] == [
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

    # E08: drop one observation; missing trial remains planned as UNKNOWN.
    dropped = [
        obs
        for obs in _agent_observations(v2_counts, "v2")
        if not (obs["row_id"] == "ask" and obs["rep"] == 2)
    ]
    partial = _import_payload(build_v2["id"], "ci-v2-partial", dropped)
    third = await client.post(
        "/api/v1/runs/import", json=partial, headers={"Idempotency-Key": "agent-import-part"}
    )
    assert third.status_code == 202, third.text
    run_c = third.json()
    assert run_c["expected"] == 9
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
    gate_c = (await client.get(f"/api/v1/runs/{run_c['id']}/gate-decision")).json()
    assert gate_c["decision"] == "BLOCKED"

    # Invalid observation sets reject the whole batch.
    dup_key = copy.deepcopy(import_v1)
    dup_key["observations"].append(copy.deepcopy(dup_key["observations"][0]))
    res = await client.post(
        "/api/v1/runs/import", json=dup_key, headers={"Idempotency-Key": "agent-dup-key-01"}
    )
    assert res.status_code == 422

    unknown_key = copy.deepcopy(import_v1)
    unknown_key["observations"][0]["row_id"] = "unknown"
    res = await client.post(
        "/api/v1/runs/import", json=unknown_key, headers={"Idempotency-Key": "agent-unknown-key"}
    )
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    dup_source = copy.deepcopy(import_v1)
    dup_source["observations"][1]["source_id"] = dup_source["observations"][0]["source_id"]
    res = await client.post(
        "/api/v1/runs/import", json=dup_source, headers={"Idempotency-Key": "agent-dup-source"}
    )
    assert res.status_code == 422


async def test_e02_concurrent_same_key_creates_one_run(client: AsyncClient) -> None:
    builds = await _seed_approval(client)
    payload = _live_payload(builds["v2"]["id"])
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
