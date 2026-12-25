import copy
import json
from pathlib import Path
from typing import Any

from conftest import create_build, create_system, fixture, save_suite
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


async def test_count_one_without_declared_complete_window_cannot_pass(
    client: AsyncClient,
) -> None:
    """总数为 1 但未声明完整窗口不能通过。"""
    demo = _demo()
    spec = copy.deepcopy(demo["suite"]["spec"])
    spec["cases"][0]["checks"][0]["depends_on_window"] = True
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    await save_suite(client, "assistant-window", spec)
    observation = copy.deepcopy(
        next(
            item
            for item in _batch(demo, "baseline")["observations"]
            if item["row_id"] == "ex-01-created-once"
        )
    )
    next(item for item in observation["evidence"] if item["source"] == "business").pop(
        "window_completeness", None
    )
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": "assistant-window", "version": 1},
            "repeats": 1,
            "selection": {
                "kind": "selected",
                "pairs": [{"case_id": "assistant-outcomes", "row_id": "ex-01-created-once"}],
            },
            "source_label": "undeclared-window",
            "observations": [observation],
        },
        headers={"Idempotency-Key": "window-undeclared-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    [trial] = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    assert trial["verdict"] == "UNKNOWN"
    detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
    [check] = detail["result"]["checks"]
    assert check["status"] == "UNKNOWN"
    assert check["reason"]
    assert check["actual"] == 1
    assert check["expected"] == 1
    assert detail["result"]["blocked"] is False
    business = next(item for item in detail["evidence"] if item["source"] == "business")
    assert business["facts"] == {"issued_count": 1}
    assert "window_completeness" not in business


async def test_complete_window_counts_zero_one_two_produce_fail_pass_fail(
    client: AsyncClient,
) -> None:
    demo = _demo()
    spec = copy.deepcopy(demo["suite"]["spec"])
    spec["cases"][0]["checks"][0]["depends_on_window"] = True
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    await save_suite(client, "assistant-window", spec)
    rows = ["ex-01-created-once", "ex-02-created-zero", "ex-03-created-twice"]
    observations = []
    for row_id in rows:
        observation = copy.deepcopy(
            next(
                item
                for item in _batch(demo, "baseline")["observations"]
                if item["row_id"] == row_id
            )
        )
        business = next(item for item in observation["evidence"] if item["source"] == "business")
        business["window_completeness"] = "complete"
        observations.append(observation)
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": "assistant-window", "version": 1},
            "repeats": 1,
            "selection": {
                "kind": "selected",
                "pairs": [{"case_id": "assistant-outcomes", "row_id": row_id} for row_id in rows],
            },
            "source_label": "complete-window",
            "observations": observations,
        },
        headers={"Idempotency-Key": "window-complete-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    trials = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    assert {trial["row_id"]: trial["verdict"] for trial in trials} == {
        "ex-01-created-once": "PASS",
        "ex-02-created-zero": "FAIL",
        "ex-03-created-twice": "FAIL",
    }
    for trial in trials:
        detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
        business = next(item for item in detail["evidence"] if item["source"] == "business")
        assert business["window_completeness"] == "complete"
        assert detail["result"]["checks"][0]["status"] == trial["verdict"]
        assert detail["result"]["blocked"] is (trial["verdict"] == "FAIL")


