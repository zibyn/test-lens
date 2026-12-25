import asyncio
import copy
import hashlib
import json
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from typing import Any

import pytest
from conftest import (
    create_build,
    create_system,
    fixture,
    save_suite,
)
from history_samples import seed_history_sample
from httpx import AsyncClient
from redis.asyncio import Redis
from sqlalchemy import event, text
from sqlalchemy.exc import DBAPIError

from test_lens.config import settings
from test_lens.evaluation.models import ObservationModel, SummaryModel, TrialResultModel
from test_lens.execution.heartbeat import HEARTBEAT_KEY
from test_lens.execution.models import RunModel, TrialModel
from test_lens.execution.worker import drain_run
from test_lens.reporting.models import ComparisonModel, ReportModel
from test_lens.shared.db import async_session_factory, engine
from test_lens.shared.ids import new_id
from test_lens.suites.registry import registry


@asynccontextmanager
async def _reject_report_inserts() -> AsyncGenerator[None]:
    async with engine.begin() as conn:
        await conn.execute(
            text(
                """
                CREATE OR REPLACE FUNCTION test_lens_reject_reports()
                RETURNS trigger AS $$
                BEGIN
                    RAISE EXCEPTION 'injected report write failure';
                END;
                $$ LANGUAGE plpgsql
                """
            )
        )
        await conn.execute(text("DROP TRIGGER IF EXISTS test_lens_reject_reports ON reports"))
        await conn.execute(
            text(
                """
                CREATE TRIGGER test_lens_reject_reports
                BEFORE INSERT ON reports
                FOR EACH ROW EXECUTE FUNCTION test_lens_reject_reports()
                """
            )
        )
    try:
        yield
    finally:
        async with engine.begin() as conn:
            await conn.execute(text("DROP TRIGGER IF EXISTS test_lens_reject_reports ON reports"))
            await conn.execute(text("DROP FUNCTION IF EXISTS test_lens_reject_reports()"))


async def _seed_metadata(client: AsyncClient) -> dict[str, Any]:
    await create_system(client, "test-lens", "见微")
    builds = {
        "v1": await create_build(client, "test-lens", "v1", "a123456"),
        "v2": await create_build(client, "test-lens", "v2"),
        "v3": await create_build(client, "test-lens", "v3", "b123456"),
    }
    await save_suite(client, "metadata", fixture("build-suite"))
    return builds


def _live_payload(
    build_id: str,
    suite_id: str = "metadata",
    version: int = 1,
    *,
    repeats: int = 1,
    selection: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "system_id": "test-lens",
        "build_id": build_id,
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


async def test_frozen_build_metadata_retest_and_comparison(client: AsyncClient) -> None:
    builds = await _seed_metadata(client)

    payload = _live_payload(builds["v2"]["id"])
    created = await _start_live(client, payload, "metadata-v2-ci-008")
    assert created.status_code == 202, created.text
    run_b = created.json()
    # Edit the suite after the run was frozen.
    edited = fixture("build-suite")
    edited["name"] = "构建登记信息 v2"
    edited["cases"][0]["name"] = "构建登记信息 v2"
    edit_res = await client.post(
        "/api/v1/suites/metadata/versions",
        json={"expected_version": 1, "spec": edited},
    )
    assert edit_res.status_code == 201, edit_res.text
    assert edit_res.json() == {"id": "metadata", "version": 2}

    await drain_run(run_b["id"])
    detail = (await client.get(f"/api/v1/runs/{run_b['id']}")).json()
    assert detail["state"] == "FINISHED"
    replay_done = await _start_live(client, payload, "metadata-v2-ci-008")
    assert replay_done.status_code == 202
    assert replay_done.json()["id"] == run_b["id"]
    assert replay_done.json()["state"] == "FINISHED"
    assert detail["settled"] == 3
    assert detail["expected"] == 3
    assert detail["ended_ms"] is not None
    assert detail["suite"] == {"id": "metadata", "version": 1, "name": "构建登记信息"}

    trials = (await client.get(f"/api/v1/runs/{run_b['id']}/trials")).json()["items"]
    verdicts = {(t["case_id"], t["row_id"]): t["verdict"] for t in trials}
    assert verdicts == {
        ("metadata", "system_id"): "PASS",
        ("metadata", "commit"): "FAIL",
        ("metadata", "build"): "PASS",
    }
    commit = next(t for t in trials if t["row_id"] == "commit")
    commit_detail = (await client.get(f"/api/v1/trials/{commit['id']}")).json()
    assert commit_detail["row"]["values"]["field"] == "commit"
    assert commit_detail["result"]["facts"] == {
        "read": {"text": ""},
        "inspect": {"present": False, "length": 0},
    }
    assert commit_detail["result"]["blocked"] is True
    failed_checks = [c for c in commit_detail["result"]["checks"] if c["status"] == "FAIL"]
    assert {c["id"] for c in failed_checks} == {"present", "length"}
    assert all(c["block"] for c in failed_checks)
    assert len(commit_detail["attempts"]) == 1
    assert commit_detail["attempts"][0]["state"] == "COMPLETED"
    assert commit_detail["attempts"][0]["dispatched_ms"] is not None
    assert commit_detail["artifacts"]
    artifact = commit_detail["artifacts"][0]
    artifact_res = await client.get(f"/api/v1/artifacts/{artifact['id']}")
    assert artifact_res.status_code == 200
    assert len(artifact_res.content) == artifact["bytes"]
    assert hashlib.sha256(artifact_res.content).hexdigest() == artifact["sha256"]
    trace = json.loads(artifact_res.content.decode("utf-8"))
    assert [step["step_id"] for step in trace["steps"]] == ["read", "inspect"]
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
    assert summary["by_case"]["metadata"]["planned"] == 3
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
    assert "运行状态：已结束（`FINISHED`）" in test_report.text
    assert "失败（`FAIL`）" in test_report.text
    assert "检查未通过（`ASSERTION_FAILED`）" in test_report.text
    assert "test-lens" in test_report.text and "v2" in test_report.text
    assert commit["id"] in test_report.text
    assert analysis_report.status_code == 200
    assert "关键项阻断（`BLOCKED`）" in analysis_report.text
    assert "metadata" in analysis_report.text
    assert "commit" in analysis_report.text

    original_detail = detail
    original_trials = trials
    original_summary = summary
    original_test = test_report.text
    original_analysis = analysis_report.text
    original_report_bytes = {
        "test": test_report.content,
        "analysis": analysis_report.content,
    }

    # Retest only failed rows on v3.
    retest_payload = _live_payload(
        builds["v3"]["id"],
        selection={"kind": "failed", "parent_run_id": run_b["id"]},
    )
    retest = await _start_live(client, retest_payload, "metadata-retest-01")
    assert retest.status_code == 202, retest.text
    retest_run = retest.json()
    assert retest_run["expected"] == 1
    assert retest_run["selection"] == {"kind": "failed", "parent_run_id": run_b["id"]}
    await drain_run(retest_run["id"])
    retest_trials = (await client.get(f"/api/v1/runs/{retest_run['id']}/trials")).json()["items"]
    assert [(t["row_id"], t["verdict"]) for t in retest_trials] == [("commit", "PASS")]
    retried = (await client.get(f"/api/v1/trials/{retest_trials[0]['id']}")).json()
    assert retried["result"]["facts"]["read"]["text"] == builds["v3"]["commit"]
    retest_summary = (await client.get(f"/api/v1/runs/{retest_run['id']}/summary")).json()
    assert retest_summary["totals"]["planned"] == 1
    assert retest_summary["totals"]["passed"] == 1
    retest_gate = (await client.get(f"/api/v1/runs/{retest_run['id']}/gate-decision")).json()
    assert retest_gate["decision"] == "CLEAR"
    for kind in ("test", "analysis"):
        report = await client.get(f"/api/v1/runs/{retest_run['id']}/reports/{kind}")
        assert "不能代替全量测试" in report.text
        assert "无退化" not in report.text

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
    for kind, content in original_report_bytes.items():
        report = await client.get(f"/api/v1/runs/{run_b['id']}/reports/{kind}")
        assert report.content == content

    # Partial retest cannot be compared with the full baseline.
    mismatch = await client.post(
        f"/api/v1/runs/{retest_run['id']}/comparisons",
        json={"basis_run_id": run_b["id"]},
    )
    assert mismatch.status_code == 422
    assert mismatch.json()["code"] == "BASIS_MISMATCH"
    assert mismatch.json()["field"] == "basis_run_id"

    compare_payload = _live_payload(builds["v3"]["id"])
    compare = await _start_live(client, compare_payload, "metadata-compare-01")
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
            "case_id": "metadata",
            "row_id": "commit",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 1, "passed": 0, "failed": 1, "unknown": 0},
            "after_counts": {"planned": 1, "passed": 1, "failed": 0, "unknown": 0},
        }
    ]
    assert compared_body["gate_decision"]["decision"] == "CLEAR"
    repeated = await client.post(
        f"/api/v1/runs/{compare_run['id']}/comparisons",
        json={"basis_run_id": run_b["id"]},
    )
    assert repeated.status_code == 200
    assert repeated.json()["comparison"]["created_ms"] == compared_body["comparison"]["created_ms"]
    for kind, content in original_report_bytes.items():
        report = await client.get(f"/api/v1/runs/{run_b['id']}/reports/{kind}")
        assert report.content == content


async def test_optional_commit_check_and_import_of_worker_facts(client: AsyncClient) -> None:
    builds = await _seed_metadata(client)
    spec = fixture("build-suite")
    case = spec["cases"][0]
    case["rows"] = [
        {"id": "basic", "values": {"field": "build", "include_commit": False}},
        {"id": "detailed", "values": {"field": "build", "include_commit": True}},
    ]
    case["steps"].insert(
        1,
        {
            **case["steps"][0],
            "id": "commit",
            "args": {"field": "commit"},
            "when": {"path": "row.include_commit", "equals": True},
        },
    )
    case["checks"] = [case["checks"][0]]
    await save_suite(client, "optional", spec)
    payload = _live_payload(builds["v3"]["id"], "optional")
    response = await _start_live(client, payload, "optional-commit-01")
    assert response.status_code == 202, response.text
    run_id = response.json()["id"]
    await drain_run(run_id)
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert {trial["row_id"]: trial["verdict"] for trial in trials} == {
        "basic": "PASS",
        "detailed": "PASS",
    }

    observations = []
    for trial in trials:
        detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
        facts = detail["result"]["facts"]
        trace = await _artifact_json(client, f"/api/v1/artifacts/{detail['artifacts'][0]['id']}")
        detailed = trial["row_id"] == "detailed"
        assert [(s["step_id"], s["status"]) for s in trace["steps"]] == [
            ("read", "OK"),
            ("commit", "OK" if detailed else "SKIPPED"),
            ("inspect", "OK"),
        ]
        assert facts["read"]["text"] == builds["v3"]["build"]
        assert facts["inspect"] == {"present": True, "length": 2}
        if detailed:
            assert facts["commit"]["text"] == builds["v3"]["commit"]
        else:
            assert "commit" not in facts
        observations.append(
            {
                "case_id": trial["case_id"],
                "row_id": trial["row_id"],
                "rep": 1,
                "source_id": trial["id"],
                "facts": facts,
            }
        )
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "CLEAR"

    imported = await client.post(
        "/api/v1/runs/import",
        json={**payload, "source_label": run_id, "observations": observations},
        headers={"Idempotency-Key": "import-worker-facts"},
    )
    assert imported.status_code == 202, imported.text
    copied = (await client.get(f"/api/v1/runs/{imported.json()['id']}/trials")).json()["items"]
    assert {trial["row_id"]: trial["verdict"] for trial in copied} == {
        "basic": "PASS",
        "detailed": "PASS",
    }
    for trial in copied:
        detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
        original = next(obs for obs in observations if obs["row_id"] == trial["row_id"])
        assert detail["result"]["source_id"] == original["source_id"]
        assert detail["result"]["facts"] == original["facts"]
        assert detail["attempts"] == []


def _score_observations(counts: dict[tuple[str, int], int], label: str) -> list[dict[str, Any]]:
    observations = []
    for (row_id, rep), count in counts.items():
        observations.append(
            {
                "case_id": "scores",
                "row_id": row_id,
                "rep": rep,
                "source_id": f"{label}-{row_id}-{rep}",
                "evidence": [
                    {
                        "source": "sample",
                        "step": 1,
                        "object": row_id,
                        "observed_at_ms": rep,
                        "facts": {"value": count, "score": rep / 4},
                    }
                ],
            }
        )
    return observations


def _import_payload(
    build_id: str,
    source_label: str,
    observations: list[dict[str, Any]],
) -> dict[str, Any]:
    return {
        "system_id": "test-lens",
        "build_id": build_id,
        "suite": {"id": "scores", "version": 1},
        "repeats": 3,
        "selection": {"kind": "all"},
        "source_label": source_label,
        "observations": observations,
    }


async def test_import_repeats_scores_and_missing_records(client: AsyncClient) -> None:
    await create_system(client, "test-lens")
    build_v1 = await create_build(client, "test-lens", "v1")
    build_v2 = await create_build(client, "test-lens", "v2")
    await save_suite(client, "scores", fixture("score-suite"))
    # Import evaluation does not require a worker or execution steps.
    redis = Redis.from_url(settings.redis_url)
    await redis.delete(HEARTBEAT_KEY)
    await redis.aclose()

    v1_counts = {
        ("a", 1): 0,
        ("a", 2): 0,
        ("a", 3): 0,
        ("b", 1): 1,
        ("b", 2): 1,
        ("b", 3): 0,
        ("c", 1): 0,
        ("c", 2): 1,
        ("c", 3): 1,
    }
    import_v1 = _import_payload(build_v1["id"], "ci-v1", _score_observations(v1_counts, "v1"))
    first = await client.post(
        "/api/v1/runs/import", json=import_v1, headers={"Idempotency-Key": "score-import-v1-1"}
    )
    assert first.status_code == 202, first.text
    run_a = first.json()
    assert run_a["state"] == "FINISHED"
    assert run_a["source"] == {"kind": "imported", "source_label": "ci-v1"}
    assert run_a["execution_mode"] is None
    assert run_a["settled"] == 9
    assert run_a["ended_ms"] is not None
    replayed = await client.post(
        "/api/v1/runs/import", json=import_v1, headers={"Idempotency-Key": "score-import-v1-1"}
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
        ("a", 1): 1,
        ("a", 2): 0,
        ("a", 3): 1,
        ("b", 1): 1,
        ("b", 2): 1,
        ("b", 3): 1,
        ("c", 1): 0,
        ("c", 2): 0,
        ("c", 3): 0,
    }
    import_v2 = _import_payload(build_v2["id"], "ci-v2", _score_observations(v2_counts, "v2"))
    second = await client.post(
        "/api/v1/runs/import", json=import_v2, headers={"Idempotency-Key": "score-import-v2-1"}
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
    assert summary_b["scores"][0]["mean"] == 0.5
    trials_b = (await client.get(f"/api/v1/runs/{run_b['id']}/trials")).json()["items"]
    assert {(t["row_id"], t["rep"]) for t in trials_b if t["verdict"] == "FAIL"} == {
        ("a", 1),
        ("a", 3),
    }
    failed_trial = next(t for t in trials_b if t["row_id"] == "a" and t["rep"] == 1)
    failed_detail = (await client.get(f"/api/v1/trials/{failed_trial['id']}")).json()
    assert failed_detail["result"]["source_id"] == "v2-a-1"
    assert failed_detail["result"]["blocked"] is True
    assert failed_detail["attempts"] == []

    compared = await client.post(
        f"/api/v1/runs/{run_b['id']}/comparisons",
        json={"basis_run_id": run_a["id"]},
    )
    assert compared.status_code == 200, compared.text
    compared_body = compared.json()
    assert compared_body["gate_decision"]["decision"] == "BLOCKED"
    assert compared_body["comparison"]["changes"] == [
        {
            "case_id": "scores",
            "row_id": "a",
            "before": "STABLE",
            "after": "UNSTABLE",
            "before_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 1, "failed": 2, "unknown": 0},
        },
        {
            "case_id": "scores",
            "row_id": "b",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 3, "passed": 2, "failed": 1, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
        },
        {
            "case_id": "scores",
            "row_id": "c",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 3, "passed": 1, "failed": 2, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
        },
    ]

    # Drop one observation; missing trial remains planned as UNKNOWN.
    dropped = [
        obs
        for obs in _score_observations(v2_counts, "v2")
        if not (obs["row_id"] == "a" and obs["rep"] == 2)
    ]
    partial = _import_payload(build_v2["id"], "ci-v2-partial", dropped)
    third = await client.post(
        "/api/v1/runs/import", json=partial, headers={"Idempotency-Key": "score-import-part"}
    )
    assert third.status_code == 202, third.text
    run_c = third.json()
    assert run_c["expected"] == 9
    trials_c = (await client.get(f"/api/v1/runs/{run_c['id']}/trials")).json()["items"]
    missing = next(t for t in trials_c if t["row_id"] == "a" and t["rep"] == 2)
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
        "/api/v1/runs/import", json=dup_key, headers={"Idempotency-Key": "score-dup-key-01"}
    )
    assert res.status_code == 422

    unknown_key = copy.deepcopy(import_v1)
    unknown_key["observations"][0]["row_id"] = "unknown"
    res = await client.post(
        "/api/v1/runs/import", json=unknown_key, headers={"Idempotency-Key": "score-unknown-key"}
    )
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    dup_source = copy.deepcopy(import_v1)
    dup_source["observations"][1]["source_id"] = dup_source["observations"][0]["source_id"]
    res = await client.post(
        "/api/v1/runs/import", json=dup_source, headers={"Idempotency-Key": "score-dup-source"}
    )
    assert res.status_code == 422


async def test_import_rolls_back_and_recovers_when_report_save_fails(
    client: AsyncClient,
) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    await save_suite(client, "scores", fixture("score-suite"))
    counts = {
        ("a", 1): 0,
        ("a", 2): 0,
        ("a", 3): 0,
        ("b", 1): 1,
        ("b", 2): 1,
        ("b", 3): 0,
        ("c", 1): 0,
        ("c", 2): 1,
        ("c", 3): 1,
    }
    payload = _import_payload(build["id"], "ci-v1", _score_observations(counts, "v1"))
    key = "score-import-report-fail"

    async with _reject_report_inserts():
        with pytest.raises(DBAPIError):
            await client.post("/api/v1/runs/import", json=payload, headers={"Idempotency-Key": key})
        async with async_session_factory() as session:
            for table in (
                "runs",
                "trials",
                "observations",
                "trial_results",
                "summaries",
                "reports",
            ):
                assert await session.scalar(text(f"SELECT count(*) FROM {table}")) == 0

    retried = await client.post(
        "/api/v1/runs/import", json=payload, headers={"Idempotency-Key": key}
    )
    assert retried.status_code == 202, retried.text
    run_id = retried.json()["id"]
    detail = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert detail["state"] == "FINISHED"
    assert detail["settled"] == 9
    async with async_session_factory() as session:
        for table, expected in (
            ("runs", 1),
            ("trials", 9),
            ("observations", 9),
            ("trial_results", 9),
            ("summaries", 1),
            ("reports", 1),
        ):
            assert await session.scalar(text(f"SELECT count(*) FROM {table}")) == expected
    summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    assert summary["totals"]["planned"] == 9
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "BLOCKED"


