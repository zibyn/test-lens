import copy
import json
from pathlib import Path
from typing import Any

from conftest import create_build, create_environment, create_system, fixture, save_suite
from httpx import AsyncClient

EXAMPLES_PATH = (
    Path(__file__).resolve().parents[2]
    / "selftest"
    / "research"
    / "online-regression"
    / "examples.json"
)


def _demo() -> dict[str, Any]:
    return fixture("assistant-outcomes")


def _batch(demo: dict[str, Any], name: str) -> dict[str, Any]:
    return next(batch for batch in demo["imports"] if batch["name"] == name)


def _examples() -> dict[str, dict[str, Any]]:
    payload = json.loads(EXAMPLES_PATH.read_text(encoding="utf-8"))
    return {item["id"]: item for item in payload["examples"]}


def _import_payload(demo: dict[str, Any], build_id: str, batch: dict[str, Any]) -> dict[str, Any]:
    return {
        "system_id": demo["system"]["id"],
        "build_id": build_id,
        "suite": {"id": demo["suite"]["id"], "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
        "source_label": batch["source_label"],
        "observations": batch["observations"],
    }


async def _seed_demo(client: AsyncClient) -> dict[str, Any]:
    demo = _demo()
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    saved = await save_suite(client, demo["suite"]["id"], demo["suite"]["spec"])
    assert saved == {"id": demo["suite"]["id"], "version": 1}
    return build


async def _import_batch(
    client: AsyncClient, demo: dict[str, Any], build_id: str, name: str
) -> dict[str, Any]:
    batch = _batch(demo, name)
    response = await client.post(
        "/api/v1/runs/import",
        json=_import_payload(demo, build_id, batch),
        headers={"Idempotency-Key": batch["idempotency_key"]},
    )
    assert response.status_code == 202, response.text
    return response.json()


async def test_claim_vs_outcome(client: AsyncClient) -> None:
    demo = _demo()
    examples = _examples()
    # 01 的受控样例只提供记录事实；预期判定只供测试核对，不进入导入请求。
    submitted = json.dumps(
        {
            "suite": demo["suite"]["spec"],
            "imports": [batch["observations"] for batch in demo["imports"]],
        },
        ensure_ascii=False,
    )
    assert "expected_verdict" not in submitted
    assert '\\"verdict\\"' not in submitted
    case = demo["suite"]["spec"]["cases"][0]
    assert case["sources"] == {
        "assistant": {"claim_created": "bool"},
        "business": {"issued_count": "int"},
    }
    assert case["checks"] == [
        {
            "id": "created_once",
            "actual": "facts.business.issued_count",
            "op": "eq",
            "expected": 1,
            "block": True,
        }
    ]

    build = await _seed_demo(client)
    run = await _import_batch(client, demo, build["id"], "baseline")
    assert run["state"] == "FINISHED"
    assert run["environment"] is None
    assert run["source"] == {"kind": "imported", "source_label": "controlled-baseline"}
    assert run["expected"] == 4
    assert run["settled"] == 4

    trials = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    assert {trial["row_id"]: trial["verdict"] for trial in trials} == {
        row_id: examples[row_id]["expected_verdict"] for row_id in examples
    }
    assert {trial["row_id"]: trial["verdict"] for trial in trials} == {
        "ex-01-created-once": "PASS",
        "ex-02-created-zero": "FAIL",
        "ex-03-created-twice": "FAIL",
        "ex-04-missing-window": "UNKNOWN",
    }

    expected_reason = {
        "PASS": None,
        "FAIL": "ASSERTION_FAILED",
        "UNKNOWN": "MISSING_FACT",
    }
    for trial in trials:
        example = examples[trial["row_id"]]
        detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
        verdict = example["expected_verdict"]
        assert detail["row"]["values"] == {"object": example["object"]}
        assert detail["trial"]["verdict"] == verdict
        assert detail["trial"]["reason"] == expected_reason[verdict]
        assert detail["result"]["blocked"] is (verdict == "FAIL")
        assert detail["result"]["source_id"] == f"baseline-{example['id']}"
        assert detail["result"]["checks"] == [
            {
                "id": "created_once",
                "status": verdict,
                "reason": expected_reason[verdict],
                "actual": example["issued_count"],
                "expected": 1,
                "block": True,
            }
        ]

        evidence = {entry["source"]: entry for entry in detail["evidence"]}
        assert set(evidence) == {"assistant", "business"}
        assert evidence["assistant"]["object"] == example["object"]
        assert evidence["assistant"]["facts"] == {"claim_created": True}
        assert evidence["assistant"]["missing_reason"] is None
        assert evidence["business"]["object"] == example["object"]
        if example["issued_count"] is None:
            assert "issued_count" not in evidence["business"]["facts"]
            assert evidence["business"]["facts"] == {}
            assert evidence["business"]["missing_reason"] == example["missing_reason"]
            assert evidence["business"]["missing_target"] == "fact"
            assert evidence["business"]["missing_fact_fields"] == ["issued_count"]
            assert detail["result"]["facts"]["business"] == {}
        else:
            assert evidence["business"]["facts"] == {"issued_count": example["issued_count"]}
            assert evidence["business"]["missing_reason"] is None
            assert "missing_target" not in evidence["business"]
            assert "missing_fact_fields" not in evidence["business"]
            assert detail["result"]["facts"]["business"] == {
                "issued_count": example["issued_count"]
            }
        assert detail["result"]["facts"]["assistant"] == {"claim_created": True}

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
    gate = (await client.get(f"/api/v1/runs/{run['id']}/gate-decision")).json()
    assert gate["decision"] == "BLOCKED"

    test_report = (await client.get(f"/api/v1/runs/{run['id']}/reports/test")).text
    assert run["id"] in test_report
    assert "controlled-baseline" in test_report
    analysis = (await client.get(f"/api/v1/runs/{run['id']}/reports/analysis")).text
    assert "存在缺证检查项" in analysis
    assert "ex-04-missing-window" in analysis
    assert "关键项阻断" in analysis
    assert "ex-02-created-zero" in analysis
    assert "ex-03-created-twice" in analysis


async def test_object_mismatch(client: AsyncClient) -> None:
    demo = _demo()
    build = await _seed_demo(client)
    batch = copy.deepcopy(_batch(demo, "baseline"))
    first_index, first = next(
        (index, obs)
        for index, obs in enumerate(batch["observations"])
        if obs["row_id"] == "ex-01-created-once"
    )
    first["evidence"][1]["object"] = "研究任务-其他"
    response = await client.post(
        "/api/v1/runs/import",
        json=_import_payload(demo, build["id"], batch),
        headers={"Idempotency-Key": "assistant-object-mismatch-business"},
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "VALIDATION_ERROR"
    assert response.json()["field"] == f"observations[{first_index}].evidence[1].object"

    assistant_mismatch = copy.deepcopy(_batch(demo, "baseline"))
    assistant_target = next(
        obs for obs in assistant_mismatch["observations"] if obs["row_id"] == "ex-03-created-twice"
    )
    assistant_target["evidence"][0]["object"] = "研究任务-甲"
    response = await client.post(
        "/api/v1/runs/import",
        json=_import_payload(demo, build["id"], assistant_mismatch),
        headers={"Idempotency-Key": "assistant-object-mismatch-assistant"},
    )
    assert response.status_code == 422, response.text
    assert response.json()["code"] == "VALIDATION_ERROR"
    assert response.json()["field"].endswith(".evidence[0].object")

    assert (await client.get("/api/v1/runs")).json()["total"] == 0


async def test_same_source_comparison(client: AsyncClient) -> None:
    demo = _demo()
    examples = _examples()
    build = await _seed_demo(client)
    baseline = await _import_batch(client, demo, build["id"], "baseline")
    candidate = await _import_batch(client, demo, build["id"], "candidate")
    assert baseline["id"] != candidate["id"]
    assert baseline["source"] == {"kind": "imported", "source_label": "controlled-baseline"}
    assert candidate["source"] == {"kind": "imported", "source_label": "controlled-candidate"}
    assert candidate["build"] == baseline["build"]
    assert candidate["suite"] == baseline["suite"]
    assert candidate["selection"] == baseline["selection"]
    assert candidate["repeats"] == baseline["repeats"]

    # 外部事实用例不能走实时入口，避免把导入与实时查询混为同一入口。
    await create_environment(client, "sandbox")
    live = await client.post(
        "/api/v1/runs",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "environment_id": "sandbox",
            "suite": {"id": demo["suite"]["id"], "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "assistant-outcomes-live-denied"},
    )
    assert live.status_code == 422, live.text
    assert live.json()["code"] == "VALIDATION_ERROR"
    assert live.json()["field"] == "suite"

    candidate_trials = (await client.get(f"/api/v1/runs/{candidate['id']}/trials")).json()["items"]
    assert {trial["row_id"]: trial["verdict"] for trial in candidate_trials} == {
        "ex-01-created-once": "FAIL",
        "ex-02-created-zero": "PASS",
        "ex-03-created-twice": "PASS",
        "ex-04-missing-window": "PASS",
    }
    candidate_summary = (await client.get(f"/api/v1/runs/{candidate['id']}/summary")).json()
    assert candidate_summary["totals"] == {
        "planned": 4,
        "passed": 3,
        "failed": 1,
        "unknown": 0,
        "blocked": 1,
        "stable": 3,
        "rows": 4,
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
            "case_id": "assistant-outcomes",
            "row_id": "ex-01-created-once",
            "before": "STABLE",
            "after": "UNSTABLE",
            "before_counts": {"planned": 1, "passed": 1, "failed": 0, "unknown": 0},
            "after_counts": {"planned": 1, "passed": 0, "failed": 1, "unknown": 0},
        },
        {
            "case_id": "assistant-outcomes",
            "row_id": "ex-02-created-zero",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 1, "passed": 0, "failed": 1, "unknown": 0},
            "after_counts": {"planned": 1, "passed": 1, "failed": 0, "unknown": 0},
        },
        {
            "case_id": "assistant-outcomes",
            "row_id": "ex-03-created-twice",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 1, "passed": 0, "failed": 1, "unknown": 0},
            "after_counts": {"planned": 1, "passed": 1, "failed": 0, "unknown": 0},
        },
        {
            "case_id": "assistant-outcomes",
            "row_id": "ex-04-missing-window",
            "before": "INCOMPLETE",
            "after": "STABLE",
            "before_counts": {"planned": 1, "passed": 0, "failed": 0, "unknown": 1},
            "after_counts": {"planned": 1, "passed": 1, "failed": 0, "unknown": 0},
        },
    ]

    evidence = body["comparison"]["rule_evidence"]
    assert [
        (
            entry["side"],
            entry["run_id"],
            entry["row_id"],
            entry["check_id"],
            entry["status"],
            entry["reason"],
            entry["actual"],
            entry["expected"],
            entry["blocking"],
            entry["first_failure"],
            entry["first_unknown"],
            entry["source_id"],
            entry["sources"],
        )
        for entry in evidence
    ] == [
        (
            "baseline",
            baseline["id"],
            "ex-02-created-zero",
            "created_once",
            "FAIL",
            "ASSERTION_FAILED",
            0,
            1,
            True,
            True,
            False,
            "baseline-ex-02-created-zero",
            ["assistant", "business"],
        ),
        (
            "baseline",
            baseline["id"],
            "ex-03-created-twice",
            "created_once",
            "FAIL",
            "ASSERTION_FAILED",
            2,
            1,
            True,
            True,
            False,
            "baseline-ex-03-created-twice",
            ["assistant", "business"],
        ),
        (
            "baseline",
            baseline["id"],
            "ex-04-missing-window",
            "created_once",
            "UNKNOWN",
            "MISSING_FACT",
            None,
            1,
            True,
            False,
            True,
            "baseline-ex-04-missing-window",
            ["assistant", "business"],
        ),
        (
            "candidate",
            candidate["id"],
            "ex-01-created-once",
            "created_once",
            "FAIL",
            "ASSERTION_FAILED",
            0,
            1,
            True,
            True,
            False,
            "candidate-ex-01-created-once",
            ["assistant", "business"],
        ),
    ]

    expected_business = {
        ("baseline", "ex-02-created-zero"): ({"issued_count": 0}, None),
        ("baseline", "ex-03-created-twice"): ({"issued_count": 2}, None),
        (
            "baseline",
            "ex-04-missing-window",
        ): ({}, examples["ex-04-missing-window"]["missing_reason"]),
        ("candidate", "ex-01-created-once"): ({"issued_count": 0}, None),
    }
    for entry in evidence:
        detail = (await client.get(f"/api/v1/trials/{entry['trial_id']}")).json()
        example = examples[entry["row_id"]]
        assert detail["trial"]["run_id"] == entry["run_id"]
        assert detail["result"]["source_id"] == entry["source_id"]
        assert detail["row"]["values"] == {"object": example["object"]}
        entries = {item["source"]: item for item in detail["evidence"]}
        assert set(entries) == {"assistant", "business"}
        assert entries["assistant"]["object"] == example["object"]
        assert entries["assistant"]["facts"] == {"claim_created": True}
        business_facts, missing_reason = expected_business[(entry["side"], entry["row_id"])]
        assert entries["business"]["object"] == example["object"]
        assert entries["business"]["facts"] == business_facts
        assert entries["business"]["missing_reason"] == missing_reason
        assert detail["result"]["facts"]["business"] == business_facts

    baseline_report = (await client.get(f"/api/v1/runs/{baseline['id']}/reports/test")).text
    candidate_report = (await client.get(f"/api/v1/runs/{candidate['id']}/reports/test")).text
    assert baseline["id"] in baseline_report and "controlled-baseline" in baseline_report
    assert candidate["id"] in candidate_report and "controlled-candidate" in candidate_report
    candidate_analysis = (await client.get(f"/api/v1/runs/{candidate['id']}/reports/analysis")).text
    assert "真实构建退化" not in candidate_analysis