async def test_legacy_assistant_template_requires_complete_window(client: AsyncClient) -> None:
    demo = _demo()
    spec = copy.deepcopy(demo["suite"]["spec"])
    for check in spec["cases"][0]["checks"]:
        check.pop("depends_on_window", None)
    spec["cases"][0]["checks"].append(
        {
            "id": "assistant_claimed",
            "actual": "facts.assistant.claim_created",
            "op": "eq",
            "expected": True,
            "block": False,
        }
    )
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    await save_suite(client, "assistant-legacy", spec)
    observation = copy.deepcopy(
        next(
            item
            for item in _batch(demo, "baseline")["observations"]
            if item["row_id"] == "ex-01-created-once"
        )
    )
    business = next(item for item in observation["evidence"] if item["source"] == "business")
    business.pop("window_completeness", None)
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": "assistant-legacy", "version": 1},
            "repeats": 1,
            "selection": {
                "kind": "selected",
                "pairs": [{"case_id": "assistant-outcomes", "row_id": "ex-01-created-once"}],
            },
            "source_label": "legacy-window",
            "observations": [observation],
        },
        headers={"Idempotency-Key": "window-legacy-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    [trial] = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    assert trial["verdict"] == "UNKNOWN"
    detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
    checks = {check["id"]: check for check in detail["result"]["checks"]}
    assert checks["created_once"]["status"] == "UNKNOWN"
    assert checks["created_once"]["reason"] == "WINDOW_UNKNOWN"
    assert checks["created_once"]["actual"] == 1
    assert checks["assistant_claimed"]["status"] == "PASS"


async def test_incomplete_or_unknown_window_is_unknown_and_keeps_independent_failure(
    client: AsyncClient,
) -> None:
    demo = _demo()
    spec = copy.deepcopy(demo["suite"]["spec"])
    case = spec["cases"][0]
    case["checks"][0]["depends_on_window"] = True
    case["checks"].append(
        {
            "id": "assistant_claimed",
            "actual": "facts.assistant.claim_created",
            "op": "eq",
            "expected": True,
            "block": False,
        }
    )
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    await save_suite(client, "assistant-window", spec)
    base_observations = {
        item["row_id"]: copy.deepcopy(item) for item in _batch(demo, "baseline")["observations"]
    }
    row_ids = [
        "ex-01-created-once",
        "ex-02-created-zero",
        "ex-03-created-twice",
        "ex-04-missing-window",
    ]
    windows = {
        "ex-01-created-once": "complete",
        "ex-02-created-zero": "incomplete",
        "ex-03-created-twice": "unknown",
        "ex-04-missing-window": None,
    }
    observations = []
    for row_id in row_ids:
        observation = base_observations[row_id]
        if row_id == "ex-04-missing-window":
            observation = copy.deepcopy(
                next(
                    item
                    for item in _batch(demo, "candidate")["observations"]
                    if item["row_id"] == row_id
                )
            )
        assistant = next(item for item in observation["evidence"] if item["source"] == "assistant")
        business = next(item for item in observation["evidence"] if item["source"] == "business")
        business["facts"] = {"issued_count": 1}
        for key in ("missing_reason", "missing_target", "missing_fact_fields"):
            business.pop(key, None)
        business.pop("window_completeness", None)
        if windows[row_id] is not None:
            business["window_completeness"] = windows[row_id]
        if row_id == "ex-04-missing-window":
            assistant["facts"] = {"claim_created": False}
        observations.append(observation)

    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": "assistant-window", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "window-groups",
            "observations": observations,
        },
        headers={"Idempotency-Key": "window-groups-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    trials = {
        trial["row_id"]: trial
        for trial in (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    }
    assert {row_id: trials[row_id]["verdict"] for row_id in row_ids} == {
        "ex-01-created-once": "PASS",
        "ex-02-created-zero": "UNKNOWN",
        "ex-03-created-twice": "UNKNOWN",
        "ex-04-missing-window": "FAIL",
    }
    details = {
        row_id: (await client.get(f"/api/v1/trials/{trials[row_id]['id']}")).json()
        for row_id in row_ids
    }
    for row_id, reason in [
        ("ex-02-created-zero", "WINDOW_INCOMPLETE"),
        ("ex-03-created-twice", "WINDOW_UNKNOWN"),
        ("ex-04-missing-window", "WINDOW_UNKNOWN"),
    ]:
        check = next(
            item for item in details[row_id]["result"]["checks"] if item["id"] == "created_once"
        )
        assert check["status"] == "UNKNOWN"
        assert check["reason"] == reason
        assert check["actual"] == 1
        business = next(
            item for item in details[row_id]["evidence"] if item["source"] == "business"
        )
        assert business["facts"] == {"issued_count": 1}
        expected_window = windows[row_id]
        if expected_window is None:
            assert "window_completeness" not in business
        else:
            assert business["window_completeness"] == expected_window
    independent = next(
        item
        for item in details["ex-04-missing-window"]["result"]["checks"]
        if item["id"] == "assistant_claimed"
    )
    assert independent["status"] == "FAIL"
    assert independent["reason"] == "ASSERTION_FAILED"
    assert details["ex-04-missing-window"]["trial"]["reason"] == "ASSERTION_FAILED"
    assert details["ex-04-missing-window"]["result"]["blocked"] is False


async def test_declared_windows_and_legacy_missing_marker_preserve_verdicts(
    client: AsyncClient,
) -> None:
    demo = _demo()
    baseline = fixture("assistant-window-definitions")
    definitions = baseline["definitions"]
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    for suite_id, spec in definitions.items():
        saved = await save_suite(client, suite_id, spec)
        assert saved == {"id": suite_id, "version": 1}
        version = (await client.get(f"/api/v1/suites/{suite_id}/versions/1")).json()
        assert version["spec"] == spec
        assert [check["id"] for check in version["spec"]["cases"][0]["checks"]] == [
            check["id"] for check in spec["cases"][0]["checks"]
        ]
    assert "depends_on_window" not in definitions["legacy-missing-marker"]["cases"][0]["checks"][0]

    async def import_rows(
        suite_id: str, observations: list[dict[str, Any]], key: str
    ) -> dict[str, dict[str, Any]]:
        response = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": demo["system"]["id"],
                "build_id": build["id"],
                "suite": {"id": suite_id, "version": 1},
                "repeats": 1,
                "selection": {"kind": "all"},
                "source_label": key,
                "observations": observations,
            },
            headers={"Idempotency-Key": key},
        )
        assert response.status_code == 202, response.text
        run = response.json()
        trials = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
        return {trial["row_id"]: trial for trial in trials}

    expected_complete = {
        "declared-exactly-once": {"zero": "FAIL", "once": "PASS", "twice": "FAIL"},
        "declared-at-most-once": {"zero": "PASS", "once": "PASS", "twice": "FAIL"},
        "legacy-missing-marker": {"zero": "FAIL", "once": "PASS", "twice": "FAIL"},
    }
    for suite_id, verdicts in expected_complete.items():
        trials = await import_rows(
            suite_id, baseline["observations"]["complete"], f"complete-{suite_id}"
        )
        assert {row_id: trial["verdict"] for row_id, trial in trials.items()} == verdicts
        for trial in trials.values():
            detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
            [check] = detail["result"]["checks"]
            assert check["status"] == trial["verdict"]
            assert check["block"] is True
            assert detail["result"]["blocked"] is (trial["verdict"] == "FAIL")

    expected_unverified = {
        "zero": "WINDOW_INCOMPLETE",
        "once": "WINDOW_UNKNOWN",
        "twice": "WINDOW_UNKNOWN",
    }
    for suite_id in definitions:
        trials = await import_rows(
            suite_id, baseline["observations"]["unverified"], f"unverified-{suite_id}"
        )
        assert {row_id: trial["verdict"] for row_id, trial in trials.items()} == {
            "zero": "UNKNOWN",
            "once": "UNKNOWN",
            "twice": "UNKNOWN",
        }
        for row_id, reason in expected_unverified.items():
            detail = (await client.get(f"/api/v1/trials/{trials[row_id]['id']}")).json()
            [check] = detail["result"]["checks"]
            assert check["status"] == "UNKNOWN"
            assert check["reason"] == reason
            assert check["actual"] == 1
            assert check["block"] is True
            assert detail["result"]["blocked"] is False