async def test_concurrent_same_key_creates_one_run(client: AsyncClient) -> None:
    builds = await _seed_metadata(client)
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

    conflict = await client.post(
        "/api/v1/runs",
        json={**payload, "repeats": 2},
        headers={"Idempotency-Key": key},
    )
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert (await client.get("/api/v1/runs")).json()["total"] == 1
    assert len((await client.get(f"/api/v1/runs/{first.json()['id']}/trials")).json()["items"]) == 3


async def test_partial_observations_summary_and_selected_all_scope(client: AsyncClient) -> None:
    await create_system(client, "scope-system")
    build = await create_build(client, "scope-system", "v1")
    spec = {
        "name": "范围与缺记录汇总",
        "cases": [
            {
                "id": "scope",
                "name": "范围与缺记录汇总",
                "rows": [
                    {"id": "row-a", "values": {"note": "a"}},
                    {"id": "row-b", "values": {"note": "b"}},
                ],
                "sources": {"audit": {"count": "int"}},
                "checks": [
                    {
                        "id": "no_issue",
                        "actual": "facts.audit.count",
                        "op": "eq",
                        "expected": 0,
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "scope", spec)

    def observations(label: str) -> list[dict[str, Any]]:
        return [
            {
                "case_id": "scope",
                "row_id": row_id,
                "rep": rep,
                "source_id": f"{label}-{row_id}-{rep}",
                "evidence": [_evidence("audit", 1, f"object-{row_id}-{rep}", 0)],
            }
            for row_id in ("row-a", "row-b")
            for rep in (1, 2)
        ]

    async def import_scope(
        selected: list[dict[str, Any]], selection: dict[str, Any], key: str
    ) -> dict[str, Any]:
        response = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": "scope-system",
                "build_id": build["id"],
                "suite": {"id": "scope", "version": 1},
                "repeats": 2,
                "selection": selection,
                "source_label": key,
                "observations": selected,
            },
            headers={"Idempotency-Key": key},
        )
        assert response.status_code == 202, response.text
        return response.json()

    partial = await import_scope(observations("partial")[:1], {"kind": "all"}, "scope-partial-01")
    assert partial["expected"] == 4
    assert partial["settled"] == 4
    summary = (await client.get(f"/api/v1/runs/{partial['id']}/summary")).json()
    assert summary["totals"] == {
        "planned": 4,
        "passed": 1,
        "failed": 0,
        "unknown": 3,
        "blocked": 0,
        "stable": 0,
        "rows": 2,
    }
    trials = (await client.get(f"/api/v1/runs/{partial['id']}/trials")).json()["items"]
    assert {(trial["row_id"], trial["rep"]): trial["verdict"] for trial in trials} == {
        ("row-a", 1): "PASS",
        ("row-a", 2): "UNKNOWN",
        ("row-b", 1): "UNKNOWN",
        ("row-b", 2): "UNKNOWN",
    }
    assert (await client.get(f"/api/v1/runs/{partial['id']}/gate-decision")).json()[
        "decision"
    ] == "INCOMPLETE"

    full = await import_scope(observations("full"), {"kind": "all"}, "scope-full-01")
    selected_pairs = [
        {"case_id": "scope", "row_id": "row-a"},
        {"case_id": "scope", "row_id": "row-b"},
    ]
    selected_all = await import_scope(
        observations("selected"),
        {"kind": "selected", "pairs": selected_pairs},
        "scope-selected-all-01",
    )
    assert selected_all["expected"] == 4
    assert selected_all["selection"] == {"kind": "selected", "pairs": selected_pairs}
    assert (await client.get(f"/api/v1/runs/{selected_all['id']}/gate-decision")).json()[
        "decision"
    ] == "CLEAR"

    compared = await client.post(
        f"/api/v1/runs/{selected_all['id']}/comparisons",
        json={"basis_run_id": full["id"]},
    )
    assert compared.status_code == 200, compared.text
    body = compared.json()
    assert body["sealed_decision"]["decision"] == "CLEAR"
    assert body["comparison_decision"]["decision"] == "INCOMPLETE"
    assert body["gate_decision"]["decision"] == "INCOMPLETE"
    analysis = await client.get(f"/api/v1/runs/{selected_all['id']}/reports/analysis")
    assert "指定样例即使选全也属于局部范围" in analysis.text


@pytest.mark.parametrize(
    ("notes", "reasons", "expected"),
    [
        ([], [], 0),
        ([], ["缺截图"], 1),
        (["移动端截图", "版本定义"], ["缺截图"], 3),
        (["版本定义", "版本定义", "步骤 1：缺截图"], ["缺截图", "缺截图"], 2),
    ],
)
async def test_exploration_missing_evidence_count(
    client: AsyncClient, notes: list[str], reasons: list[str], expected: int
) -> None:
    steps = [
        {
            "source": "ui",
            "step": 1,
            "object": "suites",
            "observed_at_ms": 100,
            "missing_reason": reason,
        }
        for reason in reasons
    ]
    await seed_history_sample(
        url="http://localhost/suites",
        goal="确认版本定义",
        stop_reason="goal_not_reached",
        missing_evidence=notes,
        steps=steps,
    )
    listed = (await client.get("/api/v1/explorations")).json()
    assert listed["items"][0]["missing_evidence_count"] == expected


async def test_exploration_distinguishes_optional_attachment_and_fact_missing(
    client: AsyncClient,
) -> None:
    async def report_for(step_extra: dict[str, Any]) -> dict[str, Any]:
        seeded = await seed_history_sample(
            url="http://localhost/selftest",
            goal="确认健康检查正常",
            stop_reason="GOAL_REACHED",
            missing_evidence=[],
            steps=[
                {
                    "source": "ui",
                    "step": 1,
                    "object": "/selftest",
                    "observed_at_ms": 100,
                    "facts": {
                        "action": "read",
                        "path": "/selftest",
                        "target": "Redis",
                        "text": "正常",
                    },
                    "attachment_ref": None,
                    **step_extra,
                },
                {
                    "source": "agent",
                    "step": 2,
                    "object": "/selftest",
                    "observed_at_ms": 101,
                    "facts": {
                        "action": "finding",
                        "text": "Redis 正常",
                        "step_refs": [1],
                    },
                    "attachment_ref": None,
                    "missing_reason": None,
                },
                {
                    "source": "agent",
                    "step": 3,
                    "object": "/selftest",
                    "observed_at_ms": 102,
                    "facts": {
                        "action": "finish",
                        "goal_reached": True,
                        "goal_basis": "读取到 Redis 正常",
                    },
                    "attachment_ref": None,
                    "missing_reason": None,
                },
            ],
        )
        fetched = await client.get(f"/api/v1/explorations/{seeded['exploration_id']}")
        assert fetched.status_code == 200, fetched.text
        return fetched.json()["report"]

    attachment_missing = await report_for(
        {"missing_reason": "截图不可用", "missing_target": "attachment"}
    )
    assert attachment_missing["conclusion"]["status"] == "VERIFIED"
    ref = attachment_missing["findings"][0]["evidence"][0]
    assert ref["attachment_status"] == "MISSING"
    assert ref["result_material"] is True
    assert {gap["reason"] for gap in attachment_missing["evidence_gaps"]} >= {"截图不可用"}

    fact_missing = await report_for(
        {
            "missing_reason": "补充说明缺失",
            "missing_target": "fact",
            "missing_fact_fields": ["detail"],
        }
    )
    assert fact_missing["conclusion"]["status"] == "VERIFIED"
    fact_ref = fact_missing["findings"][0]["evidence"][0]
    assert fact_ref["attachment_status"] == "NONE"
    assert fact_ref["result_material"] is True
    assert {gap["reason"] for gap in fact_missing["evidence_gaps"]} >= {"补充说明缺失"}


async def test_goal_claim_without_evidence_is_unverified(client: AsyncClient) -> None:
    seeded = await seed_history_sample(
        url="http://localhost/selftest",
        goal="确认健康检查正常",
        stop_reason="GOAL_REACHED",
        missing_evidence=[],
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/selftest",
                "observed_at_ms": 100,
                "facts": {"action": "open", "path": "/selftest"},
                "attachment_ref": None,
                "missing_reason": None,
            },
            {
                "source": "agent",
                "step": 2,
                "object": "/selftest",
                "observed_at_ms": 101,
                "facts": {
                    "action": "finish",
                    "goal_reached": True,
                    "goal_basis": "页面看起来正常",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
        ],
    )
    fetched = await client.get(f"/api/v1/explorations/{seeded['exploration_id']}")
    assert fetched.status_code == 200, fetched.text
    exploration = fetched.json()
    report = exploration["report"]
    assert report["execution"]["stop_reason"] == "GOAL_REACHED"
    assert report["conclusion"]["status"] == "UNVERIFIED"
    assert report["conclusion"]["goal_reached"] is True
    assert report["conclusion"]["basis"] == "页面看起来正常"
    assert report["conclusion"]["text"] is None
    assert report["findings"] == []
    assert report["review_status"] == "PENDING"
    assert any("证据" in item or "待核实" in item for item in report["unverified"])


async def test_report_rejects_foreign_or_agent_only_refs(client: AsyncClient) -> None:
    findings = [
        ("Redis 状态为正常", [1]),
        ("不存在的步骤", [99]),
        ("引用人工操作", [2]),
        ("引用自身", [6]),
        ("混合引用", [1, 2, 77]),
    ]
    finding_steps = [
        {
            "source": "agent",
            "step": index,
            "object": "/selftest",
            "observed_at_ms": 100 + index,
            "facts": {"action": "finding", "text": text, "step_refs": refs},
            "attachment_ref": None,
            "missing_reason": None,
        }
        for index, (text, refs) in enumerate(findings, start=3)
    ]
    seeded = await seed_history_sample(
        url="http://localhost/selftest",
        goal="确认健康检查正常",
        stop_reason="GOAL_REACHED",
        missing_evidence=[],
        steps=[
            {
                "source": "ui",
                "step": 1,
                "object": "/selftest",
                "observed_at_ms": 100,
                "facts": {
                    "action": "read",
                    "path": "/selftest",
                    "target": "Redis",
                    "text": "正常",
                },
                "attachment_ref": "shot-known",
                "missing_reason": None,
            },
            {
                "source": "manual",
                "step": 2,
                "object": "/selftest",
                "observed_at_ms": 110,
                "facts": {
                    "action": "manual_intervention",
                    "started_ms": 102,
                    "ended_ms": 110,
                    "duration_ms": 8,
                    "result": "handed_back",
                    "control_used": True,
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
            *finding_steps,
            {
                "source": "agent",
                "step": 8,
                "object": "/selftest",
                "observed_at_ms": 120,
                "facts": {
                    "action": "finish",
                    "goal_reached": True,
                    "conclusion": "健康检查正常",
                    "goal_basis": "读取到 Redis 正常",
                },
                "attachment_ref": None,
                "missing_reason": None,
            },
        ],
    )
    fetched = await client.get(f"/api/v1/explorations/{seeded['exploration_id']}")
    assert fetched.status_code == 200, fetched.text
    report = fetched.json()["report"]
    assert [item["text"] for item in report["findings"]] == ["Redis 状态为正常", "混合引用"]
    assert [item["steps"] for item in report["findings"]] == [[1], [1]]
    assert report["findings"][0]["evidence"][0]["attachment_status"] == "UNAVAILABLE"
    assert report["conclusion"]["status"] == "VERIFIED"
    assert report["manual_interventions"][0]["step"] == 2
    assert report["manual_interventions"][0]["control_used"] is True
    assert report["replay_gaps"]
    assert report["evidence_gaps"]


def _external_version_spec() -> dict[str, Any]:
    return {
        "name": "测试集版本计数",
        "cases": [
            {
                "id": "history",
                "name": "测试集版本计数",
                "rows": [
                    {"id": "ok", "values": {"before": 0, "after": 1}},
                    {"id": "bad", "values": {"before": 0, "after": 1}},
                    {"id": "missing", "values": {"before": 0, "after": 1}},
                    {"id": "both", "values": {"before": 0, "after": 1}},
                ],
                "sources": {
                    "before": {"count": "int"},
                    "after": {"count": "int"},
                },
                "checks": [
                    {
                        "id": "before_empty",
                        "actual": "facts.before.count",
                        "op": "eq",
                        "expected": {"$": "row.before"},
                        "block": True,
                    },
                    {
                        "id": "after_published",
                        "actual": "facts.after.count",
                        "op": "eq",
                        "expected": {"$": "row.after"},
                        "block": True,
                    },
                ],
            }
        ],
    }


def _evidence(source: str, step: int, object_id: str, count: int, **extra: Any) -> dict[str, Any]:
    return {
        "source": source,
        "step": step,
        "object": object_id,
        "observed_at_ms": 1760000100000 + step,
        "facts": {"count": count},
        **extra,
    }


async def test_suite_version_spec_round_trip(client: AsyncClient) -> None:
    spec = _external_version_spec()
    await save_suite(client, "history", spec)
    stored = (await client.get("/api/v1/suites/history/versions/1")).json()
    assert stored["spec"] == spec

    spec_with_binding = {
        **spec,
        "goal": "确认发布前后版本数从零增加到一",
        "execution_binding": "external_sources",
    }
    await save_suite(client, "history", spec_with_binding, expected_version=1)
    stored_v2 = (await client.get("/api/v1/suites/history/versions/2")).json()
    assert stored_v2["spec"] == spec_with_binding


async def test_manual_version_rejects_mismatched_execution_binding(client: AsyncClient) -> None:
    external = {**_external_version_spec(), "execution_binding": "external_sources"}
    steps = {**fixture("build-suite"), "execution_binding": "steps"}

    for suite_id, spec in (
        ("manual-mismatch-external", {**steps, "execution_binding": "external_sources"}),
        ("manual-mismatch-steps", {**external, "execution_binding": "steps"}),
    ):
        res = await client.post(
            f"/api/v1/suites/{suite_id}/versions",
            json={"expected_version": 0, "spec": spec},
        )
        assert res.status_code == 422, res.text
        assert res.json()["code"] == "VALIDATION_ERROR"
        assert res.json()["field"] == "spec.execution_binding"

    assert (await save_suite(client, "manual-good-external", external)) == {
        "id": "manual-good-external",
        "version": 1,
    }
    assert (await save_suite(client, "manual-good-steps", steps)) == {
        "id": "manual-good-steps",
        "version": 1,
    }


async def test_external_task_evidence(client: AsyncClient) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    spec = _external_version_spec()
    registry_before = registry.all()
    saved = await save_suite(client, "history", spec)
    assert saved == {"id": "history", "version": 1}
    stored = (await client.get("/api/v1/suites/history/versions/1")).json()
    assert stored["spec"]["cases"][0]["sources"] == spec["cases"][0]["sources"]
    assert "steps" not in stored["spec"]["cases"][0]

    # External declaration cases cannot be dispatched to the step-only worker.
    live = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "test-lens",
            "build_id": build["id"],
            "suite": {"id": "history", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "external-live-01"},
    )
    assert live.status_code == 422

    ok_evidence = [
        _evidence("before", 1, "suite-1", 0, attachment_ref="audit-1"),
        _evidence("after", 2, "suite-1", 1),
    ]
    observations = [
        {
            "case_id": "history",
            "row_id": "ok",
            "rep": 1,
            "source_id": "obs-ok",
            "evidence": ok_evidence,
        },
        {
            "case_id": "history",
            "row_id": "bad",
            "rep": 1,
            "source_id": "obs-bad",
            "evidence": [
                _evidence("before", 1, "suite-2", 1),
                _evidence("after", 2, "suite-2", 1),
            ],
        },
        {
            "case_id": "history",
            "row_id": "missing",
            "rep": 1,
            "source_id": "obs-missing",
            "evidence": [_evidence("after", 2, "suite-3", 1)],
        },
        {
            "case_id": "history",
            "row_id": "both",
            "rep": 1,
            "source_id": "obs-both",
            "evidence": [_evidence("after", 2, "suite-4", 0)],
        },
    ]
    body = {
        "system_id": "test-lens",
        "build_id": build["id"],
        "suite": {"id": "history", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
        "source_label": "ci-external-1",
        "observations": observations,
    }
    res = await client.post(
        "/api/v1/runs/import", json=body, headers={"Idempotency-Key": "external-import-01"}
    )
    assert res.status_code == 202, res.text
    run = res.json()
    assert run["state"] == "FINISHED"
    assert run["source"] == {"kind": "imported", "source_label": "ci-external-1"}
    assert run["expected"] == 4
    assert run["settled"] == 4

    replay = await client.post(
        "/api/v1/runs/import", json=body, headers={"Idempotency-Key": "external-import-01"}
    )
    assert replay.status_code == 202
    assert replay.json()["id"] == run["id"]
    conflict = await client.post(
        "/api/v1/runs/import",
        json={**body, "source_label": "ci-external-2"},
        headers={"Idempotency-Key": "external-import-01"},
    )
    assert conflict.status_code == 409
    assert conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"

    trials = {
        t["row_id"]: t
        for t in (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    }
    assert {row: t["verdict"] for row, t in trials.items()} == {
        "ok": "PASS",
        "bad": "FAIL",
        "missing": "UNKNOWN",
        "both": "FAIL",
    }
    details = {
        row: (await client.get(f"/api/v1/trials/{t['id']}")).json() for row, t in trials.items()
    }
    assert details["ok"]["result"]["checks"] == [
        {
            "id": "before_empty",
            "status": "PASS",
            "reason": None,
            "actual": 0,
            "expected": 0,
            "block": True,
        },
        {
            "id": "after_published",
            "status": "PASS",
            "reason": None,
            "actual": 1,
            "expected": 1,
            "block": True,
        },
    ]
    assert details["ok"]["result"]["blocked"] is False
    assert details["ok"]["evidence"] == [
        {**ok_evidence[0], "missing_reason": None},
        {**ok_evidence[1], "attachment_ref": None, "missing_reason": None},
    ]

    assert details["bad"]["result"]["blocked"] is True
    assert details["bad"]["result"]["checks"][0]["status"] == "FAIL"
    assert details["missing"]["trial"]["reason"] == "MISSING_FACT"
    assert details["missing"]["result"]["blocked"] is False
    assert details["missing"]["result"]["checks"][0]["status"] == "UNKNOWN"
    assert details["missing"]["result"]["checks"][0]["reason"] == "MISSING_FACT"
    assert details["missing"]["result"]["checks"][1]["status"] == "PASS"

    assert details["both"]["trial"]["verdict"] == "FAIL"
    assert details["both"]["result"]["blocked"] is True
    both_checks = {c["id"]: c for c in details["both"]["result"]["checks"]}
    assert both_checks["before_empty"]["status"] == "UNKNOWN"
    assert both_checks["before_empty"]["reason"] == "MISSING_FACT"
    assert both_checks["after_published"]["status"] == "FAIL"
    assert details["both"]["evidence"] == [
        {
            **_evidence("after", 2, "suite-4", 0),
            "attachment_ref": None,
            "missing_reason": None,
        }
    ]

    summary = (await client.get(f"/api/v1/runs/{run['id']}/summary")).json()
    assert summary["totals"] == {
        "planned": 4,
        "passed": 1,
        "failed": 2,
        "unknown": 1,
        "blocked": 2,
        "stable": 1,
        "rows": 4,
    }
    assert summary["metric_version"] == "v1"
    gate = (await client.get(f"/api/v1/runs/{run['id']}/gate-decision")).json()
    assert gate["decision"] == "BLOCKED"
    report = await client.get(f"/api/v1/runs/{run['id']}/reports/test")
    assert report.status_code == 200
    assert "运行状态：已结束（`FINISHED`）" in report.text
    assert "history" in report.text
    analysis = await client.get(f"/api/v1/runs/{run['id']}/reports/analysis")
    assert analysis.status_code == 200
    assert "before_empty" in analysis.text
    assert registry.all() == registry_before


async def test_external_task_rejects_invalid_source(client: AsyncClient) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    spec = _external_version_spec()

    conflicting = copy.deepcopy(spec)
    conflicting["cases"][0]["steps"] = fixture("build-suite")["cases"][0]["steps"]
    res = await client.post(
        "/api/v1/suites/history-invalid/versions",
        json={"expected_version": 0, "spec": conflicting},
    )
    assert res.status_code == 422
    assert res.json()["code"] == "VALIDATION_ERROR"

    bad_type = copy.deepcopy(spec)
    bad_type["cases"][0]["sources"]["before"]["count"] = "integer"
    res = await client.post(
        "/api/v1/suites/history-invalid/versions",
        json={"expected_version": 0, "spec": bad_type},
    )
    assert res.status_code == 422
    assert res.json()["code"] == "VALIDATION_ERROR"

    bad_check_ref = copy.deepcopy(spec)
    bad_check_ref["cases"][0]["checks"][0]["actual"] = "facts.undeclared.count"
    res = await client.post(
        "/api/v1/suites/history-invalid/versions",
        json={"expected_version": 0, "spec": bad_check_ref},
    )
    assert res.status_code == 422
    assert res.json()["code"] == "INVALID_REFERENCE"

    single_row = copy.deepcopy(spec)
    single_row["cases"][0]["rows"] = [single_row["cases"][0]["rows"][0]]
    await save_suite(client, "history-invalid", single_row)

    base_observation: dict[str, Any] = {
        "case_id": "history",
        "row_id": "ok",
        "rep": 1,
        "source_id": "obs-1",
        "evidence": [
            _evidence("before", 1, "suite-1", 0),
            _evidence("after", 2, "suite-1", 1),
        ],
    }
    base_body: dict[str, Any] = {
        "system_id": "test-lens",
        "build_id": build["id"],
        "suite": {"id": "history-invalid", "version": 1},
        "repeats": 1,
        "selection": {"kind": "selected", "pairs": [{"case_id": "history", "row_id": "ok"}]},
        "source_label": "ci-invalid",
        "observations": [base_observation],
    }

    async def reject(body: dict[str, Any], key: str) -> dict[str, Any]:
        resp = await client.post("/api/v1/runs/import", json=body, headers={"Idempotency-Key": key})
        assert resp.status_code == 422, resp.text
        return resp.json()

    legacy = copy.deepcopy(base_body)
    observation = legacy["observations"][0]
    del observation["evidence"]
    observation["facts"] = {"before": {"count": 0, "extra": 1}, "after": {"count": 1}}
    err = await reject(legacy, "invalid-legacy-01")
    assert err["code"] == "VALIDATION_ERROR"
    assert err["field"] == "observations[0].evidence"

    undeclared_source = copy.deepcopy(base_body)
    undeclared_source["observations"][0]["evidence"][0]["source"] = "undeclared"
    err = await reject(undeclared_source, "invalid-source-01")
    assert err["code"] == "INVALID_REFERENCE"

    undeclared_field = copy.deepcopy(base_body)
    undeclared_field["observations"][0]["evidence"][0]["facts"]["extra"] = 1
    err = await reject(undeclared_field, "invalid-field-0001")
    assert err["code"] == "INVALID_REFERENCE"

    wrong_type = copy.deepcopy(base_body)
    wrong_type["observations"][0]["evidence"][0]["facts"]["count"] = "0"
    err = await reject(wrong_type, "invalid-type-00001")
    assert err["code"] == "VALIDATION_ERROR"

    duplicate_source = copy.deepcopy(base_body)
    duplicate_source["observations"][0]["evidence"].append(_evidence("before", 3, "suite-1", 0))
    err = await reject(duplicate_source, "invalid-dupsrc-001")
    assert err["code"] == "VALIDATION_ERROR"

    object_mismatch = copy.deepcopy(base_body)
    object_mismatch["observations"][0]["evidence"][1]["object"] = "suite-2"
    err = await reject(object_mismatch, "invalid-object-001")
    assert err["code"] == "VALIDATION_ERROR"

    caller_verdict = copy.deepcopy(base_body)
    caller_verdict["observations"][0]["evidence"][0]["verdict"] = "PASS"
    err = await reject(caller_verdict, "invalid-verdict-01")
    assert err["code"] == "VALIDATION_ERROR"

    caller_pass = copy.deepcopy(base_body)
    caller_pass["observations"][0]["verdict"] = "PASS"
    err = await reject(caller_pass, "invalid-pass-0001")
    assert err["code"] == "VALIDATION_ERROR"

    for ref, key in (
        ("/tmp/shot.png", "invalid-attach-01"),
        ("https://evil.example/a.png", "invalid-attach-02"),
    ):
        bad_ref = copy.deepcopy(base_body)
        bad_ref["observations"][0]["evidence"][0]["attachment_ref"] = ref
        err = await reject(bad_ref, key)
        assert err["code"] == "VALIDATION_ERROR"

    # Invalid imports did not create runs.
    assert (await client.get("/api/v1/runs")).json()["total"] == 0

    # The same request without invalid fields still seals through the formal path.
    good = await client.post(
        "/api/v1/runs/import", json=base_body, headers={"Idempotency-Key": "external-good-01"}
    )
    assert good.status_code == 202, good.text
    assert good.json()["state"] == "FINISHED"


async def test_import_contradictory_fact_and_missing_claim_rejects_whole_batch(
    client: AsyncClient,
) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    await save_suite(client, "history", _external_version_spec())
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": "test-lens",
            "build_id": build["id"],
            "suite": {"id": "history", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "contradiction-batch",
            "observations": [
                {
                    "case_id": "history",
                    "row_id": "ok",
                    "rep": 1,
                    "source_id": "contradiction-ok",
                    "evidence": [
                        _evidence("before", 1, "suite-1", 0),
                        _evidence("after", 2, "suite-1", 1),
                    ],
                },
                {
                    "case_id": "history",
                    "row_id": "bad",
                    "rep": 1,
                    "source_id": "contradiction-bad",
                    "evidence": [
                        _evidence("before", 1, "suite-2", 0),
                        _evidence(
                            "after",
                            2,
                            "suite-2",
                            1,
                            missing_reason="业务记录声称缺失，却给出了创建数量",
                        ),
                    ],
                },
            ],
        },
        headers={"Idempotency-Key": "contradiction-batch-01"},
    )
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "VALIDATION_ERROR"
    assert body["field"] == "observations[1].evidence[1].missing_reason"
    assert "缺失" in body["message"]
    assert (await client.get("/api/v1/runs")).json()["total"] == 0


async def test_import_explicit_missing_fact_contradiction_names_evidence_path(
    client: AsyncClient,
) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    await save_suite(client, "history", _external_version_spec())
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": "test-lens",
            "build_id": build["id"],
            "suite": {"id": "history", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "explicit-contradiction",
            "observations": [
                {
                    "case_id": "history",
                    "row_id": "ok",
                    "rep": 1,
                    "source_id": "explicit-contradiction-ok",
                    "evidence": [
                        _evidence("before", 1, "suite-1", 0),
                        {
                            **_evidence("after", 2, "suite-1", 1),
                            "missing_target": "fact",
                            "missing_fact_fields": ["count"],
                            "missing_reason": "声明 after.count 缺失同时给出 1",
                        },
                    ],
                }
            ],
        },
        headers={"Idempotency-Key": "explicit-contradiction-01"},
    )
    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "VALIDATION_ERROR"
    assert body["field"] == "observations[0].evidence[1].facts.count"
    assert "after.count" in body["message"]
    assert (await client.get("/api/v1/runs")).json()["total"] == 0


async def test_partial_observation_declares_missing_fact_and_keeps_zero_and_failure(
    client: AsyncClient,
) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    spec = {
        "name": "部分观测",
        "cases": [
            {
                "id": "partial",
                "name": "部分观测",
                "rows": [
                    {"id": "zero", "values": {"object": "obj", "count": 0, "note": "ok"}},
                    {"id": "gap", "values": {"object": "obj", "count": 1, "note": "ok"}},
                    {"id": "mixed", "values": {"object": "obj", "count": 1, "note": "ok"}},
                ],
                "sources": {"business": {"count": "int", "note": "str"}},
                "checks": [
                    {
                        "id": "count_matches",
                        "actual": "facts.business.count",
                        "op": "eq",
                        "expected": {"$": "row.count"},
                        "block": True,
                    },
                    {
                        "id": "note_matches",
                        "actual": "facts.business.note",
                        "op": "eq",
                        "expected": {"$": "row.note"},
                        "block": True,
                    },
                ],
            }
        ],
    }
    await save_suite(client, "partial", spec)

    def evidence(facts: dict[str, Any], row_id: str, **extra: Any) -> dict[str, Any]:
        return {
            "source": "business",
            "step": 1,
            "object": row_id,
            "observed_at_ms": 1760000700000,
            "facts": facts,
            **extra,
        }

    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": "test-lens",
            "build_id": build["id"],
            "suite": {"id": "partial", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "partial-batch",
            "observations": [
                {
                    "case_id": "partial",
                    "row_id": "zero",
                    "rep": 1,
                    "source_id": "partial-zero",
                    "evidence": [evidence({"count": 0, "note": "ok"}, "obj")],
                },
                {
                    "case_id": "partial",
                    "row_id": "gap",
                    "rep": 1,
                    "source_id": "partial-gap",
                    "evidence": [
                        evidence(
                            {"note": "ok"},
                            "obj",
                            missing_target="fact",
                            missing_fact_fields=["count"],
                            missing_reason="业务记录未返回创建数量",
                        )
                    ],
                },
                {
                    "case_id": "partial",
                    "row_id": "mixed",
                    "rep": 1,
                    "source_id": "partial-mixed",
                    "evidence": [
                        evidence(
                            {"note": "bad"},
                            "obj",
                            missing_target="fact",
                            missing_fact_fields=["count"],
                            missing_reason="业务记录未返回创建数量",
                        )
                    ],
                },
            ],
        },
        headers={"Idempotency-Key": "partial-batch-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    trials = {
        trial["row_id"]: trial
        for trial in (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    }
    details = {
        row_id: (await client.get(f"/api/v1/trials/{trial['id']}")).json()
        for row_id, trial in trials.items()
    }

    assert trials["zero"]["verdict"] == "PASS"
    assert details["zero"]["result"]["checks"][0]["actual"] == 0

    gap = details["gap"]
    assert gap["trial"]["verdict"] == "UNKNOWN"
    assert gap["trial"]["reason"] == "MISSING_FACT"
    gap_checks = {check["id"]: check for check in gap["result"]["checks"]}
    assert gap_checks["count_matches"] == {
        "id": "count_matches",
        "status": "UNKNOWN",
        "reason": "MISSING_FACT",
        "actual": None,
        "expected": 1,
        "block": True,
    }
    assert gap_checks["note_matches"]["status"] == "PASS"
    assert gap["result"]["blocked"] is False
    assert gap["result"]["facts"]["business"] == {"note": "ok"}
    stored = gap["evidence"][0]
    assert stored["missing_target"] == "fact"
    assert stored["missing_fact_fields"] == ["count"]
    assert stored["missing_reason"] == "业务记录未返回创建数量"

    mixed = details["mixed"]
    assert mixed["trial"]["verdict"] == "FAIL"
    assert mixed["trial"]["reason"] == "ASSERTION_FAILED"
    assert mixed["result"]["blocked"] is True
    mixed_checks = {check["id"]: check for check in mixed["result"]["checks"]}
    assert mixed_checks["count_matches"]["status"] == "UNKNOWN"
    assert mixed_checks["note_matches"]["status"] == "FAIL"

    summary = (await client.get(f"/api/v1/runs/{run['id']}/summary")).json()
    assert summary["totals"] == {
        "planned": 3,
        "passed": 1,
        "failed": 1,
        "unknown": 1,
        "blocked": 1,
        "stable": 1,
        "rows": 3,
    }
    assert summary["unknown_checks"] == 2
    gate = (await client.get(f"/api/v1/runs/{run['id']}/gate-decision")).json()
    assert gate["decision"] == "BLOCKED"


async def test_missing_fact_fields_without_target_keeps_independent_failure_in_comparison(
    client: AsyncClient,
) -> None:
    await create_system(client, "partial-no-target")
    baseline_build = await create_build(client, "partial-no-target", "v1")
    candidate_build = await create_build(client, "partial-no-target", "v2")
    spec = {
        "name": "无缺失对象声明",
        "cases": [
            {
                "id": "partial",
                "name": "无缺失对象声明",
                "rows": [
                    {"id": "gap-pass", "values": {"object": "obj", "count": 1, "note": "ok"}},
                    {"id": "gap-fail", "values": {"object": "obj", "count": 1, "note": "ok"}},
                ],
                "sources": {"business": {"count": "int", "note": "str"}},
                "checks": [
                    {
                        "id": "count_matches",
                        "actual": "facts.business.count",
                        "op": "eq",
                        "expected": {"$": "row.count"},
                        "block": True,
                    },
                    {
                        "id": "note_matches",
                        "actual": "facts.business.note",
                        "op": "eq",
                        "expected": {"$": "row.note"},
                        "block": True,
                    },
                ],
            }
        ],
    }
    await save_suite(client, "partial-no-target", spec)

    async def import_run(
        build_id: str, label: str, observations: list[dict[str, Any]]
    ) -> dict[str, Any]:
        response = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": "partial-no-target",
                "build_id": build_id,
                "suite": {"id": "partial-no-target", "version": 1},
                "repeats": 1,
                "selection": {"kind": "all"},
                "source_label": label,
                "observations": observations,
            },
            headers={"Idempotency-Key": f"partial-no-target-{label}"},
        )
        assert response.status_code == 202, response.text
        return response.json()

    baseline = await import_run(
        baseline_build["id"],
        "baseline",
        [
            {
                "case_id": "partial",
                "row_id": row_id,
                "rep": 1,
                "source_id": f"baseline-{row_id}",
                "evidence": [
                    {
                        "source": "business",
                        "step": 1,
                        "object": "obj",
                        "observed_at_ms": 1760000700000,
                        "facts": {"count": 1, "note": "ok"},
                    }
                ],
            }
            for row_id in ("gap-pass", "gap-fail")
        ],
    )
    candidate = await import_run(
        candidate_build["id"],
        "candidate",
        [
            {
                "case_id": "partial",
                "row_id": row_id,
                "rep": 1,
                "source_id": f"candidate-{row_id}",
                "evidence": [
                    {
                        "source": "business",
                        "step": 1,
                        "object": "obj",
                        "observed_at_ms": 1760000700000,
                        "facts": {"note": note},
                        "missing_fact_fields": ["count"],
                        "missing_reason": "业务记录未返回创建数量",
                    }
                ],
            }
            for row_id, note in (("gap-pass", "ok"), ("gap-fail", "bad"))
        ],
    )

    candidate_trials = {
        trial["row_id"]: trial
        for trial in (await client.get(f"/api/v1/runs/{candidate['id']}/trials")).json()["items"]
    }
    for row_id, note_status in (("gap-pass", "PASS"), ("gap-fail", "FAIL")):
        detail = (await client.get(f"/api/v1/trials/{candidate_trials[row_id]['id']}")).json()
        checks = {check["id"]: check for check in detail["result"]["checks"]}
        assert checks["count_matches"]["status"] == "UNKNOWN"
        assert checks["count_matches"]["reason"] == "MISSING_FACT"
        assert checks["note_matches"]["status"] == note_status
    assert candidate_trials["gap-pass"]["verdict"] == "UNKNOWN"
    assert candidate_trials["gap-fail"]["verdict"] == "FAIL"

    compared = await client.post(
        f"/api/v1/runs/{candidate['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert compared.status_code == 200, compared.text
    body = compared.json()
    assert body["sealed_decision"]["decision"] == "BLOCKED"
    assert body["comparison_decision"]["decision"] == "BLOCKED"
    assert [
        (
            entry["side"],
            entry["row_id"],
            entry["check_id"],
            entry["status"],
            entry["reason"],
            entry["blocking"],
        )
        for entry in body["comparison"]["rule_evidence"]
    ] == [
        ("candidate", "gap-fail", "count_matches", "UNKNOWN", "MISSING_FACT", True),
        ("candidate", "gap-fail", "note_matches", "FAIL", "ASSERTION_FAILED", True),
        ("candidate", "gap-pass", "count_matches", "UNKNOWN", "MISSING_FACT", True),
    ]


async def test_optional_attachment_missing_preserves_facts_and_contradiction_is_rejected(
    client: AsyncClient,
) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    await save_suite(client, "history", _external_version_spec())
    body: dict[str, Any] = {
        "system_id": "test-lens",
        "build_id": build["id"],
        "suite": {"id": "history", "version": 1},
        "repeats": 1,
        "selection": {"kind": "selected", "pairs": [{"case_id": "history", "row_id": "ok"}]},
        "source_label": "attachment-missing",
        "observations": [
            {
                "case_id": "history",
                "row_id": "ok",
                "rep": 1,
                "source_id": "attachment-missing-ok",
                "evidence": [
                    _evidence(
                        "before",
                        1,
                        "suite-1",
                        0,
                        missing_target="attachment",
                        missing_reason="截图不可用",
                    ),
                    _evidence("after", 2, "suite-1", 1),
                ],
            }
        ],
    }
    accepted = await client.post(
        "/api/v1/runs/import", json=body, headers={"Idempotency-Key": "attachment-missing-01"}
    )
    assert accepted.status_code == 202, accepted.text
    run = accepted.json()
    trial = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"][0]
    assert trial["verdict"] == "PASS"
    detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
    assert detail["result"]["facts"] == {"before": {"count": 0}, "after": {"count": 1}}
    assert detail["evidence"][0]["facts"] == {"count": 0}
    assert detail["evidence"][0]["missing_target"] == "attachment"
    assert detail["evidence"][0]["missing_reason"] == "截图不可用"
    assert "missing_fact_fields" not in detail["evidence"][0]
    assert detail["evidence"][1]["missing_reason"] is None
    assert "missing_target" not in detail["evidence"][1]

    contradictory_ref = copy.deepcopy(body)
    contradictory_ref["observations"][0]["source_id"] = "attachment-contradiction-ref"
    contradictory_ref["observations"][0]["evidence"][0]["attachment_ref"] = "shot-1"
    rejected = await client.post(
        "/api/v1/runs/import",
        json=contradictory_ref,
        headers={"Idempotency-Key": "attachment-contradiction-ref-01"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"
    assert rejected.json()["field"] == "observations[0].evidence[0].attachment_ref"

    contradictory_scope = copy.deepcopy(body)
    contradictory_scope["observations"][0]["source_id"] = "attachment-contradiction-scope"
    contradictory_scope["observations"][0]["evidence"][0]["missing_fact_fields"] = ["count"]
    rejected = await client.post(
        "/api/v1/runs/import",
        json=contradictory_scope,
        headers={"Idempotency-Key": "attachment-contradiction-scope-01"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "VALIDATION_ERROR"
    assert rejected.json()["field"] == "observations[0].evidence[0].missing_fact_fields"

    undeclared_missing = copy.deepcopy(body)
    undeclared_missing["observations"][0]["source_id"] = "missing-field-undeclared"
    undeclared_missing["observations"][0]["evidence"][0].pop("missing_target")
    undeclared_missing["observations"][0]["evidence"][0]["missing_fact_fields"] = ["extra"]
    rejected = await client.post(
        "/api/v1/runs/import",
        json=undeclared_missing,
        headers={"Idempotency-Key": "missing-field-undeclared-01"},
    )
    assert rejected.status_code == 422, rejected.text
    assert rejected.json()["code"] == "INVALID_REFERENCE"
    assert rejected.json()["field"] == "observations[0].evidence[0].missing_fact_fields[0]"

    # Invalid imports did not create more runs.
    assert (await client.get("/api/v1/runs")).json()["total"] == 1


@pytest.mark.parametrize(("block", "expected"), [(False, "INCOMPLETE"), (True, "BLOCKED")])
async def test_mixed_failure_and_unknown_gates(
    client: AsyncClient, block: bool, expected: str
) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    spec = _external_version_spec()
    case = spec["cases"][0]
    case["rows"] = case["rows"][:1]
    case["checks"][0]["block"] = block
    await save_suite(client, "history", spec)

    async def import_run(label: str, evidence: list[dict[str, Any]]) -> str:
        response = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": "test-lens",
                "build_id": build["id"],
                "suite": {"id": "history", "version": 1},
                "repeats": 1,
                "selection": {"kind": "all"},
                "source_label": label,
                "observations": [
                    {"case_id": "history", "row_id": "ok", "rep": 1, "evidence": evidence}
                ],
            },
            headers={"Idempotency-Key": f"versions-{label}"},
        )
        assert response.status_code == 202, response.text
        return response.json()["id"]

    mixed = await import_run("mixed", [_evidence("before", 1, "suite-1", 1)])
    clean = await import_run(
        "clean", [_evidence("before", 1, "suite-1", 0), _evidence("after", 2, "suite-1", 1)]
    )
    summary = (await client.get(f"/api/v1/runs/{mixed}/summary")).json()
    totals = summary["totals"]
    assert totals["failed"] == 1 and totals["unknown"] == 0
    assert summary["unknown_checks"] == 1
    listed = {run["id"]: run for run in (await client.get("/api/v1/runs")).json()["items"]}
    assert listed[mixed]["outcome"] == {
        "decision": expected,
        "passed": 0,
        "failed": 1,
        "unknown": 0,
        "unknown_checks": 1,
    }
    assert listed[clean]["outcome"]["unknown_checks"] == 0
    mixed_trial = (await client.get(f"/api/v1/runs/{mixed}/trials")).json()["items"][0]
    mixed_detail = (await client.get(f"/api/v1/trials/{mixed_trial['id']}")).json()
    assert mixed_detail["trial"]["verdict"] == "FAIL"
    assert {check["id"]: check["status"] for check in mixed_detail["result"]["checks"]} == {
        "before_empty": "FAIL",
        "after_published": "UNKNOWN",
    }
    assert mixed_detail["unknown_checks"] == 1
    gate = (await client.get(f"/api/v1/runs/{mixed}/gate-decision")).json()
    assert gate["decision"] == expected
    test_report = await client.get(f"/api/v1/runs/{mixed}/reports/test")
    assert "失败 1 次，无法判定 0 次，缺证检查 1 项" in test_report.text
    assert "缺证检查项定位" in test_report.text
    assert "`history` / `ok`#`1`" in test_report.text
    assert "`after_published`" in test_report.text
    assert "修复" in test_report.text and "补充" in test_report.text
    analysis = await client.get(f"/api/v1/runs/{mixed}/reports/analysis")
    assert "失败 1 次，无法判定 0 次，缺证检查 1 项" in analysis.text
    assert "存在缺证检查项：`history`/`ok`#`1`" in analysis.text
    assert "`history` / `ok`#`1`" in analysis.text
    assert "`after_published`" in analysis.text
    assert "修复" in analysis.text and "恢复缺失" in analysis.text
    assert "缺少事实（`MISSING_FACT`）" in analysis.text

    for candidate, baseline, decision in ((clean, mixed, "INCOMPLETE"), (mixed, clean, expected)):
        compared = await client.post(
            f"/api/v1/runs/{candidate}/comparisons", json={"basis_run_id": baseline}
        )
        assert compared.status_code == 200, compared.text
        body = compared.json()
        assert body["sealed_decision"]["decision"] == ("CLEAR" if candidate == clean else expected)
        assert {entry["status"] for entry in body["comparison"]["rule_evidence"]} == {
            "FAIL",
            "UNKNOWN",
        }
        assert body["comparison_decision"]["decision"] == decision


async def test_mixed_failure_and_unknown_gates_multiple_checks(client: AsyncClient) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    spec = {
        "name": "多项缺证",
        "cases": [
            {
                "id": "gaps",
                "name": "多项缺证",
                "rows": [
                    {"id": "mixed", "values": {"note": "mixed"}},
                    {"id": "gaponly", "values": {"note": "gap"}},
                ],
                "sources": {
                    "base": {"count": "int"},
                    "missing_one": {"count": "int"},
                    "missing_two": {"count": "int"},
                    "rating": {"value": "number"},
                },
                "checks": [
                    {
                        "id": "base_zero",
                        "actual": "facts.base.count",
                        "op": "eq",
                        "expected": 0,
                        "block": False,
                    },
                    {
                        "id": "gap_one",
                        "actual": "facts.missing_one.count",
                        "op": "eq",
                        "expected": 0,
                        "block": True,
                    },
                    {
                        "id": "gap_two",
                        "actual": "facts.missing_two.count",
                        "op": "eq",
                        "expected": 0,
                        "block": True,
                    },
                    {"id": "rating", "actual": "facts.rating.value", "op": "score"},
                ],
            }
        ],
    }
    await save_suite(client, "gaps", spec)
    observations = [
        {
            "case_id": "gaps",
            "row_id": "mixed",
            "rep": 1,
            "evidence": [_evidence("base", 1, "suite-1", 1)],
        },
        {
            "case_id": "gaps",
            "row_id": "gaponly",
            "rep": 1,
            "evidence": [_evidence("base", 1, "suite-1", 0)],
        },
    ]
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": "test-lens",
            "build_id": build["id"],
            "suite": {"id": "gaps", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "multiple-gaps",
            "observations": observations,
        },
        headers={"Idempotency-Key": "multiple-gaps-01"},
    )
    assert response.status_code == 202, response.text
    run_id = response.json()["id"]
    summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    expected_counts = {
        "planned": 2,
        "passed": 0,
        "failed": 1,
        "unknown": 1,
        "blocked": 0,
        "stable": 0,
        "rows": 2,
    }
    assert summary["totals"] == expected_counts
    assert summary["by_case"] == {"gaps": expected_counts}
    assert summary["unknown_checks"] == 4
    listed = {run["id"]: run for run in (await client.get("/api/v1/runs")).json()["items"]}
    assert listed[run_id]["outcome"]["unknown_checks"] == 4
    assert listed[run_id]["outcome"]["unknown"] == 1
    trials = (await client.get(f"/api/v1/runs/{response.json()['id']}/trials")).json()["items"]
    for trial in trials:
        detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
        assert detail["unknown_checks"] == 2
        assert [c["status"] for c in detail["result"]["checks"]] == [
            "PASS" if trial["row_id"] == "gaponly" else "FAIL",
            "UNKNOWN",
            "UNKNOWN",
            "UNSCORED",
        ]
    analysis = await client.get(f"/api/v1/runs/{response.json()['id']}/reports/analysis")
    assert "失败 1 次，无法判定 1 次，缺证检查 4 项" in analysis.text
    assert "`gaps` / `mixed`#`1`" in analysis.text
    assert "`gaps` / `gaponly`#`1`" in analysis.text
    assert "`gap_one`" in analysis.text and "`gap_two`" in analysis.text


async def test_observation_evidence_is_bounded(client: AsyncClient) -> None:
    await create_system(client, "bounded-evidence")
    build = await create_build(client, "bounded-evidence", "v1")
    spec = {
        "name": "证据上限",
        "cases": [
            {
                "id": "bounded",
                "name": "证据上限",
                "rows": [{"id": "ok", "values": {"object": "suite-1"}}],
                "sources": {f"source{i}": {"count": "int"} for i in range(1, 102)},
                "checks": [
                    {
                        "id": "first_source",
                        "actual": "facts.source1.count",
                        "op": "eq",
                        "expected": 0,
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "bounded-evidence", spec)
    evidence = [_evidence(f"source{i}", i, "suite-1", 0) for i in range(1, 102)]
    res = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": "bounded-evidence",
            "build_id": build["id"],
            "suite": {"id": "bounded-evidence", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "bounded-evidence",
            "observations": [
                {
                    "case_id": "bounded",
                    "row_id": "ok",
                    "rep": 1,
                    "source_id": "obs-bounded",
                    "evidence": evidence,
                }
            ],
        },
        headers={"Idempotency-Key": "bounded-evidence-01"},
    )
    assert res.status_code == 422, res.text
    assert res.json()["code"] == "VALIDATION_ERROR"


async def _seed_repeat_suite(client: AsyncClient) -> dict[str, Any]:
    await create_system(client, "repeat-system")
    build = await create_build(client, "repeat-system", "v2")
    spec = {
        "name": "重复稳定性",
        "cases": [
            {
                "id": "repeat",
                "name": "重复稳定性",
                "rows": [{"id": "row", "values": {"note": "sample"}}],
                "sources": {"audit": {"count": "int"}},
                "checks": [
                    {
                        "id": "no_issue",
                        "actual": "facts.audit.count",
                        "op": "eq",
                        "expected": 0,
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "repeat", spec)
    return build


def _repeat_observations(
    failing_reps: set[int],
    *,
    label: str,
    object_prefix: str,
    missing_reps: set[int] | None = None,
) -> list[dict[str, Any]]:
    missing = missing_reps or set()
    observations = []
    for rep in range(1, 6):
        if rep in missing:
            observations.append(
                {
                    "case_id": "repeat",
                    "row_id": "row",
                    "rep": rep,
                    "source_id": f"missing-{label}-{rep}",
                    "evidence": [],
                }
            )
            continue
        count = 1 if rep in failing_reps else 0
        observations.append(
            {
                "case_id": "repeat",
                "row_id": "row",
                "rep": rep,
                "evidence": [
                    {
                        "source": "audit",
                        "step": 1,
                        "object": f"{object_prefix}-{rep}",
                        "observed_at_ms": 1760000100000 + rep,
                        "facts": {"count": count},
                    }
                ],
            }
        )
    return observations


async def _import_repeat_run(
    client: AsyncClient,
    build_id: str,
    observations: list[dict[str, Any]],
    *,
    label: str,
    key: str,
    repeats: int = 5,
    selection: dict[str, Any] | None = None,
    suite_version: int = 1,
) -> dict[str, Any]:
    payload: dict[str, Any] = {
        "system_id": "repeat-system",
        "build_id": build_id,
        "suite": {"id": "repeat", "version": suite_version},
        "repeats": repeats,
        "selection": selection or {"kind": "all"},
        "source_label": label,
        "observations": observations,
    }
    res = await client.post("/api/v1/runs/import", json=payload, headers={"Idempotency-Key": key})
    assert res.status_code == 202, res.text
    return res.json()


async def test_run_list_outcomes_and_baseline_candidates(client: AsyncClient) -> None:
    build = await _seed_repeat_suite(client)
    observations = _repeat_observations(set(), label="pass", object_prefix="old")
    baseline = await _import_repeat_run(
        client, build["id"], observations, label="baseline", key="list-baseline"
    )
    candidate = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations({2, 3, 4, 5}, label="fail", object_prefix="new"),
        label="candidate",
        key="list-candidate",
    )
    fewer = await _import_repeat_run(
        client, build["id"], observations[:1], label="one", key="list-once", repeats=1
    )
    builds = await _seed_metadata(client)
    pending = (await _start_live(client, _live_payload(builds["v1"]["id"]), "list-pending")).json()

    runs = (await client.get("/api/v1/runs")).json()
    by_id = {run["id"]: run for run in runs["items"]}
    assert all(run["mismatches"] == [] for run in runs["items"])
    assert by_id[pending["id"]]["outcome"] is None
    pending_summary = await client.get(f"/api/v1/runs/{pending['id']}/summary")
    assert pending_summary.status_code == 409
    assert pending_summary.json()["code"] == "REPORT_PENDING"
    pending_report = await client.get(f"/api/v1/runs/{pending['id']}/reports/test")
    assert pending_report.status_code == 409
    assert pending_report.json()["code"] == "REPORT_PENDING"
    assert by_id[candidate["id"]]["outcome"] == {
        "decision": "BLOCKED",
        "passed": 1,
        "failed": 4,
        "unknown": 0,
        "unknown_checks": 0,
    }
    assert by_id[baseline["id"]]["outcome"]["decision"] == "CLEAR"
    detail = (await client.get(f"/api/v1/runs/{candidate['id']}")).json()
    assert "outcome" not in detail and "mismatches" not in detail

    options = {}
    for offset in (0, 1):
        params = {"baseline_for": candidate["id"], "limit": 1, "offset": offset}
        page = await client.get("/api/v1/runs", params=params)
        assert page.status_code == 200, page.text
        assert page.json()["total"] == 2
        (item,) = page.json()["items"]
        options[item["id"]] = item["mismatches"]
    assert options == {baseline["id"]: [], fewer["id"]: ["重复次数"]}
    missing = await client.get("/api/v1/runs", params={"baseline_for": "not-found"})
    assert missing.status_code == 404
    active = await client.get("/api/v1/runs", params={"baseline_for": pending["id"]})
    assert active.status_code == 409
    assert active.json()["code"] == "REPORT_PENDING"


async def test_run_list_outcomes_unknown_checks_beyond_first_page(client: AsyncClient) -> None:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    rows = [f"r{index:02d}" for index in range(1, 7)]
    spec = {
        "name": "超一页缺证",
        "cases": [
            {
                "id": "many",
                "name": "超一页缺证",
                "rows": [{"id": row_id, "values": {"note": row_id}} for row_id in rows],
                "sources": {"audit": {"count": "int"}},
                "checks": [
                    {
                        "id": "no_issue",
                        "actual": "facts.audit.count",
                        "op": "eq",
                        "expected": 0,
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "many", spec)

    def run_observations(missing: set[tuple[str, int]]) -> list[dict[str, Any]]:
        observations = []
        for row_id in rows:
            for rep in range(1, 11):
                observations.append(
                    {
                        "case_id": "many",
                        "row_id": row_id,
                        "rep": rep,
                        "evidence": (
                            []
                            if (row_id, rep) in missing
                            else [_evidence("audit", 1, f"suite-{row_id}-{rep}", 0)]
                        ),
                    }
                )
        return observations

    async def import_many(missing: set[tuple[str, int]], key: str) -> str:
        response = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": "test-lens",
                "build_id": build["id"],
                "suite": {"id": "many", "version": 1},
                "repeats": 10,
                "selection": {"kind": "all"},
                "source_label": key,
                "observations": run_observations(missing),
            },
            headers={"Idempotency-Key": key},
        )
        assert response.status_code == 202, response.text
        return response.json()["id"]

    one_missing = await import_many({("r06", 10)}, "many-one-missing")
    history_summary = (await client.get(f"/api/v1/runs/{one_missing}/summary")).json()
    history_reports = {
        kind: (await client.get(f"/api/v1/runs/{one_missing}/reports/{kind}")).content
        for kind in ("test", "analysis")
    }
    assert history_summary["unknown_checks"] == 1
    two_missing = await import_many({("r05", 10), ("r06", 10)}, "many-two-missing")
    pages = [
        (await client.get("/api/v1/runs", params={"limit": 1, "offset": offset})).json()
        for offset in (0, 1)
    ]
    listed = {item["id"]: item for page in pages for item in page["items"]}
    assert set(listed) == {one_missing, two_missing}
    assert listed[one_missing]["outcome"]["unknown_checks"] == 1
    assert listed[one_missing]["outcome"]["unknown"] == 1
    assert listed[two_missing]["outcome"]["unknown_checks"] == 2
    assert listed[two_missing]["outcome"]["unknown"] == 2

    async def capture_run_list(params: dict[str, Any]) -> tuple[int, dict[str, Any]]:
        statements: list[str] = []

        def record(conn: Any, cursor: Any, statement: str, *args: Any) -> None:
            statements.append(statement)

        event.listen(engine.sync_engine, "before_cursor_execute", record)
        try:
            response = await client.get("/api/v1/runs", params=params)
        finally:
            event.remove(engine.sync_engine, "before_cursor_execute", record)
        assert response.status_code == 200, response.text
        return len(statements), response.json()

    single_queries, single_page = await capture_run_list({"limit": 1, "offset": 0})
    multi_queries, multi_page = await capture_run_list({"limit": 10})
    assert len(single_page["items"]) == 1
    assert {item["id"] for item in multi_page["items"]} == {one_missing, two_missing}
    assert multi_queries <= single_queries, (
        f"列出 2 条运行发出 {multi_queries} 条 SQL，超过列出 1 条运行的 "
        f"{single_queries} 条：unknown_checks 聚合不应逐运行查询"
    )
    summaries = {
        run_id: (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
        for run_id in (one_missing, two_missing)
    }
    assert summaries[one_missing] == history_summary
    assert summaries[two_missing]["unknown_checks"] == 2
    for kind, content in history_reports.items():
        report = await client.get(f"/api/v1/runs/{one_missing}/reports/{kind}")
        assert report.content == content


async def test_repeat_change_within_unstable(client: AsyncClient) -> None:
    build = await _seed_repeat_suite(client)
    baseline = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations({5}, label="baseline", object_prefix="old"),
        label="baseline",
        key="repeat-baseline-01",
    )
    candidate = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations({2, 3, 4, 5}, label="candidate", object_prefix="new"),
        label="candidate",
        key="repeat-candidate-01",
    )

    compared = await client.post(
        f"/api/v1/runs/{candidate['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert compared.status_code == 200, compared.text
    body = compared.json()
    assert body["comparison"]["changes"] == [
        {
            "case_id": "repeat",
            "row_id": "row",
            "before": "UNSTABLE",
            "after": "UNSTABLE",
            "before_counts": {"planned": 5, "passed": 4, "failed": 1, "unknown": 0},
            "after_counts": {"planned": 5, "passed": 1, "failed": 4, "unknown": 0},
        }
    ]
    assert body["comparison_decision"]["decision"] == "BLOCKED"
    assert body["sealed_decision"]["run_id"] == candidate["id"]
    evidence = body["comparison"]["rule_evidence"]
    assert len(evidence) == 5
    candidate_failures = [entry for entry in evidence if entry["side"] == "candidate"]
    assert {entry["rep"] for entry in candidate_failures} == {2, 3, 4, 5}
    for entry in evidence:
        assert entry["case_id"] == "repeat"
        assert entry["row_id"] == "row"
        assert entry["check_id"] == "no_issue"
        assert entry["status"] == "FAIL"
        assert entry["blocking"] is True
        assert entry["first_failure"] is True
        assert entry["trial_id"].startswith("tr_")
        assert entry["sources"] == ["audit"]
        assert entry["source_id"]


async def test_missing_trial_record_has_rule_evidence(client: AsyncClient) -> None:
    build = await _seed_repeat_suite(client)
    baseline = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(set(), label="baseline", object_prefix="tmp-run-base"),
        label="baseline",
        key="missing-record-baseline-01",
    )
    candidate = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(set(), label="candidate", object_prefix="tmp-run-cand")[:4],
        label="candidate",
        key="missing-record-candidate-01",
    )
    compared = await client.post(
        f"/api/v1/runs/{candidate['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert compared.status_code == 200, compared.text
    body = compared.json()
    assert body["comparison_decision"]["decision"] == "INCOMPLETE"
    assert body["comparison"]["changes"] == [
        {
            "case_id": "repeat",
            "row_id": "row",
            "before": "STABLE",
            "after": "INCOMPLETE",
            "before_counts": {"planned": 5, "passed": 5, "failed": 0, "unknown": 0},
            "after_counts": {"planned": 5, "passed": 4, "failed": 0, "unknown": 1},
        }
    ]
    summary = (await client.get(f"/api/v1/runs/{candidate['id']}/summary")).json()
    assert summary["totals"]["unknown"] == 1
    assert summary["unknown_checks"] == 0
    listed = {run["id"]: run for run in (await client.get("/api/v1/runs")).json()["items"]}
    assert listed[candidate["id"]]["outcome"]["unknown"] == 1
    assert listed[candidate["id"]]["outcome"]["unknown_checks"] == 0
    candidate_trials = (await client.get(f"/api/v1/runs/{candidate['id']}/trials")).json()["items"]
    missing_trial = next(trial for trial in candidate_trials if trial["rep"] == 5)
    missing_detail = (await client.get(f"/api/v1/trials/{missing_trial['id']}")).json()
    assert missing_detail["trial"]["verdict"] == "UNKNOWN"
    assert missing_detail["trial"]["reason"] == "MISSING_RECORD"
    assert missing_detail["result"]["checks"] == []
    assert missing_detail["unknown_checks"] == 0
    analysis = await client.get(f"/api/v1/runs/{candidate['id']}/reports/analysis")
    assert "失败 0 次，无法判定 1 次，缺证检查 0 项" in analysis.text
    assert "存在缺证检查项：`" not in analysis.text
    assert "无检查明细的未判定样例测试" in analysis.text
    assert "`repeat`/`row`#`5`" in analysis.text
    assert "缺少记录（`MISSING_RECORD`）" in analysis.text
    test_report = await client.get(f"/api/v1/runs/{candidate['id']}/reports/test")
    assert "失败 0 次，无法判定 1 次，缺证检查 0 项" in test_report.text
    assert "缺少记录（`MISSING_RECORD`）" in test_report.text
    missing = [
        entry
        for entry in body["comparison"]["rule_evidence"]
        if entry["side"] == "candidate" and entry["rep"] == 5
    ]
    assert len(missing) == 1
    entry = missing[0]
    assert entry["check_id"] == "trial_record"
    assert entry["status"] == "UNKNOWN"
    assert entry["reason"] == "MISSING_RECORD"
    assert entry["verdict"] == "UNKNOWN"
    assert entry["case_id"] == "repeat"
    assert entry["row_id"] == "row"
    assert entry["trial_id"].startswith("tr_")
    assert entry["blocking"] is False
    assert entry["first_unknown"] is True
    assert entry["first_failure"] is False
    assert entry["actual"] is None
    assert entry["expected"] is None
    assert entry["source_id"] is None
    assert entry["sources"] == []
    assert entry["artifact_ids"] == []


async def test_historical_external_facts_cannot_clear_comparison(client: AsyncClient) -> None:
    build = await _seed_repeat_suite(client)
    observations = _repeat_observations(set(), label="ci", object_prefix="run")
    observations[1]["source_id"] = "legacy-audit"
    old = await _import_repeat_run(client, build["id"], observations, label="ci", key="legacy-ci")
    clean = await _import_repeat_run(client, build["id"], observations, label="ci", key="clean-ci")
    async with engine.begin() as conn:
        await conn.execute(
            text("UPDATE observations SET evidence = NULL WHERE run_id = :id AND rep = 2"),
            {"id": old["id"]},
        )

    for candidate, baseline, side in ((clean, old, "baseline"), (old, clean, "candidate")):
        response = await client.post(
            f"/api/v1/runs/{candidate['id']}/comparisons", json={"basis_run_id": baseline["id"]}
        )
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["sealed_decision"]["decision"] == "CLEAR"
        assert body["comparison_decision"]["decision"] == "INCOMPLETE"
        [gap] = body["comparison"]["rule_evidence"]
        assert (gap["side"], gap["rep"], gap["source_id"]) == (side, 2, "legacy-audit")
        assert (gap["status"], gap["reason"]) == ("UNKNOWN", "MISSING_EVIDENCE")
        assert gap["sources"] == []
        [change] = body["comparison"]["changes"]
        counts = change["before_counts" if side == "baseline" else "after_counts"]
        assert counts == {"planned": 5, "passed": 4, "failed": 0, "unknown": 1}

    mixed = _repeat_observations({3}, label="ci", object_prefix="run", missing_reps={4})
    blocked = await _import_repeat_run(client, build["id"], mixed, label="ci", key="blocked-ci")
    response = await client.post(
        f"/api/v1/runs/{blocked['id']}/comparisons", json={"basis_run_id": old["id"]}
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["comparison_decision"]["decision"] == "BLOCKED"
    assert [(e["side"], e["rep"], e["reason"]) for e in body["comparison"]["rule_evidence"]] == [
        ("baseline", 2, "MISSING_EVIDENCE"),
        ("candidate", 3, "ASSERTION_FAILED"),
        ("candidate", 4, "MISSING_FACT"),
    ]


async def test_comparison_failure_and_gap_refs(client: AsyncClient) -> None:
    await create_system(client, "compare-refs")
    baseline_build = await create_build(client, "compare-refs", "v1")
    candidate_build = await create_build(client, "compare-refs", "v2")
    spec = {
        "name": "版本差异样例",
        "cases": [
            {
                "id": "samples",
                "name": "固定样例",
                "rows": [
                    {"id": "row-fail", "values": {"object": "sample-1", "expected": 0}},
                    {"id": "row-gap", "values": {"object": "sample-2", "expected": 0}},
                ],
                "sources": {"business": {"count": "int"}},
                "checks": [
                    {
                        "id": "count_matches",
                        "actual": "facts.business.count",
                        "op": "eq",
                        "expected": {"$": "row.expected"},
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "compare", spec)

    def observation(
        row_id: str,
        object_id: str,
        count: int | None,
        *,
        source_id: str,
        missing_reason: str | None = None,
    ) -> dict[str, Any]:
        evidence: dict[str, Any] = {
            "source": "business",
            "step": 1,
            "object": object_id,
            "observed_at_ms": 1760000300000,
            "facts": {} if count is None else {"count": count},
        }
        if missing_reason is not None:
            evidence["missing_reason"] = missing_reason
        return {
            "case_id": "samples",
            "row_id": row_id,
            "rep": 1,
            "source_id": source_id,
            "evidence": [evidence],
        }

    async def import_run(
        build_id: str, label: str, observations: list[dict[str, Any]]
    ) -> dict[str, Any]:
        res = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": "compare-refs",
                "build_id": build_id,
                "suite": {"id": "compare", "version": 1},
                "repeats": 1,
                "selection": {"kind": "all"},
                "source_label": label,
                "observations": observations,
            },
            headers={"Idempotency-Key": f"refs-{label}"},
        )
        assert res.status_code == 202, res.text
        return res.json()

    baseline = await import_run(
        baseline_build["id"],
        "baseline",
        [
            observation("row-fail", "sample-1", 0, source_id="baseline-business-1"),
            observation("row-gap", "sample-2", 0, source_id="baseline-business-2"),
        ],
    )
    candidate = await import_run(
        candidate_build["id"],
        "candidate",
        [
            observation("row-fail", "sample-1", 1, source_id="candidate-business-1"),
            observation(
                "row-gap",
                "sample-2",
                None,
                source_id="candidate-business-2",
                missing_reason="业务记录未返回",
            ),
        ],
    )

    baseline_trials = {
        trial["row_id"]: trial
        for trial in (await client.get(f"/api/v1/runs/{baseline['id']}/trials")).json()["items"]
    }
    candidate_trials = {
        trial["row_id"]: trial
        for trial in (await client.get(f"/api/v1/runs/{candidate['id']}/trials")).json()["items"]
    }
    assert {row: trial["verdict"] for row, trial in baseline_trials.items()} == {
        "row-fail": "PASS",
        "row-gap": "PASS",
    }
    assert {row: trial["verdict"] for row, trial in candidate_trials.items()} == {
        "row-fail": "FAIL",
        "row-gap": "UNKNOWN",
    }

    compared = await client.post(
        f"/api/v1/runs/{candidate['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert compared.status_code == 200, compared.text
    body = compared.json()
    assert body["sealed_decision"]["decision"] == "BLOCKED"
    assert body["comparison_decision"]["decision"] == "BLOCKED"
    assert body["comparison"]["changes"] == [
        {
            "case_id": "samples",
            "row_id": "row-fail",
            "before": "STABLE",
            "after": "UNSTABLE",
            "before_counts": {"planned": 1, "passed": 1, "failed": 0, "unknown": 0},
            "after_counts": {"planned": 1, "passed": 0, "failed": 1, "unknown": 0},
        },
        {
            "case_id": "samples",
            "row_id": "row-gap",
            "before": "STABLE",
            "after": "INCOMPLETE",
            "before_counts": {"planned": 1, "passed": 1, "failed": 0, "unknown": 0},
            "after_counts": {"planned": 1, "passed": 0, "failed": 0, "unknown": 1},
        },
    ]
    evidence = body["comparison"]["rule_evidence"]
    assert [
        (
            entry["side"],
            entry["run_id"],
            entry["case_id"],
            entry["row_id"],
            entry["rep"],
            entry["trial_id"],
            entry["verdict"],
            entry["check_id"],
            entry["status"],
            entry["reason"],
        )
        for entry in evidence
    ] == [
        (
            "candidate",
            candidate["id"],
            "samples",
            "row-fail",
            1,
            candidate_trials["row-fail"]["id"],
            "FAIL",
            "count_matches",
            "FAIL",
            "ASSERTION_FAILED",
        ),
        (
            "candidate",
            candidate["id"],
            "samples",
            "row-gap",
            1,
            candidate_trials["row-gap"]["id"],
            "UNKNOWN",
            "count_matches",
            "UNKNOWN",
            "MISSING_FACT",
        ),
    ]
    fail_entry, gap_entry = evidence
    assert (fail_entry["blocking"], fail_entry["first_failure"], fail_entry["first_unknown"]) == (
        True,
        True,
        False,
    )
    assert (fail_entry["actual"], fail_entry["expected"]) == (1, 0)
    assert (fail_entry["source_id"], fail_entry["sources"], fail_entry["artifact_ids"]) == (
        "candidate-business-1",
        ["business"],
        [],
    )
    assert (gap_entry["blocking"], gap_entry["first_failure"], gap_entry["first_unknown"]) == (
        True,
        False,
        True,
    )
    assert (gap_entry["actual"], gap_entry["expected"]) == (None, 0)
    assert (gap_entry["source_id"], gap_entry["sources"], gap_entry["artifact_ids"]) == (
        "candidate-business-2",
        ["business"],
        [],
    )

    fail_detail = (await client.get(f"/api/v1/trials/{candidate_trials['row-fail']['id']}")).json()
    assert fail_detail["result"]["checks"][0]["status"] == "FAIL"
    assert fail_detail["evidence"][0]["object"] == "sample-1"
    assert fail_detail["evidence"][0]["facts"] == {"count": 1}
    gap_detail = (await client.get(f"/api/v1/trials/{candidate_trials['row-gap']['id']}")).json()
    assert gap_detail["trial"]["reason"] == "MISSING_FACT"
    assert gap_detail["result"]["checks"][0]["status"] == "UNKNOWN"
    assert gap_detail["evidence"][0]["object"] == "sample-2"
    assert gap_detail["evidence"][0]["facts"] == {}
    assert gap_detail["evidence"][0]["missing_reason"] == "业务记录未返回"


async def test_evidence_comparability(client: AsyncClient) -> None:
    build = await _seed_repeat_suite(client)
    baseline = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(set(), label="baseline-clean", object_prefix="tmp-run-a"),
        label="baseline-clean",
        key="compat-baseline-01",
    )
    same_conditions = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(set(), label="candidate-clean", object_prefix="tmp-run-b"),
        label="candidate-clean",
        key="compat-candidate-01",
    )

    # Temporary run IDs are evidence data, not execution conditions.
    compared = await client.post(
        f"/api/v1/runs/{same_conditions['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert compared.status_code == 200, compared.text
    assert compared.json()["comparison"]["changes"] == []

    # A different build version remains comparable when execution conditions match.
    other_build = await create_build(client, "repeat-system", "v3")
    other_build_run = await _import_repeat_run(
        client,
        other_build["id"],
        _repeat_observations(set(), label="other-build", object_prefix="tmp-run-v3"),
        label="other-build",
        key="compat-build-01",
    )
    build_compared = await client.post(
        f"/api/v1/runs/{other_build_run['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert build_compared.status_code == 200, build_compared.text
    assert build_compared.json()["comparison"]["changes"] == []
    assert build_compared.json()["comparison_decision"]["decision"] == "CLEAR"

    # Partial rerun passes on its own but cannot release a full change.
    partial = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(set(), label="partial", object_prefix="tmp-run-p"),
        label="partial",
        key="compat-partial-01",
        selection={"kind": "selected", "pairs": [{"case_id": "repeat", "row_id": "row"}]},
    )
    partial_compared = await client.post(
        f"/api/v1/runs/{partial['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert partial_compared.status_code == 200, partial_compared.text
    partial_body = partial_compared.json()
    assert partial_body["sealed_decision"]["decision"] == "CLEAR"
    assert partial_body["comparison_decision"]["decision"] == "INCOMPLETE"
    assert partial_body["gate_decision"]["decision"] == "INCOMPLETE"

    # A partial baseline also prevents a full candidate from releasing.
    partial_basis = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(set(), label="partial-basis", object_prefix="tmp-run-pb"),
        label="partial-basis",
        key="compat-partial-basis-01",
        selection={"kind": "selected", "pairs": [{"case_id": "repeat", "row_id": "row"}]},
    )
    reverse_compared = await client.post(
        f"/api/v1/runs/{same_conditions['id']}/comparisons",
        json={"basis_run_id": partial_basis["id"]},
    )
    assert reverse_compared.status_code == 200, reverse_compared.text
    reverse_body = reverse_compared.json()
    assert reverse_body["sealed_decision"]["decision"] == "CLEAR"
    assert reverse_body["comparison_decision"]["decision"] == "INCOMPLETE"

    # Unknown evidence is never counted as passing and cannot release.
    candidate_unknown = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(
            set(), label="candidate-unknown", object_prefix="tmp-run-u", missing_reps={5}
        ),
        label="candidate-unknown",
        key="compat-unknown-01",
    )
    unknown_compared = await client.post(
        f"/api/v1/runs/{candidate_unknown['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert unknown_compared.status_code == 200, unknown_compared.text
    unknown_body = unknown_compared.json()
    assert unknown_body["comparison"]["changes"] == [
        {
            "case_id": "repeat",
            "row_id": "row",
            "before": "STABLE",
            "after": "INCOMPLETE",
            "before_counts": {"planned": 5, "passed": 5, "failed": 0, "unknown": 0},
            "after_counts": {"planned": 5, "passed": 4, "failed": 0, "unknown": 1},
        }
    ]
    assert unknown_body["comparison_decision"]["decision"] == "INCOMPLETE"
    assert any(
        entry["side"] == "candidate"
        and entry["status"] == "UNKNOWN"
        and entry["check_id"] == "no_issue"
        for entry in unknown_body["comparison"]["rule_evidence"]
    )

    # Baseline evidence gaps also prevent release even when candidate passes.
    baseline_incomplete = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(
            set(), label="baseline-unknown", object_prefix="tmp-run-bu", missing_reps={1}
        ),
        label="baseline-unknown",
        key="compat-baseline-unknown-01",
    )
    baseline_gap_compared = await client.post(
        f"/api/v1/runs/{same_conditions['id']}/comparisons",
        json={"basis_run_id": baseline_incomplete["id"]},
    )
    assert baseline_gap_compared.status_code == 200, baseline_gap_compared.text
    baseline_gap_body = baseline_gap_compared.json()
    assert baseline_gap_body["sealed_decision"]["decision"] == "CLEAR"
    assert baseline_gap_body["comparison_decision"]["decision"] == "INCOMPLETE"
    assert any(
        entry["side"] == "baseline"
        and entry["status"] == "UNKNOWN"
        and entry["check_id"] == "no_issue"
        for entry in baseline_gap_body["comparison"]["rule_evidence"]
    )

    # Device and data seed are fixed conditions and explained when mismatched.
    async def import_with_condition(condition: dict[str, Any], key: str) -> dict[str, Any]:
        res = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": "repeat-system",
                "build_id": build["id"],
                "suite": {"id": "repeat", "version": 1},
                "repeats": 5,
                "selection": {"kind": "all"},
                "source_label": key,
                "observations": _repeat_observations(set(), label=key, object_prefix=f"tmp-{key}"),
                **condition,
            },
            headers={"Idempotency-Key": key},
        )
        assert res.status_code == 202, res.text
        return res.json()

    for condition, field_name, label in (
        ({"device": "mobile"}, "device", "设备"),
        ({"data_seed": "seed-2"}, "data_seed", "数据种子"),
    ):
        conditioned = await import_with_condition(condition, f"compat-{field_name}-01")
        res = await client.post(
            f"/api/v1/runs/{conditioned['id']}/comparisons",
            json={"basis_run_id": baseline["id"]},
        )
        assert res.status_code == 422
        assert res.json()["code"] == "BASIS_MISMATCH"
        assert label in res.json()["message"]
        assert field_name in res.json()["message"]

    # Another system is incompatible even with identical suite and conditions.
    await create_system(client, "repeat-other")
    other_system_build = await create_build(client, "repeat-other", "v2")
    other_system = await import_with_condition(
        {"system_id": "repeat-other", "build_id": other_system_build["id"]}, "compat-system-01"
    )
    system_mismatch = await client.post(
        f"/api/v1/runs/{other_system['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert system_mismatch.status_code == 422, system_mismatch.text
    assert system_mismatch.json()["code"] == "BASIS_MISMATCH"
    assert system_mismatch.json()["field"] == "basis_run_id"
    assert "被测对象" in system_mismatch.json()["message"]
    assert "system_id" in system_mismatch.json()["message"]

    # Different repeat count is incompatible and explained.
    fewer_reps = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(set(), label="fewer-reps", object_prefix="tmp-run-c")[:3],
        label="fewer-reps",
        key="compat-repeats-01",
        repeats=3,
    )
    mismatch = await client.post(
        f"/api/v1/runs/{fewer_reps['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert mismatch.status_code == 422
    assert mismatch.json()["code"] == "BASIS_MISMATCH"
    assert mismatch.json()["field"] == "basis_run_id"
    assert "重复次数" in mismatch.json()["message"]
    assert "repeats" in mismatch.json()["message"]

    # Different task version is incompatible and explained.
    current_v1 = (await client.get("/api/v1/suites/repeat/versions/1")).json()["spec"]
    edited = copy.deepcopy(current_v1)
    edited["name"] = "重复稳定性 v2"
    saved_v2 = await client.post(
        "/api/v1/suites/repeat/versions",
        json={"expected_version": 1, "spec": edited},
    )
    assert saved_v2.status_code == 201, saved_v2.text
    new_version = await _import_repeat_run(
        client,
        build["id"],
        _repeat_observations(set(), label="new-version", object_prefix="tmp-run-d"),
        label="new-version",
        key="compat-version-01",
        suite_version=2,
    )
    mismatch = await client.post(
        f"/api/v1/runs/{new_version['id']}/comparisons",
        json={"basis_run_id": baseline["id"]},
    )
    assert mismatch.status_code == 422
    assert mismatch.json()["code"] == "BASIS_MISMATCH"
    assert "测试集版本" in mismatch.json()["message"]
    assert "suite_version" in mismatch.json()["message"]

    # Different sample rows are incompatible and explained.
    two_row_spec = {
        "name": "样本行",
        "cases": [
            {
                "id": "repeat",
                "name": "样本行",
                "rows": [
                    {"id": "row", "values": {"note": "a"}},
                    {"id": "row2", "values": {"note": "b"}},
                ],
                "sources": {"audit": {"count": "int"}},
                "checks": [
                    {
                        "id": "no_issue",
                        "actual": "facts.audit.count",
                        "op": "eq",
                        "expected": 0,
                        "block": True,
                    }
                ],
            }
        ],
    }
    await save_suite(client, "sample-rows", two_row_spec)
    full_obs = [
        {
            "case_id": "repeat",
            "row_id": row_id,
            "rep": 1,
            "evidence": [
                {
                    "source": "audit",
                    "step": 1,
                    "object": f"suite-{row_id}",
                    "observed_at_ms": 1760000200000,
                    "facts": {"count": 0},
                }
            ],
        }
        for row_id in ("row", "row2")
    ]

    async def import_sample(selection: dict[str, Any], key: str) -> dict[str, Any]:
        wanted_rows = (
            {pair["row_id"] for pair in selection.get("pairs", [])}
            if selection["kind"] == "selected"
            else None
        )
        observations = [
            obs for obs in full_obs if wanted_rows is None or obs["row_id"] in wanted_rows
        ]
        res = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": "repeat-system",
                "build_id": build["id"],
                "suite": {"id": "sample-rows", "version": 1},
                "repeats": 1,
                "selection": selection,
                "source_label": key,
                "observations": observations,
            },
            headers={"Idempotency-Key": key},
        )
        assert res.status_code == 202, res.text
        return res.json()

    full = await import_sample({"kind": "all"}, "sample-full-01")
    subset = await import_sample(
        {"kind": "selected", "pairs": [{"case_id": "repeat", "row_id": "row"}]},
        "sample-subset-01",
    )
    mismatch = await client.post(
        f"/api/v1/runs/{subset['id']}/comparisons",
        json={"basis_run_id": full["id"]},
    )
    assert mismatch.status_code == 422
    assert mismatch.json()["code"] == "BASIS_MISMATCH"
    assert "样例" in mismatch.json()["message"] or "rows" in mismatch.json()["message"]

    options = await client.get("/api/v1/runs", params={"baseline_for": baseline["id"]})
    listed = {item["id"]: item for item in options.json()["items"]}
    assert listed[partial["id"]]["mismatches"] == []
    assert listed[partial["id"]]["outcome"]["decision"] == "CLEAR"
    assert listed[partial_basis["id"]]["mismatches"] == []
    assert listed[other_build_run["id"]]["mismatches"] == []
    assert listed[other_system["id"]]["mismatches"] == ["被测对象"]
    assert listed[candidate_unknown["id"]]["outcome"]["unknown"] == 1
    assert listed[new_version["id"]]["mismatches"] == ["测试集版本"]
    assert listed[full["id"]]["mismatches"] == ["测试集", "样例", "重复次数"]
    assert "数据种子" in [label for run in listed.values() for label in run["mismatches"]]
    assert "seed-2" not in options.text


async def test_comparison_source_kind_mismatch(client: AsyncClient) -> None:
    builds = await _seed_metadata(client)
    live_created = await _start_live(
        client, _live_payload(builds["v2"]["id"]), "comparison-source-live"
    )
    assert live_created.status_code == 202, live_created.text
    live_run = live_created.json()
    await drain_run(live_run["id"])
    imported = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": "test-lens",
            "build_id": builds["v2"]["id"],
            "suite": {"id": "metadata", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "imported-same-rows",
            "observations": [
                {
                    "case_id": "metadata",
                    "row_id": row_id,
                    "rep": 1,
                    "source_id": f"source-kind-{row_id}",
                    "facts": {"inspect": {"present": True, "length": 10}},
                }
                for row_id in ("system_id", "commit", "build")
            ],
        },
        headers={"Idempotency-Key": "comparison-source-import"},
    )
    assert imported.status_code == 202, imported.text
    imported_run = imported.json()

    mismatch = await client.post(
        f"/api/v1/runs/{imported_run['id']}/comparisons",
        json={"basis_run_id": live_run["id"]},
    )
    assert mismatch.status_code == 422, mismatch.text
    assert mismatch.json()["code"] == "BASIS_MISMATCH"
    assert mismatch.json()["field"] == "basis_run_id"
    assert "执行方式" in mismatch.json()["message"]
    assert "source_kind" in mismatch.json()["message"]

    options = await client.get("/api/v1/runs", params={"baseline_for": live_run["id"]})
    listed = {item["id"]: item["mismatches"] for item in options.json()["items"]}
    assert listed[imported_run["id"]] == ["运行来源", "执行方式", "执行策略连接白名单"]


async def test_discovery_review_to_version(client: AsyncClient) -> None:
    exploration_body = {
        "url": "http://127.0.0.1:9/suites",
        "goal": "核对测试集首次发布后的版本历史",
        "stop_reason": "goal_not_reached",
        "steps": [
            {
                "source": "ui",
                "step": 1,
                "object": "/suites",
                "observed_at_ms": 1760000001000,
                "facts": {"action": "open_suites", "path": "/suites"},
                "attachment_ref": "shot-001",
            },
            {
                "source": "agent",
                "step": 2,
                "object": "/suites",
                "observed_at_ms": 1760000002000,
                "facts": {
                    "action": "finish",
                    "goal_reached": False,
                    "goal_basis": "版本历史未展开",
                },
                "attachment_ref": None,
                "missing_reason": "截图不可用",
            },
        ],
        "missing_evidence": ["移动端截图"],
    }
    seeded = await seed_history_sample(
        url=exploration_body["url"],
        goal=exploration_body["goal"],
        stop_reason=exploration_body["stop_reason"],
        steps=exploration_body["steps"],
        missing_evidence=exploration_body["missing_evidence"],
    )
    exploration = (await client.get(f"/api/v1/explorations/{seeded['exploration_id']}")).json()

    rejected = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "REJECTED", "reason": "先补充展开版本历史后的截图"},
        headers={"Idempotency-Key": "discovery-reject-001"},
    )
    assert rejected.status_code == 201, rejected.text
    reject_review = rejected.json()
    assert reject_review["exploration_id"] == exploration["id"]
    assert reject_review["decision"] == "REJECTED"
    assert reject_review["reason"] == "先补充展开版本历史后的截图"
    assert reject_review["id"].startswith("rev_")

    fetched = await client.get(f"/api/v1/explorations/{exploration['id']}")
    assert fetched.status_code == 200
    assert fetched.json()["steps"] == exploration["steps"]
    assert fetched.json()["goal"] == exploration["goal"]
    assert fetched.json()["reviews"] == [reject_review]

    confirmed = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "确认需要核对发布前后的版本数"},
        headers={"Idempotency-Key": "discovery-confirm-001"},
    )
    assert confirmed.status_code == 201, confirmed.text
    confirm_review = confirmed.json()
    assert confirm_review["decision"] == "CONFIRMED"
    assert confirm_review["id"] != reject_review["id"]
    replay_confirm = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "确认需要核对发布前后的版本数"},
        headers={"Idempotency-Key": "discovery-confirm-001"},
    )
    assert replay_confirm.status_code == 201
    assert replay_confirm.json() == confirm_review
    review_conflict = await client.post(
        f"/api/v1/explorations/{exploration['id']}/reviews",
        json={"decision": "CONFIRMED", "reason": "换个理由"},
        headers={"Idempotency-Key": "discovery-confirm-001"},
    )
    assert review_conflict.status_code == 409
    assert review_conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"

    after_review = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    assert after_review["steps"] == exploration["steps"]
    assert [item["decision"] for item in after_review["reviews"]] == ["REJECTED", "CONFIRMED"]

    def discovery_spec() -> dict[str, Any]:
        return {
            **_external_version_spec(),
            "goal": "确认发布前后测试集版本数从零增加到一",
            "execution_binding": "external_sources",
        }

    # Confirming a discovery does not publish a task version by itself.
    assert (await client.get("/api/v1/suites/version-review")).status_code == 404

    source = {"exploration_id": exploration["id"], "review_id": reject_review["id"]}
    not_confirmed = await client.post(
        "/api/v1/suites/version-review/versions",
        json={"expected_version": 0, "spec": discovery_spec(), "source": source},
    )
    assert not_confirmed.status_code == 409, not_confirmed.text
    assert not_confirmed.json()["code"] == "REVIEW_NOT_CONFIRMED"
    assert not_confirmed.json()["field"] == "source.review_id"

    confirmed_source = {
        "exploration_id": exploration["id"],
        "review_id": confirm_review["id"],
    }
    missing_goal_spec = discovery_spec()
    del missing_goal_spec["goal"]
    missing_goal = await client.post(
        "/api/v1/suites/version-review/versions",
        json={
            "expected_version": 0,
            "spec": missing_goal_spec,
            "source": confirmed_source,
        },
    )
    assert missing_goal.status_code == 422, missing_goal.text
    assert missing_goal.json()["code"] == "VALIDATION_ERROR"
    assert missing_goal.json()["field"] == "spec.goal"

    missing_binding = discovery_spec()
    del missing_binding["execution_binding"]
    missing_binding_res = await client.post(
        "/api/v1/suites/version-review/versions",
        json={
            "expected_version": 0,
            "spec": missing_binding,
            "source": confirmed_source,
        },
    )
    assert missing_binding_res.status_code == 422, missing_binding_res.text
    assert missing_binding_res.json()["field"] == "spec.execution_binding"

    mismatched_binding = discovery_spec()
    mismatched_binding["execution_binding"] = "steps"
    mismatch_res = await client.post(
        "/api/v1/suites/version-review/versions",
        json={
            "expected_version": 0,
            "spec": mismatched_binding,
            "source": confirmed_source,
        },
    )
    assert mismatch_res.status_code == 422, mismatch_res.text
    assert mismatch_res.json()["field"] == "spec.execution_binding"

    publish_body = {
        "expected_version": 0,
        "spec": discovery_spec(),
        "source": confirmed_source,
    }
    published = await client.post(
        "/api/v1/suites/version-review/versions",
        json=publish_body,
        headers={"Idempotency-Key": "discovery-publish-001"},
    )
    assert published.status_code == 201, published.text
    assert published.json() == {"id": "version-review", "version": 1}
    replayed_publish = await client.post(
        "/api/v1/suites/version-review/versions",
        json=publish_body,
        headers={"Idempotency-Key": "discovery-publish-001"},
    )
    assert replayed_publish.status_code == 201
    assert replayed_publish.json() == published.json()
    publish_conflict = await client.post(
        "/api/v1/suites/version-review/versions",
        json={**publish_body, "spec": {**discovery_spec(), "name": "换一个名称"}},
        headers={"Idempotency-Key": "discovery-publish-001"},
    )
    assert publish_conflict.status_code == 409
    assert publish_conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    stale = await client.post(
        "/api/v1/suites/version-review/versions",
        json=publish_body,
    )
    assert stale.status_code == 409
    assert stale.json()["code"] == "VERSION_CONFLICT"
    assert stale.json()["field"] == "expected_version"

    version = (await client.get("/api/v1/suites/version-review/versions/1")).json()
    assert version["source"] == confirmed_source
    assert version["spec"]["goal"] == discovery_spec()["goal"]
    assert version["spec"]["execution_binding"] == "external_sources"
    assert version["spec"]["cases"] == discovery_spec()["cases"]
    suite_detail = (await client.get("/api/v1/suites/version-review")).json()
    assert suite_detail["versions"][0]["source"] == confirmed_source

    # The original exploration record remains unchanged after publishing.
    final_exploration = (await client.get(f"/api/v1/explorations/{exploration['id']}")).json()
    assert final_exploration["steps"] == exploration["steps"]
    assert final_exploration["missing_evidence"] == exploration["missing_evidence"]
    assert final_exploration["goal"] == exploration["goal"]

    listed = (await client.get("/api/v1/explorations")).json()
    assert listed["total"] == 1
    listed_item = listed["items"][0]
    assert listed_item["id"] == exploration["id"]
    assert listed_item["url"] == exploration["url"]
    assert listed_item["goal"] == exploration["goal"]
    assert listed_item["stop_reason"] == exploration["stop_reason"]
    assert listed_item["sources"] == ["ui", "agent"]
    assert listed_item["steps_count"] == 2
    assert listed_item["missing_evidence_count"] == 2
    assert listed_item["latest_review"] == confirm_review

    # Existing task can be edited directly into a new manual version.
    edited_spec = discovery_spec()
    edited_spec["name"] = "测试集版本历史 v2"
    manual = await client.post(
        "/api/v1/suites/version-review/versions",
        json={"expected_version": 1, "spec": edited_spec},
    )
    assert manual.status_code == 201, manual.text
    assert manual.json() == {"id": "version-review", "version": 2}
    manual_version = (await client.get("/api/v1/suites/version-review/versions/2")).json()
    assert manual_version["source"] is None
    assert manual_version["spec"]["goal"] == edited_spec["goal"]
    history = (await client.get("/api/v1/suites/version-review")).json()
    assert [(v["version"], v["source"]) for v in history["versions"]] == [
        (2, None),
        (1, confirmed_source),
    ]

    # Review decisions are append-only; the original record cannot be rewritten.
    async with engine.connect() as conn:
        before_count = await conn.scalar(
            text("SELECT count(*) FROM exploration_reviews WHERE exploration_id = :id"),
            {"id": exploration["id"]},
        )
    assert before_count == 2
    for statement in (
        "UPDATE exploration_reviews SET reason = '改写' WHERE id = :id",
        "DELETE FROM exploration_reviews WHERE id = :id",
    ):
        try:
            async with engine.begin() as conn:
                await conn.execute(text(statement), {"id": confirm_review["id"]})
        except DBAPIError:
            pass
        else:
            raise AssertionError("exploration review must be immutable")
    async with engine.connect() as conn:
        after_count = await conn.scalar(
            text("SELECT count(*) FROM exploration_reviews WHERE exploration_id = :id"),
            {"id": exploration["id"]},
        )
    assert after_count == 2


def _legacy_lookup(ctx: dict[str, Any], path: str) -> Any:
    value: Any = ctx
    for key in path.split("."):
        if not isinstance(value, dict) or key not in value:
            return None, False
        value = value[key]
    return value, True


def _legacy_checks(
    demo: dict[str, Any], observation: dict[str, Any]
) -> tuple[list[dict[str, Any]], dict[str, Any], str, str | None, bool]:
    spec = demo["suite"]["spec"]
    case = next(item for item in spec["cases"] if item["id"] == observation["case_id"])
    row = next(item for item in case["rows"] if item["id"] == observation["row_id"])
    grouped: dict[str, Any] = {}
    for entry in observation.get("evidence", []):
        grouped[entry["source"]] = dict(entry.get("facts") or {})
    ctx = {"row": row["values"], "facts": grouped}
    checks: list[dict[str, Any]] = []
    blocked = False
    for item in case["checks"]:
        actual, found = _legacy_lookup(ctx, item["actual"])
        raw_expected = item.get("expected")
        expected, expected_found = (
            _legacy_lookup(ctx, raw_expected["$"])
            if isinstance(raw_expected, dict)
            else (raw_expected, True)
        )
        reason: str | None = None
        if not found or not expected_found:
            status, reason = "UNKNOWN", "MISSING_FACT"
        elif item["op"] == "eq":
            status = "PASS" if type(actual) is type(expected) and actual == expected else "FAIL"
        elif item["op"] in ("gte", "lte"):
            if type(actual) is not int or type(expected) is not int:
                status, reason = "UNKNOWN", "INVALID_TYPE"
            else:
                ok = actual >= expected if item["op"] == "gte" else actual <= expected
                status = "PASS" if ok else "FAIL"
        else:
            raise AssertionError(f"unexpected history check op: {item['op']}")
        if status == "FAIL":
            reason = "ASSERTION_FAILED"
            blocked |= bool(item["block"])
        checks.append(
            {
                "id": item["id"],
                "status": status,
                "reason": reason,
                "actual": actual if found else None,
                "expected": expected if expected_found else None,
                "block": bool(item.get("block", False)),
            }
        )
    decided = [check for check in checks if check["status"] in ("PASS", "FAIL", "UNKNOWN")]
    verdict = next(
        value
        for value in ("FAIL", "UNKNOWN", "PASS")
        if any(check["status"] == value for check in decided)
    )
    reason = next(check["reason"] for check in decided if check["status"] == verdict)
    return checks, grouped, verdict, reason, blocked


async def _seed_pre_upgrade_history(
    client: AsyncClient,
    demo: dict[str, Any],
) -> dict[str, dict[str, Any]]:
    """Seed pre-upgrade sealed runs from historical raw observations."""
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    builds: dict[str, dict[str, Any]] = {}
    for item in demo["builds"]:
        builds[item["name"]] = await create_build(client, demo["system"]["id"], item["build"])
    await save_suite(client, demo["suite"]["id"], demo["suite"]["spec"])
    spec = demo["suite"]["spec"]
    rows = [
        {"case_id": case["id"], "row_id": row["id"]}
        for case in spec["cases"]
        for row in case["rows"]
    ]
    seeded: dict[str, dict[str, Any]] = {}
    base_ms = 1761000200000
    for index, batch in enumerate(demo["imports"]):
        build = builds[batch["build"]]
        run_id = new_id("run")
        created = base_ms + index * 100
        observations = batch["observations"]
        entries: list[dict[str, Any]] = []
        trial_rows: list[TrialModel] = []
        result_rows: list[TrialResultModel] = []
        observation_rows: list[ObservationModel] = []
        passed = failed = unknown = blocked_count = 0
        for obs in observations:
            trial_id = new_id("tr")
            checks, grouped, verdict, reason, blocked = _legacy_checks(demo, obs)
            entries.append(
                {
                    "case_id": obs["case_id"],
                    "row_id": obs["row_id"],
                    "rep": obs["rep"],
                    "verdict": verdict,
                    "result": {
                        "facts": grouped,
                        "checks": checks,
                        "source_id": obs["source_id"],
                        "blocked": blocked,
                    },
                }
            )
            trial_rows.append(
                TrialModel(
                    id=trial_id,
                    run_id=run_id,
                    case_id=obs["case_id"],
                    row_id=obs["row_id"],
                    rep=obs["rep"],
                    state="DONE",
                    epoch=0,
                )
            )
            result_rows.append(
                TrialResultModel(
                    trial_id=trial_id,
                    verdict=verdict,
                    reason=reason,
                    checks=checks,
                    facts=grouped,
                    source_id=obs["source_id"],
                    blocked=blocked,
                )
            )
            observation_rows.append(
                ObservationModel(
                    run_id=run_id,
                    case_id=obs["case_id"],
                    row_id=obs["row_id"],
                    rep=obs["rep"],
                    source_id=obs["source_id"],
                    facts=grouped,
                    evidence=obs["evidence"],
                )
            )
            passed += verdict == "PASS"
            failed += verdict == "FAIL"
            unknown += verdict == "UNKNOWN"
            blocked_count += blocked
        stable = sum(
            not any(
                other["case_id"] == key[0]
                and other["row_id"] == key[1]
                and other["verdict"] == "UNKNOWN"
                for other in entries
            )
            and not any(
                other["case_id"] == key[0]
                and other["row_id"] == key[1]
                and other["verdict"] == "FAIL"
                for other in entries
            )
            for key in {(entry["case_id"], entry["row_id"]) for entry in entries}
        )
        totals = {
            "planned": len(entries),
            "passed": passed,
            "failed": failed,
            "unknown": unknown,
            "blocked": blocked_count,
            "stable": stable,
            "rows": len({(entry["case_id"], entry["row_id"]) for entry in entries}),
        }
        if blocked_count:
            decision = "BLOCKED"
        elif unknown:
            decision = "INCOMPLETE"
        elif failed:
            decision = "FAILED"
        else:
            decision = "CLEAR"
        sha = hashlib.sha256(
            f"{demo['suite']['id']}:{batch['name']}:{batch['idempotency_key']}".encode()
        ).hexdigest()
        manifest = {
            "plan": {
                "system": {
                    "id": demo["system"]["id"],
                    "name": demo["system"]["name"],
                    "description": "",
                },
                "build": {
                    "id": build["id"],
                    "system_id": demo["system"]["id"],
                    "build": build["build"],
                    "commit": build.get("commit"),
                },
                "environment": None,
                "suite": {
                    "id": demo["suite"]["id"],
                    "version": 1,
                    "name": spec["name"],
                },
                "repeats": 1,
            },
            "selection": {"kind": "all"},
            "selection_rows": rows,
            "source": {"kind": "imported", "source_label": batch["source_label"]},
            "operations": [],
            "case_pools": {},
            "allowed_connections": [],
            "owner_user_id": None,
            "target": None,
            "device": None,
            "data_seed": None,
            "environment_fingerprint": sha,
            "evaluator_version": "v1",
            "metric_version": "v1",
            "observation_window": {"trial_timeout_ms": settings.trial_timeout_ms},
            "comparison_sha": sha,
        }
        report_created = created + 50
        test_md = (
            f"# 测试报告（升级前封存）\n\n"
            f"- 运行：{run_id}\n"
            f"- 封存结论：{decision}（当前范围通过）\n"
            f"- 通过 {passed} 次，失败 {failed} 次，无法判定 {unknown} 次\n"
        )
        analysis_md = f"# 分析报告（升级前封存）\n\n- 运行：{run_id}\n- 封存结论：{decision}\n"
        async with async_session_factory() as session:
            async with session.begin():
                run_row = RunModel(
                    id=run_id,
                    request_key=f"{batch['idempotency_key']}-{run_id}",
                    request_sha=sha,
                    owner_user_id=None,
                    system_id=demo["system"]["id"],
                    build_id=build["id"],
                    suite_id=demo["suite"]["id"],
                    suite_version=1,
                    selection_kind="all",
                    selection_pairs=None,
                    parent_run_id=None,
                    source_kind="imported",
                    source_label=batch["source_label"],
                    repeats=1,
                    expected=len(entries),
                    manifest=manifest,
                    comparison_sha=sha,
                    state="QUEUED",
                    created_ms=created,
                    ended_ms=None,
                )
                session.add(run_row)
                await session.flush()
                for trial in trial_rows:
                    trial.state = "READY"
                session.add_all(trial_rows)
                await session.flush()
                session.add_all(result_rows)
                session.add_all(observation_rows)
                session.add(
                    SummaryModel(
                        run_id=run_id,
                        totals=totals,
                        by_case={case["id"]: dict(totals) for case in spec["cases"]},
                        scores=[],
                        metric_version="v1",
                        created_ms=report_created,
                    )
                )
                await session.flush()
                for trial in trial_rows:
                    trial.state = "DONE"
                await session.flush()
                session.add(
                    ReportModel(
                        run_id=run_id,
                        gate_decision={"policy_version": "v1", "decision": decision},
                        test_md=test_md,
                        analysis_md=analysis_md,
                        created_ms=report_created,
                    )
                )
                await session.flush()
                run_row.state = "FINISHED"
                run_row.ended_ms = created + 40
                await session.flush()
        seeded[batch["name"]] = {
            "id": run_id,
            "build_id": build["id"],
            "source_label": batch["source_label"],
            "decision": decision,
            "reports": {"test": test_md, "analysis": analysis_md},
        }
    return seeded


async def _import_clean_history_run(
    client: AsyncClient, demo: dict[str, Any], build_id: str
) -> dict[str, Any]:
    observations = copy.deepcopy(demo["imports"][0]["observations"])
    for obs in observations:
        for entry in obs["evidence"]:
            if entry["source"] == "business":
                entry["window_completeness"] = "complete"
                entry.pop("missing_reason", None)
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build_id,
            "suite": {"id": demo["suite"]["id"], "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "clean-history-sample",
            "observations": observations,
        },
        headers={"Idempotency-Key": "clean-history-sample-01"},
    )
    assert response.status_code == 202, response.text
    return response.json()


async def test_含未核实计数的历史全量候选不能得到比较_CLEAR(client: AsyncClient) -> None:
    demo = copy.deepcopy(fixture("pre-upgrade-history"))
    seeded = await _seed_pre_upgrade_history(client, demo)
    clean = await _import_clean_history_run(client, demo, seeded["baseline"]["build_id"])
    clean_trials = (await client.get(f"/api/v1/runs/{clean['id']}/trials")).json()["items"]
    assert {trial["verdict"] for trial in clean_trials} == {"PASS"}
    assert (await client.get(f"/api/v1/runs/{clean['id']}/gate-decision")).json()[
        "decision"
    ] == "CLEAR"

    async def reports(run_id: str) -> dict[str, bytes]:
        return {
            kind: (await client.get(f"/api/v1/runs/{run_id}/reports/{kind}")).content
            for kind in ("test", "analysis")
        }

    historical_before = {
        name: await reports(seeded[name]["id"]) for name in ("baseline", "candidate")
    }
    sealed_before = {
        name: (await client.get(f"/api/v1/runs/{seeded[name]['id']}/gate-decision")).json()
        for name in ("baseline", "candidate")
    }

    # Direction 1: stale historical material is the candidate.
    compared = await client.post(
        f"/api/v1/runs/{seeded['candidate']['id']}/comparisons",
        json={"basis_run_id": clean["id"]},
    )
    assert compared.status_code == 200, compared.text
    body = compared.json()
    assert body["sealed_decision"]["decision"] == "CLEAR"
    assert body["comparison_decision"]["decision"] == "INCOMPLETE"
    gaps = body["comparison"]["rule_evidence"]
    assert [
        (
            entry["side"],
            entry["run_id"],
            entry["row_id"],
            entry["check_id"],
            entry["status"],
            entry["reason"],
        )
        for entry in gaps
    ] == [
        (
            "candidate",
            seeded["candidate"]["id"],
            "ex-facts-with-missing",
            "created_once",
            "UNKNOWN",
            "CONTRADICTORY_EVIDENCE",
        ),
        (
            "candidate",
            seeded["candidate"]["id"],
            "ex-undeclared-window",
            "created_once",
            "UNKNOWN",
            "WINDOW_UNKNOWN",
        ),
    ]
    changes = {change["row_id"]: change for change in body["comparison"]["changes"]}
    assert set(changes) == {"ex-facts-with-missing", "ex-undeclared-window"}
    for change in changes.values():
        assert change["before_counts"] == {"planned": 1, "passed": 1, "failed": 0, "unknown": 0}
        assert change["after_counts"] == {"planned": 1, "passed": 0, "failed": 0, "unknown": 1}
        assert change["before"] == "STABLE" and change["after"] == "INCOMPLETE"

    # Swapped direction: the same stale historical material is the baseline.
    swapped = await client.post(
        f"/api/v1/runs/{clean['id']}/comparisons",
        json={"basis_run_id": seeded["baseline"]["id"]},
    )
    assert swapped.status_code == 200, swapped.text
    swapped_body = swapped.json()
    assert swapped_body["sealed_decision"]["decision"] == "CLEAR"
    assert swapped_body["comparison_decision"]["decision"] == "INCOMPLETE"
    swapped_gaps = swapped_body["comparison"]["rule_evidence"]
    assert {
        (
            entry["side"],
            entry["run_id"],
            entry["row_id"],
            entry["check_id"],
            entry["status"],
            entry["reason"],
        )
        for entry in swapped_gaps
    } == {
        (
            "baseline",
            seeded["baseline"]["id"],
            "ex-facts-with-missing",
            "created_once",
            "UNKNOWN",
            "CONTRADICTORY_EVIDENCE",
        ),
        (
            "baseline",
            seeded["baseline"]["id"],
            "ex-undeclared-window",
            "created_once",
            "UNKNOWN",
            "WINDOW_UNKNOWN",
        ),
    }
    for change in swapped_body["comparison"]["changes"]:
        assert change["before_counts"] == {"planned": 1, "passed": 0, "failed": 0, "unknown": 1}
        assert change["after_counts"] == {"planned": 1, "passed": 1, "failed": 0, "unknown": 0}

    for name in ("baseline", "candidate"):
        assert await reports(seeded[name]["id"]) == historical_before[name]
        assert (
            await client.get(f"/api/v1/runs/{seeded[name]['id']}/gate-decision")
        ).json() == sealed_before[name]


async def test_历史外部事实缺少必需来源记录指明侧行与检查项(client: AsyncClient) -> None:
    demo = copy.deepcopy(fixture("pre-upgrade-history"))
    seeded = await _seed_pre_upgrade_history(client, demo)
    clean = await _import_clean_history_run(client, demo, seeded["baseline"]["build_id"])
    candidate_id = seeded["candidate"]["id"]
    evidence = copy.deepcopy(demo["imports"][1]["observations"][0]["evidence"])
    evidence = [entry for entry in evidence if entry["source"] != "business"]
    async with engine.begin() as conn:
        await conn.execute(
            text(
                "UPDATE observations SET evidence = CAST(:evidence AS jsonb) "
                "WHERE run_id = :run_id AND row_id = :row_id"
            ),
            {
                "evidence": json.dumps(evidence, ensure_ascii=False),
                "run_id": candidate_id,
                "row_id": "ex-undeclared-window",
            },
        )
    before = {
        kind: (await client.get(f"/api/v1/runs/{candidate_id}/reports/{kind}")).content
        for kind in ("test", "analysis")
    }
    response = await client.post(
        f"/api/v1/runs/{candidate_id}/comparisons",
        json={"basis_run_id": clean["id"]},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["sealed_decision"]["decision"] == "CLEAR"
    assert body["comparison_decision"]["decision"] == "INCOMPLETE"
    gaps = {
        (entry["side"], entry["row_id"], entry["check_id"]): entry
        for entry in body["comparison"]["rule_evidence"]
    }
    missing = gaps[("candidate", "ex-undeclared-window", "created_once")]
    assert missing["status"] == "UNKNOWN"
    assert missing["reason"] == "MISSING_SOURCE"
    assert missing["run_id"] == candidate_id
    assert missing["actual"] is None
    assert missing["sources"] == ["assistant"]
    for kind in ("test", "analysis"):
        assert (await client.get(f"/api/v1/runs/{candidate_id}/reports/{kind}")).content == before[
            kind
        ]


async def test_非计数历史标准与可选附件缺失不被整体拒绝(client: AsyncClient) -> None:
    demo = copy.deepcopy(fixture("pre-upgrade-history"))
    case = demo["suite"]["spec"]["cases"][0]
    case["checks"] = [
        {
            "id": "assistant_claimed",
            "actual": "facts.assistant.claim_created",
            "op": "eq",
            "expected": True,
            "block": True,
        }
    ]
    for batch in demo["imports"]:
        for obs in batch["observations"]:
            for entry in obs["evidence"]:
                entry.pop("window_completeness", None)
                if entry["source"] == "business":
                    entry["missing_target"] = "attachment"
                    entry["missing_reason"] = "截图不可用"
    seeded = await _seed_pre_upgrade_history(client, demo)
    assert seeded["baseline"]["decision"] == "CLEAR"
    assert seeded["candidate"]["decision"] == "CLEAR"
    response = await client.post(
        f"/api/v1/runs/{seeded['candidate']['id']}/comparisons",
        json={"basis_run_id": seeded["baseline"]["id"]},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["sealed_decision"]["decision"] == "CLEAR"
    assert body["comparison_decision"]["decision"] == "CLEAR"
    assert body["comparison"]["rule_evidence"] == []
    assert body["comparison"]["changes"] == []


async def test_候选关键失败与历史缺证并存仍阻断(client: AsyncClient) -> None:
    demo = copy.deepcopy(fixture("pre-upgrade-history"))
    demo["suite"]["spec"]["cases"][0]["checks"][1]["block"] = True
    for obs in demo["imports"][1]["observations"]:
        if obs["row_id"] != "ex-undeclared-window":
            continue
        assistant = next(entry for entry in obs["evidence"] if entry["source"] == "assistant")
        assistant["facts"] = {"claim_created": False}
    seeded = await _seed_pre_upgrade_history(client, demo)
    assert seeded["candidate"]["decision"] == "BLOCKED"
    clean = await _import_clean_history_run(client, demo, seeded["baseline"]["build_id"])
    candidate_id = seeded["candidate"]["id"]
    trials = (await client.get(f"/api/v1/runs/{candidate_id}/trials")).json()["items"]
    failed_trial = next(
        trial
        for trial in trials
        if trial["row_id"] == "ex-undeclared-window" and trial["verdict"] == "FAIL"
    )
    created = await client.post(
        "/api/v1/findings",
        json={
            "run_id": candidate_id,
            "trial_id": failed_trial["id"],
            "check_id": "assistant_claimed",
            "title": "历史关联问题",
        },
    )
    assert created.status_code == 201, created.text
    finding_before = created.json()
    reports_before = {
        kind: (await client.get(f"/api/v1/runs/{candidate_id}/reports/{kind}")).content
        for kind in ("test", "analysis")
    }
    response = await client.post(
        f"/api/v1/runs/{candidate_id}/comparisons",
        json={"basis_run_id": clean["id"]},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["sealed_decision"]["decision"] == "BLOCKED"
    assert body["comparison_decision"]["decision"] == "BLOCKED"
    evidence = body["comparison"]["rule_evidence"]
    assert any(
        entry["side"] == "candidate"
        and entry["row_id"] == "ex-undeclared-window"
        and entry["check_id"] == "assistant_claimed"
        and entry["status"] == "FAIL"
        and entry["blocking"] is True
        for entry in evidence
    )
    assert any(
        entry["side"] == "candidate"
        and entry["row_id"] == "ex-undeclared-window"
        and entry["check_id"] == "created_once"
        and entry["status"] == "UNKNOWN"
        and entry["reason"] == "WINDOW_UNKNOWN"
        for entry in evidence
    )
    assert any(
        entry["side"] == "candidate"
        and entry["row_id"] == "ex-facts-with-missing"
        and entry["check_id"] == "created_once"
        and entry["status"] == "UNKNOWN"
        and entry["reason"] == "CONTRADICTORY_EVIDENCE"
        for entry in evidence
    )
    repeated = await client.post(
        f"/api/v1/runs/{candidate_id}/comparisons",
        json={"basis_run_id": clean["id"]},
    )
    assert repeated.status_code == 200, repeated.text
    repeated_body = repeated.json()
    assert repeated_body["comparison"]["recomputed"] is True
    assert repeated_body["comparison_decision"]["decision"] == "BLOCKED"
    assert repeated_body["comparison"]["rule_evidence"] == evidence
    assert (await client.get(f"/api/v1/findings/{finding_before['id']}")).json() == finding_before
    for kind in ("test", "analysis"):
        assert (
            await client.get(f"/api/v1/runs/{candidate_id}/reports/{kind}")
        ).content == reports_before[kind]


async def test_重复比较与旧对比记录按当前规则重算且不伪装为首次结论(client: AsyncClient) -> None:
    demo = copy.deepcopy(fixture("pre-upgrade-history"))
    seeded = await _seed_pre_upgrade_history(client, demo)
    clean = await _import_clean_history_run(client, demo, seeded["baseline"]["build_id"])
    candidate_id = seeded["candidate"]["id"]
    original_created = 1700000000123
    async with async_session_factory() as session:
        async with session.begin():
            session.add(
                ComparisonModel(
                    run_id=candidate_id,
                    basis_run_id=clean["id"],
                    comparison_sha="a" * 64,
                    changes=[],
                    created_ms=original_created,
                )
            )
    reports_before = {
        kind: (await client.get(f"/api/v1/runs/{candidate_id}/reports/{kind}")).content
        for kind in ("test", "analysis")
    }
    rechecked = await client.post(
        f"/api/v1/runs/{candidate_id}/comparisons",
        json={"basis_run_id": clean["id"]},
    )
    assert rechecked.status_code == 200, rechecked.text
    body = rechecked.json()
    comparison = body["comparison"]
    assert body["comparison_decision"]["decision"] == "INCOMPLETE"
    assert comparison["created_ms"] == original_created
    assert comparison["evaluated_ms"] > original_created
    assert comparison["recomputed"] is True
    assert comparison["changes"]
    assert {entry["reason"] for entry in comparison["rule_evidence"]} == {
        "CONTRADICTORY_EVIDENCE",
        "WINDOW_UNKNOWN",
    }
    async with async_session_factory() as session:
        stored = await session.get(ComparisonModel, (candidate_id, clean["id"]))
        assert stored is not None and stored.changes == []
    for kind in ("test", "analysis"):
        assert (
            await client.get(f"/api/v1/runs/{candidate_id}/reports/{kind}")
        ).content == reports_before[kind]

    first = await client.post(
        f"/api/v1/runs/{clean['id']}/comparisons",
        json={"basis_run_id": seeded["baseline"]["id"]},
    )
    assert first.status_code == 200, first.text
    first_comparison = first.json()["comparison"]
    assert first.json()["comparison_decision"]["decision"] == "INCOMPLETE"
    assert first_comparison["recomputed"] is False
    assert first_comparison["created_ms"] == first_comparison["evaluated_ms"]
    await asyncio.sleep(0.01)
    repeated = await client.post(
        f"/api/v1/runs/{clean['id']}/comparisons",
        json={"basis_run_id": seeded["baseline"]["id"]},
    )
    assert repeated.status_code == 200, repeated.text
    repeated_comparison = repeated.json()["comparison"]
    assert repeated.json()["comparison_decision"]["decision"] == "INCOMPLETE"
    assert repeated_comparison["recomputed"] is True
    assert repeated_comparison["created_ms"] == first_comparison["created_ms"]
    assert repeated_comparison["evaluated_ms"] > first_comparison["evaluated_ms"]
    assert repeated_comparison["changes"] == first_comparison["changes"]
    assert repeated_comparison["rule_evidence"] == first_comparison["rule_evidence"]


async def test_完整窗口下只缺可选附件的历史计数比较仍放行(client: AsyncClient) -> None:
    demo = copy.deepcopy(fixture("pre-upgrade-history"))
    for batch in demo["imports"]:
        for obs in batch["observations"]:
            for entry in obs["evidence"]:
                if entry["source"] != "business":
                    continue
                entry["window_completeness"] = "complete"
                entry["missing_target"] = "attachment"
                entry["missing_reason"] = "截图不可用"
    seeded = await _seed_pre_upgrade_history(client, demo)
    response = await client.post(
        f"/api/v1/runs/{seeded['candidate']['id']}/comparisons",
        json={"basis_run_id": seeded["baseline"]["id"]},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["sealed_decision"]["decision"] == "CLEAR"
    assert body["comparison_decision"]["decision"] == "CLEAR"
    assert body["comparison"]["rule_evidence"] == []
    assert body["comparison"]["changes"] == []


async def test_generic_external_table_contract_with_same_row_ids_and_missing_evidence(
    client: AsyncClient,
) -> None:
    await create_system(client, "generic-table")
    build = await create_build(client, "generic-table", "v1")
    spec = {
        "name": "通用观测表契约",
        "execution_binding": "external_sources",
        "cases": [
            {
                "id": "orders",
                "name": "订单与审批核对",
                "rows": [
                    {"id": "same", "values": {"object": "订单-甲"}},
                    {"id": "other", "values": {"object": "订单-乙"}},
                ],
                "sources": {
                    "ledger": {
                        "issued_count": "int",
                        "approved": "bool",
                        "note": "str",
                        "ratio": "number",
                    }
                },
                "checks": [
                    {
                        "id": "at_most_once",
                        "actual": "facts.ledger.issued_count",
                        "op": "lte",
                        "expected": 1,
                        "block": True,
                    },
                    {
                        "id": "approved",
                        "actual": "facts.ledger.approved",
                        "op": "eq",
                        "expected": True,
                        "block": False,
                    },
                ],
            },
            {
                "id": "stock",
                "name": "库存核对",
                "rows": [{"id": "same", "values": {"object": "库存-甲"}}],
                "sources": {"audit": {"ok": "bool"}},
                "checks": [
                    {
                        "id": "ok",
                        "actual": "facts.audit.ok",
                        "op": "eq",
                        "expected": True,
                        "block": True,
                    }
                ],
            },
        ],
    }
    await save_suite(client, "generic-table", spec)

    def ledger(
        row_id: str,
        rep: int,
        object_id: str,
        facts: dict[str, Any],
        **extra: Any,
    ) -> dict[str, Any]:
        return {
            "case_id": "orders",
            "row_id": row_id,
            "rep": rep,
            "source_id": f"orders-{row_id}-{rep}",
            "evidence": [
                {
                    "source": "ledger",
                    "step": 1,
                    "object": object_id,
                    "observed_at_ms": 1760005000000 + rep,
                    "facts": facts,
                    **extra,
                }
            ],
        }

    observations = [
        ledger(
            "same",
            1,
            "订单-甲",
            {"issued_count": 0, "approved": False, "note": "", "ratio": 0.5},
            window_completeness="complete",
        ),
        ledger(
            "same",
            2,
            "订单-甲",
            {"approved": True},
            missing_target="fact",
            missing_fact_fields=["issued_count"],
            missing_reason="缺少数量",
        ),
        ledger(
            "other",
            1,
            "订单-乙",
            {"issued_count": 1, "approved": True, "note": "已核验", "ratio": 1},
            missing_target="attachment",
            missing_reason="截图不可用",
            window_completeness="complete",
        ),
        ledger(
            "other",
            2,
            "订单-乙",
            {"issued_count": 2, "approved": True, "note": "已核验", "ratio": 1.25},
            window_completeness="complete",
        ),
        {
            "case_id": "stock",
            "row_id": "same",
            "rep": 1,
            "source_id": "stock-same-1",
            "evidence": [
                {
                    "source": "audit",
                    "step": 1,
                    "object": "库存-甲",
                    "observed_at_ms": 1760005000101,
                    "facts": {"ok": False},
                }
            ],
        },
        {
            "case_id": "stock",
            "row_id": "same",
            "rep": 2,
            "source_id": "stock-same-2",
            "evidence": [
                {
                    "source": "audit",
                    "step": 1,
                    "object": "库存-甲",
                    "observed_at_ms": 1760005000102,
                    "facts": {"ok": True},
                }
            ],
        },
    ]
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": "generic-table",
            "build_id": build["id"],
            "suite": {"id": "generic-table", "version": 1},
            "repeats": 2,
            "selection": {"kind": "all"},
            "source_label": "generic-table-batch",
            "observations": observations,
        },
        headers={"Idempotency-Key": "generic-table-batch-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    assert (run["state"], run["expected"], run["settled"]) == ("FINISHED", 6, 6)
    trials = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    verdicts = {
        (trial["case_id"], trial["row_id"], trial["rep"]): trial["verdict"] for trial in trials
    }
    assert verdicts == {
        ("orders", "same", 1): "FAIL",
        ("orders", "same", 2): "UNKNOWN",
        ("orders", "other", 1): "PASS",
        ("orders", "other", 2): "FAIL",
        ("stock", "same", 1): "FAIL",
        ("stock", "same", 2): "PASS",
    }
    missing_trial = next(
        trial
        for trial in trials
        if (trial["case_id"], trial["row_id"], trial["rep"]) == ("orders", "same", 2)
    )
    missing_detail = (await client.get(f"/api/v1/trials/{missing_trial['id']}")).json()
    missing_ledger = missing_detail["evidence"][0]
    assert missing_ledger["facts"] == {"approved": True}
    assert missing_ledger["missing_target"] == "fact"
    assert missing_ledger["missing_fact_fields"] == ["issued_count"]
    assert missing_ledger["missing_reason"] == "缺少数量"
    attachment_trial = next(
        trial
        for trial in trials
        if (trial["case_id"], trial["row_id"], trial["rep"]) == ("orders", "other", 1)
    )
    attachment_detail = (await client.get(f"/api/v1/trials/{attachment_trial['id']}")).json()
    attachment_ledger = attachment_detail["evidence"][0]
    assert attachment_ledger["facts"]["ratio"] == 1
    assert attachment_ledger["missing_target"] == "attachment"
    assert attachment_ledger["missing_reason"] == "截图不可用"
    assert "missing_fact_fields" not in attachment_ledger
    summary = (await client.get(f"/api/v1/runs/{run['id']}/summary")).json()
    assert summary["totals"] == {
        "planned": 6,
        "passed": 2,
        "failed": 3,
        "unknown": 1,
        "blocked": 2,
        "stable": 0,
        "rows": 3,
    }


async def test_batch_observations_merge_multiple_sources_and_reject_whole_invalid_batch(
    client: AsyncClient,
) -> None:
    await create_system(client, "multi-source-batch")
    build = await create_build(client, "multi-source-batch", "v1")
    spec = {
        "name": "多来源批量观测契约",
        "execution_binding": "external_sources",
        "cases": [
            {
                "id": "multi",
                "name": "多来源观测",
                "rows": [
                    {"id": "same", "values": {"object": "对象-甲"}},
                    {"id": "partial", "values": {"object": "对象-乙"}},
                ],
                "sources": {
                    "ledger": {"issued": "int", "approved": "bool"},
                    "audit": {"ok": "bool"},
                },
                "checks": [
                    {
                        "id": "issued_at_most",
                        "actual": "facts.ledger.issued",
                        "op": "lte",
                        "expected": 1,
                        "block": True,
                    },
                    {
                        "id": "audit_ok",
                        "actual": "facts.audit.ok",
                        "op": "eq",
                        "expected": True,
                        "block": True,
                    },
                ],
            }
        ],
    }
    await save_suite(client, "multi-source-batch", spec)

    same_observation = {
        "case_id": "multi",
        "row_id": "same",
        "rep": 1,
        "source_id": "batch-same",
        "evidence": [
            {
                "source": "ledger",
                "step": 1,
                "object": "对象-甲",
                "observed_at_ms": 1760080000001,
                "facts": {"issued": 0, "approved": False},
                "window_completeness": "complete",
            },
            {
                "source": "audit",
                "step": 2,
                "object": "对象-甲",
                "observed_at_ms": 1760080000002,
                "facts": {"ok": False},
            },
        ],
    }
    partial_observation = {
        "case_id": "multi",
        "row_id": "partial",
        "rep": 1,
        "source_id": "batch-partial",
        "evidence": [
            {
                "source": "ledger",
                "step": 1,
                "object": "对象-乙",
                "observed_at_ms": 1760080000003,
                "facts": {"approved": True},
                "missing_reason": "业务记录未返回数量",
                "missing_target": "fact",
                "missing_fact_fields": ["issued"],
                "window_completeness": "incomplete",
            },
            {
                "source": "audit",
                "step": 2,
                "object": "对象-乙",
                "observed_at_ms": 1760080000004,
                "facts": {"ok": True},
            },
        ],
    }
    payload = {
        "system_id": "multi-source-batch",
        "build_id": build["id"],
        "suite": {"id": "multi-source-batch", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
        "source_label": "multi-source-table",
    }
    first = await client.post(
        "/api/v1/runs/import",
        json={**payload, "observations": [same_observation, partial_observation]},
        headers={"Idempotency-Key": "multi-source-batch-01"},
    )
    assert first.status_code == 202, first.text
    second = await client.post(
        "/api/v1/runs/import",
        json={
            **payload,
            "source_label": "multi-source-json",
            "observations": [
                {
                    **partial_observation,
                    "evidence": list(reversed(partial_observation["evidence"])),
                },
                {**same_observation, "evidence": list(reversed(same_observation["evidence"]))},
            ],
        },
        headers={"Idempotency-Key": "multi-source-batch-02"},
    )
    assert second.status_code == 202, second.text
    assert first.json()["id"] != second.json()["id"]

    async def outcomes(run_id: str) -> dict[str, Any]:
        trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
        rows: dict[str, Any] = {}
        for trial in trials:
            detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
            rows[trial["row_id"]] = {
                "verdict": trial["verdict"],
                "blocked": detail["result"]["blocked"],
                "checks": [
                    (check["id"], check["status"], check["reason"], check["actual"], check["block"])
                    for check in detail["result"]["checks"]
                ],
                "evidence": sorted(
                    [
                        (
                            entry["source"],
                            entry["step"],
                            entry["object"],
                            entry["observed_at_ms"],
                            entry["facts"],
                            entry.get("missing_reason"),
                            entry.get("missing_target"),
                            entry.get("missing_fact_fields"),
                            entry.get("window_completeness"),
                        )
                        for entry in detail["evidence"]
                    ],
                    key=lambda item: item[0],
                ),
            }
        summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
        gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
        return {"rows": rows, "totals": summary["totals"], "decision": gate["decision"]}

    first_outcomes = await outcomes(first.json()["id"])
    second_outcomes = await outcomes(second.json()["id"])
    assert first_outcomes == second_outcomes
    assert first_outcomes["rows"]["same"]["verdict"] == "FAIL"
    assert first_outcomes["rows"]["same"]["blocked"] is True
    assert first_outcomes["rows"]["same"]["evidence"] == [
        ("audit", 2, "对象-甲", 1760080000002, {"ok": False}, None, None, None, None),
        (
            "ledger",
            1,
            "对象-甲",
            1760080000001,
            {"issued": 0, "approved": False},
            None,
            None,
            None,
            "complete",
        ),
    ]
    partial = first_outcomes["rows"]["partial"]
    assert partial["verdict"] == "UNKNOWN"
    assert partial["evidence"] == [
        ("audit", 2, "对象-乙", 1760080000004, {"ok": True}, None, None, None, None),
        (
            "ledger",
            1,
            "对象-乙",
            1760080000003,
            {"approved": True},
            "业务记录未返回数量",
            "fact",
            ["issued"],
            "incomplete",
        ),
    ]
    assert first_outcomes["totals"] == {
        "planned": 2,
        "passed": 0,
        "failed": 1,
        "unknown": 1,
        "blocked": 1,
        "stable": 0,
        "rows": 2,
    }
    assert first_outcomes["decision"] == "BLOCKED"

    runs_before = (await client.get("/api/v1/runs")).json()["total"]
    bad_partial: dict[str, Any] = copy.deepcopy(partial_observation)
    bad_evidence: dict[str, Any] = bad_partial["evidence"][0]
    bad_evidence["facts"] = {"issued": 1, "approved": True}
    rejected = await client.post(
        "/api/v1/runs/import",
        json={**payload, "observations": [same_observation, bad_partial]},
        headers={"Idempotency-Key": "multi-source-batch-bad"},
    )
    assert rejected.status_code == 422, rejected.text
    error = rejected.json()
    assert error["code"] == "VALIDATION_ERROR"
    assert error["field"] == "observations[1].evidence[0].facts.issued"
    assert "缺失" in error["message"]
    assert (await client.get("/api/v1/runs")).json()["total"] == runs_before