async def test_fixed_nested_zero_and_score_evidence_round_trips(
    client: AsyncClient,
) -> None:
    demo = _demo()
    fidelity = fixture("suite-fidelity")
    suite_id = "external-nested-score-evidence"
    spec = fidelity["definitions"][suite_id]
    observations = fidelity["evidence"][suite_id]
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    saved = await save_suite(client, suite_id, spec)
    assert saved == {"id": suite_id, "version": 1}
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": suite_id, "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "fidelity-nested-score",
            "observations": observations,
        },
        headers={"Idempotency-Key": "fidelity-nested-score-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    assert (run["state"], run["expected"], run["settled"]) == ("FINISHED", 2, 2)
    trials = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    by_row = {trial["row_id"]: trial for trial in trials}
    assert {row_id: trial["verdict"] for row_id, trial in by_row.items()} == {
        "zero": "PASS",
        "one": "PASS",
    }
    for observation in observations:
        detail = (await client.get(f"/api/v1/trials/{by_row[observation['row_id']]['id']}")).json()
        expected = observation["evidence"][0]
        [stored] = detail["evidence"]
        assert stored["source"] == "audit"
        assert stored["step"] == expected["step"]
        assert stored["observed_at_ms"] == expected["observed_at_ms"]
        assert stored["facts"] == expected["facts"]
        assert detail["result"]["facts"]["audit"] == expected["facts"]
        count_check, score_check = detail["result"]["checks"]
        assert count_check["actual"] == expected["facts"]["count"]
        assert score_check["status"] == "SCORED"
        assert score_check["actual"] == expected["facts"]["score"]
    summary = (await client.get(f"/api/v1/runs/{run['id']}/summary")).json()
    assert summary["scores"] == [
        {
            "case_id": "external-case",
            "check_id": "audit_score",
            "mean": 0.375,
            "count": 2,
            "missing": 0,
        }
    ]
    assert summary["unknown_checks"] == 0


async def test_window_dependency_is_not_inferred_from_name_or_arbitrary_eq(
    client: AsyncClient,
) -> None:
    demo = _demo()
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])

    def observation(row_id: str, *, count: int | None = None, claim: bool = True) -> dict[str, Any]:
        item = copy.deepcopy(
            next(
                entry
                for entry in _batch(demo, "baseline")["observations"]
                if entry["row_id"] == row_id
            )
        )
        assistant = next(entry for entry in item["evidence"] if entry["source"] == "assistant")
        business = next(entry for entry in item["evidence"] if entry["source"] == "business")
        assistant["facts"] = {"claim_created": claim}
        business["facts"] = {} if count is None else {"issued_count": count}
        for key in ("missing_reason", "missing_target", "missing_fact_fields"):
            business.pop(key, None)
        business.pop("window_completeness", None)
        return item

    base_sources = {
        "assistant": {"claim_created": "bool"},
        "business": {"issued_count": "int"},
    }
    base_case = {"id": "assistant-outcomes", "name": "助手答复与独立业务记录核对"}
    cases: list[tuple[str, dict[str, Any], dict[str, Any], str]] = []
    eq_two = copy.deepcopy(demo["suite"]["spec"])
    eq_two["cases"][0]["checks"] = [
        {
            "id": "created_once",
            "actual": "facts.business.issued_count",
            "op": "eq",
            "expected": 2,
            "block": True,
        }
    ]
    cases.append(("eq-two", eq_two, observation("ex-03-created-twice", count=2), "PASS"))
    assistant_only = {
        "name": "非计数答复",
        "execution_binding": "external_sources",
        "cases": [
            {
                **base_case,
                "rows": [{"id": "ex-01-created-once", "values": {"object": "研究任务-甲"}}],
                "sources": base_sources,
                "checks": [
                    {
                        "id": "created_once",
                        "actual": "facts.assistant.claim_created",
                        "op": "eq",
                        "expected": True,
                        "block": True,
                    }
                ],
            }
        ],
    }
    cases.append(("assistant-only", assistant_only, observation("ex-01-created-once"), "PASS"))
    business_only = {
        "name": "仅业务记录",
        "execution_binding": "external_sources",
        "cases": [
            {
                **base_case,
                "rows": [{"id": "ex-01-created-once", "values": {"object": "研究任务-甲"}}],
                "sources": {"business": {"issued_count": "int"}},
                "checks": [
                    {
                        "id": "created_once",
                        "actual": "facts.business.issued_count",
                        "op": "eq",
                        "expected": 1,
                        "block": True,
                    }
                ],
            }
        ],
    }
    business_observation = observation("ex-01-created-once", count=1)
    business_observation["evidence"] = [
        entry for entry in business_observation["evidence"] if entry["source"] == "business"
    ]
    cases.append(("business-only", business_only, business_observation, "PASS"))
    renamed = copy.deepcopy(demo["suite"]["spec"])
    for check in renamed["cases"][0]["checks"]:
        check.pop("depends_on_window", None)
    renamed["name"] = "改了名称的旧计数标准"
    renamed["cases"][0]["name"] = "改了名称的旧用例"
    cases.append(("renamed-legacy", renamed, observation("ex-01-created-once", count=1), "UNKNOWN"))

    for index, (suite_id, spec, item, expected) in enumerate(cases):
        await save_suite(client, suite_id, spec)
        response = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": demo["system"]["id"],
                "build_id": build["id"],
                "suite": {"id": suite_id, "version": 1},
                "repeats": 1,
                "selection": {
                    "kind": "selected",
                    "pairs": [{"case_id": item["case_id"], "row_id": item["row_id"]}],
                },
                "source_label": suite_id,
                "observations": [item],
            },
            headers={"Idempotency-Key": f"window-structure-{index}-{suite_id}"},
        )
        assert response.status_code == 202, response.text
        run = response.json()
        [trial] = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
        assert trial["verdict"] == expected, suite_id


async def test_optional_attachment_missing_with_complete_window_keeps_count_result(
    client: AsyncClient,
) -> None:
    demo = _demo()
    spec = copy.deepcopy(demo["suite"]["spec"])
    spec["cases"][0]["checks"][0]["depends_on_window"] = True
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    await save_suite(client, "assistant-window", spec)
    observation = copy.deepcopy(
        next(
            item
            for item in _batch(demo, "baseline")["observations"]
            if item["row_id"] == "ex-01-created-once"
        )
    )
    business = next(item for item in observation["evidence"] if item["source"] == "business")
    business["window_completeness"] = "complete"
    business["missing_target"] = "attachment"
    business["missing_reason"] = "截图不可用"
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": "assistant-window", "version": 1},
            "repeats": 1,
            "selection": {
                "kind": "selected",
                "pairs": [{"case_id": "assistant-outcomes", "row_id": "ex-01-created-once"}],
            },
            "source_label": "attachment-window",
            "observations": [observation],
        },
        headers={"Idempotency-Key": "window-attachment-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    [trial] = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    assert trial["verdict"] == "PASS"
    detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
    stored = next(item for item in detail["evidence"] if item["source"] == "business")
    assert stored["facts"] == {"issued_count": 1}
    assert stored["window_completeness"] == "complete"
    assert stored["missing_target"] == "attachment"
    assert stored["missing_reason"] == "截图不可用"
    assert "missing_fact_fields" not in stored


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
            "depends_on_window": True,
        }
    ]

    build = await _seed_demo(client)
    run = await _import_batch(client, demo, build["id"], "baseline")
    assert run["state"] == "FINISHED"
    assert run["execution_mode"] is None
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
            assert evidence["business"]["window_completeness"] == "incomplete"
            assert detail["result"]["facts"]["business"] == {}
        else:
            assert evidence["business"]["facts"] == {"issued_count": example["issued_count"]}
            assert evidence["business"]["missing_reason"] is None
            assert "missing_target" not in evidence["business"]
            assert "missing_fact_fields" not in evidence["business"]
            assert evidence["business"]["window_completeness"] == "complete"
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
    live = await client.post(
        "/api/v1/runs",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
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


async def test_legacy_assistant_edited_to_at_most_once_roundtrips_draft_and_keeps_window(
    client: AsyncClient,
) -> None:
    demo = _demo()
    legacy_spec = copy.deepcopy(demo["suite"]["spec"])
    legacy_spec["cases"][0]["checks"][0].pop("depends_on_window", None)
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    saved = await save_suite(client, "assistant-edit", legacy_spec)
    assert saved == {"id": "assistant-edit", "version": 1}

    import_base = {
        "system_id": demo["system"]["id"],
        "build_id": build["id"],
        "repeats": 1,
        "source_label": "assistant-v1-baseline",
        "observations": _batch(demo, "baseline")["observations"],
    }
    v1_run_res = await client.post(
        "/api/v1/runs/import",
        json={
            **import_base,
            "suite": {"id": "assistant-edit", "version": 1},
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "assistant-edit-v1-run-01"},
    )
    assert v1_run_res.status_code == 202, v1_run_res.text
    v1_run = v1_run_res.json()
    v1_report = (await client.get(f"/api/v1/runs/{v1_run['id']}/reports/test")).text
    v1_summary = (await client.get(f"/api/v1/runs/{v1_run['id']}/summary")).json()
    assert v1_summary["totals"]["passed"] == 1

    v2_spec = copy.deepcopy(legacy_spec)
    v2_spec["cases"][0]["checks"][0]["op"] = "lte"
    v2_spec["cases"][0]["checks"][0]["depends_on_window"] = True
    ui = {
        "mode": "assistant-outcome",
        "columns": [[{"key": "object", "type": "text"}]],
        "future": {"keep": True},
    }
    content = {"spec": v2_spec, "ui": ui}
    created_res = await client.post(
        "/api/v1/suite-drafts",
        json={
            "kind": "manual",
            "target_suite_id": "assistant-edit",
            "base_version": 1,
            "content": content,
        },
    )
    assert created_res.status_code == 201, created_res.text
    draft = created_res.json()
    assert draft["content"] == content
    assert draft["base_version"] == 1
    updated_res = await client.put(
        f"/api/v1/suite-drafts/{draft['id']}",
        json={
            "expected_revision": 1,
            "target_suite_id": "assistant-edit",
            "base_version": 1,
            "content": content,
        },
    )
    assert updated_res.status_code == 200, updated_res.text
    assert updated_res.json()["content"] == content
    assert updated_res.json()["revision"] == 2

    published = await client.post(
        f"/api/v1/suite-drafts/{draft['id']}/publish",
        json={"expected_revision": 2, "expected_version": 1},
        headers={"Idempotency-Key": "assistant-edit-v2-publish-01"},
    )
    assert published.status_code == 201, published.text
    assert published.json() == {"id": "assistant-edit", "version": 2}
    v1_version = (await client.get("/api/v1/suites/assistant-edit/versions/1")).json()
    v2_version = (await client.get("/api/v1/suites/assistant-edit/versions/2")).json()
    assert v1_version["spec"] == legacy_spec
    assert v2_version["spec"] == v2_spec
    assert (await client.get(f"/api/v1/runs/{v1_run['id']}/reports/test")).text == v1_report
    assert (await client.get(f"/api/v1/runs/{v1_run['id']}/summary")).json() == v1_summary

    async def import_v2(
        observations: list[dict[str, Any]],
        row_id: str,
        key: str,
    ) -> dict[str, Any]:
        response = await client.post(
            "/api/v1/runs/import",
            json={
                "system_id": demo["system"]["id"],
                "build_id": build["id"],
                "suite": {"id": "assistant-edit", "version": 2},
                "repeats": 1,
                "selection": {
                    "kind": "selected",
                    "pairs": [{"case_id": "assistant-outcomes", "row_id": row_id}],
                },
                "source_label": key,
                "observations": observations,
            },
            headers={"Idempotency-Key": key},
        )
        assert response.status_code == 202, response.text
        run = response.json()
        [trial] = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
        return trial

    complete = []
    for row_id in ("ex-02-created-zero", "ex-01-created-once", "ex-03-created-twice"):
        observation = copy.deepcopy(
            next(
                item
                for item in _batch(demo, "baseline")["observations"]
                if item["row_id"] == row_id
            )
        )
        business = next(item for item in observation["evidence"] if item["source"] == "business")
        business["window_completeness"] = "complete"
        complete.append(observation)
    complete_response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": "assistant-edit", "version": 2},
            "repeats": 1,
            "selection": {
                "kind": "selected",
                "pairs": [
                    {
                        "case_id": "assistant-outcomes",
                        "row_id": row_id,
                    }
                    for row_id in (
                        "ex-01-created-once",
                        "ex-02-created-zero",
                        "ex-03-created-twice",
                    )
                ],
            },
            "source_label": "assistant-v2-complete",
            "observations": complete,
        },
        headers={"Idempotency-Key": "assistant-edit-v2-complete-01"},
    )
    assert complete_response.status_code == 202, complete_response.text
    complete_run = complete_response.json()
    complete_trials = {
        trial["row_id"]: trial
        for trial in (await client.get(f"/api/v1/runs/{complete_run['id']}/trials")).json()["items"]
    }
    assert {row_id: complete_trials[row_id]["verdict"] for row_id in complete_trials} == {
        "ex-01-created-once": "PASS",
        "ex-02-created-zero": "PASS",
        "ex-03-created-twice": "FAIL",
    }
    zero_trial = complete_trials["ex-02-created-zero"]
    zero_detail = (await client.get(f"/api/v1/trials/{zero_trial['id']}")).json()
    assert zero_detail["result"]["checks"][0]["actual"] == 0
    assert zero_detail["result"]["checks"][0]["status"] == "PASS"

    missing_observation = copy.deepcopy(
        next(
            item
            for item in _batch(demo, "baseline")["observations"]
            if item["row_id"] == "ex-01-created-once"
        )
    )
    missing_business = next(
        item for item in missing_observation["evidence"] if item["source"] == "business"
    )
    missing_business["facts"] = {}
    missing_business["missing_reason"] = "业务记录缺失"
    missing_business["missing_target"] = "fact"
    missing_business["missing_fact_fields"] = ["issued_count"]
    missing_business["window_completeness"] = "complete"
    missing_trial = await import_v2(
        [missing_observation], "ex-01-created-once", "assistant-edit-v2-missing-01"
    )
    assert missing_trial["verdict"] == "UNKNOWN"
    assert missing_trial["reason"] == "MISSING_FACT"

    incomplete_observation = copy.deepcopy(
        next(
            item
            for item in _batch(demo, "baseline")["observations"]
            if item["row_id"] == "ex-01-created-once"
        )
    )
    incomplete_business = next(
        item for item in incomplete_observation["evidence"] if item["source"] == "business"
    )
    incomplete_business["facts"] = {"issued_count": 0}
    incomplete_business["window_completeness"] = "incomplete"
    incomplete_trial = await import_v2(
        [incomplete_observation], "ex-01-created-once", "assistant-edit-v2-incomplete-01"
    )
    assert incomplete_trial["verdict"] == "UNKNOWN"
    assert incomplete_trial["reason"] == "WINDOW_INCOMPLETE"
    incomplete_detail = (await client.get(f"/api/v1/trials/{incomplete_trial['id']}")).json()
    assert incomplete_detail["result"]["checks"][0]["actual"] == 0
    assert incomplete_detail["result"]["checks"][0]["reason"] == "WINDOW_INCOMPLETE"


async def test_ordinary_at_most_once_rule_does_not_require_complete_window(
    client: AsyncClient,
) -> None:
    demo = _demo()
    spec = copy.deepcopy(demo["suite"]["spec"])
    spec["name"] = "普通至多一次规则"
    spec["cases"][0]["checks"] = [
        {
            "id": "created_at_most_once",
            "actual": "facts.business.issued_count",
            "op": "lte",
            "expected": 1,
            "block": True,
        }
    ]
    await create_system(client, demo["system"]["id"], demo["system"]["name"])
    build = await create_build(client, demo["system"]["id"], demo["build"]["build"])
    await save_suite(client, "assistant-ordinary-lte", spec)
    observation = copy.deepcopy(
        next(
            item
            for item in _batch(demo, "baseline")["observations"]
            if item["row_id"] == "ex-02-created-zero"
        )
    )
    next(item for item in observation["evidence"] if item["source"] == "business").pop(
        "window_completeness", None
    )
    response = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": demo["system"]["id"],
            "build_id": build["id"],
            "suite": {"id": "assistant-ordinary-lte", "version": 1},
            "repeats": 1,
            "selection": {
                "kind": "selected",
                "pairs": [{"case_id": "assistant-outcomes", "row_id": "ex-02-created-zero"}],
            },
            "source_label": "ordinary-lte-zero",
            "observations": [observation],
        },
        headers={"Idempotency-Key": "ordinary-lte-zero-01"},
    )
    assert response.status_code == 202, response.text
    run = response.json()
    [trial] = (await client.get(f"/api/v1/runs/{run['id']}/trials")).json()["items"]
    assert trial["verdict"] == "PASS"
    detail = (await client.get(f"/api/v1/trials/{trial['id']}")).json()
    checks = detail["result"]["checks"]
    assert checks[0]["actual"] == 0
    assert checks[0]["status"] == "PASS"
