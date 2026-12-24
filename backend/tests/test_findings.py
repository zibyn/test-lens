import asyncio
from typing import Any

from conftest import (
    create_build,
    create_environment,
    create_system,
    fixture,
    save_suite,
)
from httpx import AsyncClient
from sqlalchemy import event

from test_lens.shared.db import engine


async def _seed_finding_suite(client: AsyncClient) -> dict[str, dict[str, Any]]:
    await create_system(client, "finding-sys")
    builds = {
        "v1": await create_build(client, "finding-sys", "v1"),
        "v2": await create_build(client, "finding-sys", "v2"),
        "v3": await create_build(client, "finding-sys", "v3"),
    }
    spec = {
        "name": "问题复验样例",
        "cases": [
            {
                "id": "checks",
                "name": "固定样例",
                "rows": [
                    {"id": "target", "values": {"object": "sample-target", "expected": 0}},
                    {"id": "other", "values": {"object": "sample-other", "expected": 0}},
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
    await save_suite(client, "finding", spec)
    return builds


def _observation(
    row_id: str,
    object_id: str,
    count: int | None,
    rep: int,
    source_id: str,
) -> dict[str, Any]:
    evidence: dict[str, Any] = {
        "source": "business",
        "step": 1,
        "object": object_id,
        "observed_at_ms": 1760000400000,
        "facts": {} if count is None else {"count": count},
    }
    if count is None:
        evidence["missing_reason"] = "业务记录未返回"
    return {
        "case_id": "checks",
        "row_id": row_id,
        "rep": rep,
        "source_id": source_id,
        "evidence": [evidence],
    }


def _row_observations(
    label: str,
    target_counts: list[int | None],
    other_counts: list[int | None],
) -> list[dict[str, Any]]:
    observations: list[dict[str, Any]] = []
    for index, count in enumerate(target_counts, 1):
        observations.append(
            _observation("target", "sample-target", count, index, f"{label}-target-{index}")
        )
    for index, count in enumerate(other_counts, 1):
        observations.append(
            _observation("other", "sample-other", count, index, f"{label}-other-{index}")
        )
    return observations


async def _import_run(
    client: AsyncClient,
    build_id: str,
    label: str,
    key: str,
    *,
    system_id: str = "finding-sys",
    suite_id: str = "finding",
    suite_version: int = 1,
    repeats: int = 2,
    selection: dict[str, Any] | None = None,
    observations: list[dict[str, Any]],
    extra: dict[str, Any] | None = None,
) -> dict[str, Any]:
    body: dict[str, Any] = {
        "system_id": system_id,
        "build_id": build_id,
        "suite": {"id": suite_id, "version": suite_version},
        "repeats": repeats,
        "selection": selection or {"kind": "all"},
        "source_label": label,
        "observations": observations,
    }
    if extra:
        body.update(extra)
    res = await client.post(
        "/api/v1/runs/import",
        json=body,
        headers={"Idempotency-Key": key},
    )
    assert res.status_code == 202, res.text
    return res.json()


async def _trials(client: AsyncClient, run_id: str) -> list[dict[str, Any]]:
    res = await client.get(f"/api/v1/runs/{run_id}/trials", params={"limit": 100})
    assert res.status_code == 200, res.text
    return res.json()["items"]


async def _origin_fixture(
    client: AsyncClient,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any], dict[str, Any]]:
    builds = await _seed_finding_suite(client)
    origin = await _import_run(
        client,
        builds["v1"]["id"],
        "origin-baseline",
        "finding-origin-run-01",
        observations=_row_observations("origin", [1, 1], [0, 0]),
    )
    return builds, origin, {}


async def test_finding_origin(client: AsyncClient) -> None:
    builds, origin, _ = await _origin_fixture(client)
    origin_trials = await _trials(client, origin["id"])
    target_trial = next(
        trial for trial in origin_trials if trial["row_id"] == "target" and trial["rep"] == 1
    )
    pass_trial = next(
        trial for trial in origin_trials if trial["row_id"] == "other" and trial["rep"] == 1
    )

    gap_run = await _import_run(
        client,
        builds["v1"]["id"],
        "gap-run",
        "finding-gap-run-01",
        repeats=1,
        selection={"kind": "selected", "pairs": [{"case_id": "checks", "row_id": "target"}]},
        observations=[_observation("target", "sample-target", None, 1, "gap-target-1")],
    )
    gap_trial = (await _trials(client, gap_run["id"]))[0]
    assert gap_trial["verdict"] == "UNKNOWN"

    await create_environment(client, "finding-sandbox")
    await save_suite(client, "finding-live", fixture("build-suite"))
    live_res = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "finding-sys",
            "build_id": builds["v1"]["id"],
            "environment_id": "finding-sandbox",
            "suite": {"id": "finding-live", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
        },
        headers={"Idempotency-Key": "finding-live-run-01"},
    )
    assert live_res.status_code == 202, live_res.text
    live_run = live_res.json()
    live_trial = (await _trials(client, live_run["id"]))[0]

    # 缺证项不能建立问题，应引导补证且不落库。
    missing = await client.post(
        "/api/v1/findings",
        json={
            "run_id": gap_run["id"],
            "trial_id": gap_trial["id"],
            "check_id": "count_matches",
            "title": "缺证问题",
        },
    )
    assert missing.status_code == 422, missing.text
    assert missing.json()["code"] == "MISSING_EVIDENCE"
    assert "补证" in missing.json()["message"]
    gap_findings = await client.get("/api/v1/findings", params={"run_id": gap_run["id"]})
    assert gap_findings.status_code == 200, gap_findings.text
    assert gap_findings.json()["total"] == 0

    # 通过的检查不能建立问题。
    passed = await client.post(
        "/api/v1/findings",
        json={
            "run_id": origin["id"],
            "trial_id": pass_trial["id"],
            "check_id": "count_matches",
            "title": "通过检查",
        },
    )
    assert passed.status_code == 422, passed.text
    assert passed.json()["code"] == "CHECK_NOT_FAILED"

    # 运行、试验、检查的归属必须一致。
    wrong_owner = await client.post(
        "/api/v1/findings",
        json={
            "run_id": origin["id"],
            "trial_id": gap_trial["id"],
            "check_id": "count_matches",
            "title": "归属不符",
        },
    )
    assert wrong_owner.status_code == 422, wrong_owner.text
    assert wrong_owner.json()["code"] == "INVALID_REFERENCE"

    wrong_check = await client.post(
        "/api/v1/findings",
        json={
            "run_id": origin["id"],
            "trial_id": target_trial["id"],
            "check_id": "missing_check",
            "title": "检查不存在",
        },
    )
    assert wrong_check.status_code == 422, wrong_check.text
    assert wrong_check.json()["code"] == "INVALID_REFERENCE"

    # 未封存的运行不能建立问题。
    unsealed = await client.post(
        "/api/v1/findings",
        json={
            "run_id": live_run["id"],
            "trial_id": live_trial["id"],
            "check_id": "present",
            "title": "未封存运行",
        },
    )
    assert unsealed.status_code == 409, unsealed.text
    assert unsealed.json()["code"] == "REPORT_PENDING"

    before_run = (await client.get(f"/api/v1/runs/{origin['id']}")).json()
    before_test = (await client.get(f"/api/v1/runs/{origin['id']}/reports/test")).text
    before_analysis = (await client.get(f"/api/v1/runs/{origin['id']}/reports/analysis")).text
    before_gate = (await client.get(f"/api/v1/runs/{origin['id']}/gate-decision")).json()

    body = {
        "run_id": origin["id"],
        "trial_id": target_trial["id"],
        "check_id": "count_matches",
        "title": "构建信息缺失",
        "review_note": "首次失败需修复后复测",
        "assignee": "研发甲",
    }
    created = await client.post("/api/v1/findings", json=body)
    assert created.status_code == 201, created.text
    finding = created.json()
    assert finding["id"].startswith("fnd_")
    assert finding["title"] == "构建信息缺失"
    assert finding["review_note"] == "首次失败需修复后复测"
    assert finding["assignee"] == "研发甲"
    assert finding["state"] == "OPEN"
    assert finding["retests"] == []
    assert finding["full_gate"] is None
    assert finding["next_actions"]

    origin_evidence = finding["origin"]
    assert origin_evidence["run_id"] == origin["id"]
    assert origin_evidence["trial_id"] == target_trial["id"]
    assert origin_evidence["check_id"] == "count_matches"
    assert origin_evidence["case_id"] == "checks"
    assert origin_evidence["row_id"] == "target"
    assert origin_evidence["rep"] == 1
    assert origin_evidence["verdict"] == "FAIL"
    assert origin_evidence["check"] == {
        "id": "count_matches",
        "status": "FAIL",
        "actual": 1,
        "expected": 0,
        "block": True,
        "reason": "ASSERTION_FAILED",
    }
    assert origin_evidence["source_id"] == "origin-target-1"
    assert origin_evidence["sources"] == ["business"]
    assert origin_evidence["evidence"][0]["facts"] == {"count": 1}
    assert origin_evidence["artifact_ids"] == []
    assert origin_evidence["system_id"] == "finding-sys"
    assert origin_evidence["build"] == "v1"
    assert origin_evidence["suite_id"] == "finding"
    assert origin_evidence["suite_version"] == 1
    assert origin_evidence["source"] == "imported"
    assert origin_evidence["source_label"] == "origin-baseline"
    assert origin_evidence["repeats"] == 2
    assert origin_evidence["gate_decision"] == "BLOCKED"
    assert origin_evidence["conditions"]["system_id"] == "finding-sys"
    assert origin_evidence["conditions"]["suite_id"] == "finding"
    assert origin_evidence["conditions"]["suite_version"] == 1
    assert origin_evidence["conditions"]["repeats"] == 2
    assert origin_evidence["conditions"]["source_kind"] == "imported"
    assert origin_evidence["row_values"] == {"object": "sample-target", "expected": 0}

    # 重复提交不重复创建，并可从原运行反查。
    replay = await client.post("/api/v1/findings", json=body)
    assert replay.status_code == 201, replay.text
    assert replay.json()["id"] == finding["id"]
    listed = await client.get("/api/v1/findings", params={"run_id": origin["id"]})
    assert listed.status_code == 200, listed.text
    assert listed.json()["total"] == 1
    assert [item["id"] for item in listed.json()["items"]] == [finding["id"]]
    fetched = await client.get(f"/api/v1/findings/{finding['id']}")
    assert fetched.status_code == 200, fetched.text
    assert fetched.json() == finding

    # 建立问题不修改旧运行、报告与门禁。
    assert (await client.get(f"/api/v1/runs/{origin['id']}")).json() == before_run
    assert (await client.get(f"/api/v1/runs/{origin['id']}/reports/test")).text == before_test
    analysis_after = (await client.get(f"/api/v1/runs/{origin['id']}/reports/analysis")).text
    assert analysis_after == before_analysis
    assert (await client.get(f"/api/v1/runs/{origin['id']}/gate-decision")).json() == before_gate


async def _create_origin_finding(
    client: AsyncClient,
) -> tuple[dict[str, dict[str, Any]], dict[str, Any], dict[str, Any], dict[str, Any]]:
    builds, origin, _ = await _origin_fixture(client)
    targets = await _trials(client, origin["id"])
    target_trial = next(
        trial for trial in targets if trial["row_id"] == "target" and trial["rep"] == 1
    )
    res = await client.post(
        "/api/v1/findings",
        json={
            "run_id": origin["id"],
            "trial_id": target_trial["id"],
            "check_id": "count_matches",
            "title": "目标样例计数不符",
            "review_note": "修复构建上复测",
            "assignee": "研发乙",
        },
    )
    assert res.status_code == 201, res.text
    return builds, origin, target_trial, res.json()


def _selected_target() -> dict[str, Any]:
    return {"kind": "selected", "pairs": [{"case_id": "checks", "row_id": "target"}]}


def _target_observations(label: str, counts: list[int | None]) -> list[dict[str, Any]]:
    return [
        _observation("target", "sample-target", count, index, f"{label}-target-{index}")
        for index, count in enumerate(counts, 1)
    ]


async def _associate(client: AsyncClient, finding_id: str, run_id: str, key: str | None = None):
    headers = {"Idempotency-Key": key} if key is not None else None
    return await client.post(
        f"/api/v1/findings/{finding_id}/retests",
        json={"run_id": run_id},
        headers=headers,
    )


async def test_retest_scope_and_replay(client: AsyncClient) -> None:
    builds = await _seed_finding_suite(client)
    origin = await _import_run(
        client,
        builds["v1"]["id"],
        "origin-baseline",
        "finding-scope-origin-01",
        observations=_row_observations("origin", [1, 1], [0, 0]),
    )
    # 建立问题前已存在的修复结果不能重新计为一次执行。
    old_fix = await _import_run(
        client,
        builds["v2"]["id"],
        "old-fix",
        "finding-old-fix-01",
        observations=_row_observations("oldfix", [0, 0], [0, 0]),
    )
    old_other_only = await _import_run(
        client,
        builds["v2"]["id"],
        "old-other-only",
        "finding-old-other-only-01",
        selection={"kind": "selected", "pairs": [{"case_id": "checks", "row_id": "other"}]},
        observations=[
            _observation("other", "sample-other", 0, 1, "oldother-other-1"),
            _observation("other", "sample-other", 0, 2, "oldother-other-2"),
        ],
    )
    origin_trials = await _trials(client, origin["id"])
    target_trial = next(
        trial for trial in origin_trials if trial["row_id"] == "target" and trial["rep"] == 1
    )
    created = await client.post(
        "/api/v1/findings",
        json={
            "run_id": origin["id"],
            "trial_id": target_trial["id"],
            "check_id": "count_matches",
            "title": "目标样例计数不符",
            "review_note": "修复构建上复测",
            "assignee": "研发乙",
        },
    )
    assert created.status_code == 201, created.text
    finding = created.json()
    finding_id = finding["id"]
    await asyncio.sleep(0.01)

    # 拒绝原运行自身。
    same_run = await _associate(client, finding_id, origin["id"])
    assert same_run.status_code == 422, same_run.text
    assert same_run.json()["code"] == "RETEST_MISMATCH"
    assert "原运行" in same_run.json()["message"]

    # 拒绝不同被测系统。
    await create_system(client, "other-sys")
    other_build = await create_build(client, "other-sys", "v2")
    other_system_run = await _import_run(
        client,
        other_build["id"],
        "other-system-fix",
        "finding-other-system-01",
        system_id="other-sys",
        observations=_row_observations("othersys", [0, 0], [0, 0]),
    )
    other_system = await _associate(client, finding_id, other_system_run["id"])
    assert other_system.status_code == 422, other_system.text
    assert other_system.json()["code"] == "RETEST_MISMATCH"
    assert "被测对象" in other_system.json()["message"]

    # 拒绝不同测试集版本（标准）。
    spec = (await client.get("/api/v1/suites/finding/versions/1")).json()["spec"]
    spec_v2 = {**spec, "name": "问题复验样例 v2"}
    await save_suite(client, "finding", spec_v2, expected_version=1)
    other_version_run = await _import_run(
        client,
        builds["v2"]["id"],
        "other-version-fix",
        "finding-other-version-01",
        suite_version=2,
        observations=_row_observations("otherver", [0, 0], [0, 0]),
    )
    other_version = await _associate(client, finding_id, other_version_run["id"])
    assert other_version.status_code == 422, other_version.text
    assert other_version.json()["code"] == "RETEST_MISMATCH"
    assert "版本" in other_version.json()["message"]

    # 拒绝缺少目标行的运行。
    other_only = await _import_run(
        client,
        builds["v2"]["id"],
        "other-only-fix",
        "finding-other-only-01",
        selection={"kind": "selected", "pairs": [{"case_id": "checks", "row_id": "other"}]},
        observations=[
            _observation("other", "sample-other", 0, 1, "otheronly-other-1"),
            _observation("other", "sample-other", 0, 2, "otheronly-other-2"),
        ],
    )
    missing_target = await _associate(client, finding_id, other_only["id"])
    assert missing_target.status_code == 422, missing_target.text
    assert missing_target.json()["code"] == "RETEST_MISMATCH"
    assert "目标" in missing_target.json()["message"]

    # 拒绝重复数不一致与可比执行条件不一致。
    fewer_repeats = await _import_run(
        client,
        builds["v2"]["id"],
        "fewer-repeats-fix",
        "finding-fewer-repeats-01",
        repeats=1,
        selection=_selected_target(),
        observations=_target_observations("fewer", [0]),
    )
    repeat_mismatch = await _associate(client, finding_id, fewer_repeats["id"])
    assert repeat_mismatch.status_code == 422, repeat_mismatch.text
    assert repeat_mismatch.json()["code"] == "RETEST_MISMATCH"
    assert "重复次数" in repeat_mismatch.json()["message"]

    other_seed = await _import_run(
        client,
        builds["v2"]["id"],
        "other-seed-fix",
        "finding-other-seed-01",
        selection=_selected_target(),
        observations=_target_observations("seed", [0, 0]),
        extra={"data_seed": "seed-other"},
    )
    condition_mismatch = await _associate(client, finding_id, other_seed["id"])
    assert condition_mismatch.status_code == 422, condition_mismatch.text
    assert condition_mismatch.json()["code"] == "RETEST_MISMATCH"
    assert "种子" in condition_mismatch.json()["message"]

    other_device = await _import_run(
        client,
        builds["v2"]["id"],
        "other-device-fix",
        "finding-other-device-01",
        selection=_selected_target(),
        observations=_target_observations("device", [0, 0]),
        extra={"device": "mobile"},
    )
    device_mismatch = await _associate(client, finding_id, other_device["id"])
    assert device_mismatch.status_code == 422, device_mismatch.text
    assert device_mismatch.json()["code"] == "RETEST_MISMATCH"
    assert "设备" in device_mismatch.json()["message"]

    # 导入来源只能关联问题创建后的新交付；先检查目标样例是否在范围内。
    old_delivery = await _associate(client, finding_id, old_fix["id"])
    assert old_delivery.status_code == 422, old_delivery.text
    assert old_delivery.json()["code"] == "RETEST_MISMATCH"
    assert "新交付" in old_delivery.json()["message"]
    old_missing_target = await _associate(client, finding_id, old_other_only["id"])
    assert old_missing_target.status_code == 422, old_missing_target.text
    assert old_missing_target.json()["code"] == "RETEST_MISMATCH"
    assert "目标" in old_missing_target.json()["message"]

    # 局部选定行复测通过：局部未复现且待全量。
    local_fix = await _import_run(
        client,
        builds["v2"]["id"],
        "local-fix",
        "finding-local-fix-01",
        selection=_selected_target(),
        observations=_target_observations("localfix", [0, 0]),
    )
    first = await _associate(client, finding_id, local_fix["id"], key="finding-assoc-key-01")
    assert first.status_code == 201, first.text
    association = first.json()
    assert association["id"].startswith("ret_")
    assert association["finding_id"] == finding_id
    assert association["run_id"] == local_fix["id"]
    assert association["scope"] == "selected"
    assert association["state"] == "PARTIAL_NOT_REPRODUCED"
    assert association["build"] == "v2"
    assert association["repeats"] == 2
    assert [(trial["rep"], trial["verdict"]) for trial in association["trials"]] == [
        (1, "PASS"),
        (2, "PASS"),
    ]
    first_trial = association["trials"][0]
    assert first_trial["checks"][0]["id"] == "count_matches"
    assert first_trial["checks"][0]["status"] == "PASS"
    assert first_trial["checks"][0]["actual"] == 0
    assert first_trial["source_id"] == "localfix-target-1"
    assert first_trial["sources"] == ["business"]
    assert first_trial["evidence"][0]["facts"] == {"count": 0}
    assert first_trial["artifact_ids"] == []

    after_local = (await client.get(f"/api/v1/findings/{finding_id}")).json()
    assert after_local["state"] == "PARTIAL_NOT_REPRODUCED"
    assert [item["run_id"] for item in after_local["retests"]] == [local_fix["id"]]
    assert after_local["full_gate"] is None
    assert any("全量" in action for action in after_local["next_actions"])

    # 同次重复请求不重复关联；同一幂等键的不同请求仍冲突。
    replay_key = await _associate(client, finding_id, local_fix["id"], key="finding-assoc-key-01")
    assert replay_key.status_code == 201, replay_key.text
    assert replay_key.json()["id"] == association["id"]
    replay_plain = await _associate(client, finding_id, local_fix["id"])
    assert replay_plain.status_code == 201, replay_plain.text
    assert replay_plain.json()["id"] == association["id"]
    conflict = await _associate(client, finding_id, old_fix["id"], key="finding-assoc-key-01")
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    assert len((await client.get(f"/api/v1/findings/{finding_id}")).json()["retests"]) == 1

    # 失败复跑机制在复跑全部失败行时可用。
    failed_fix = await _import_run(
        client,
        builds["v2"]["id"],
        "failed-fix",
        "finding-failed-fix-01",
        selection={"kind": "failed", "parent_run_id": origin["id"]},
        observations=_target_observations("failedfix", [0, 0]),
    )
    failed_res = await _associate(client, finding_id, failed_fix["id"])
    assert failed_res.status_code == 201, failed_res.text
    assert failed_res.json()["scope"] == "failed"
    assert failed_res.json()["state"] == "PARTIAL_NOT_REPRODUCED"

    # 证据不足：存在未核实的重复，不能判未复现。
    gap_fix = await _import_run(
        client,
        builds["v2"]["id"],
        "gap-fix",
        "finding-gap-fix-01",
        selection=_selected_target(),
        observations=_target_observations("gapfix", [0, None]),
    )
    gap_res = await _associate(client, finding_id, gap_fix["id"])
    assert gap_res.status_code == 201, gap_res.text
    assert gap_res.json()["state"] == "INSUFFICIENT_EVIDENCE"
    after_gap = (await client.get(f"/api/v1/findings/{finding_id}")).json()
    assert after_gap["state"] == "INSUFFICIENT_EVIDENCE"
    assert any("证据不足" in action for action in after_gap["next_actions"])

    # 仍复现：任一重复失败即可见，且历史仍保留此前关联。
    still_fix = await _import_run(
        client,
        builds["v2"]["id"],
        "still-fix",
        "finding-still-fix-01",
        selection=_selected_target(),
        observations=_target_observations("stillfix", [1, 0]),
    )
    still_res = await _associate(client, finding_id, still_fix["id"])
    assert still_res.status_code == 201, still_res.text
    assert still_res.json()["state"] == "STILL_REPRODUCING"
    final = (await client.get(f"/api/v1/findings/{finding_id}")).json()
    assert final["state"] == "STILL_REPRODUCING"
    assert [item["run_id"] for item in final["retests"]] == [
        local_fix["id"],
        failed_fix["id"],
        gap_fix["id"],
        still_fix["id"],
    ]
    assert final["retests"][0]["state"] == "PARTIAL_NOT_REPRODUCED"
    assert final["retests"][2]["state"] == "INSUFFICIENT_EVIDENCE"
    assert any("目标样例仍失败" in action for action in final["next_actions"])

    # 可从已关联运行反查问题。
    reverse = await client.get("/api/v1/findings", params={"run_id": still_fix["id"]})
    assert reverse.status_code == 200, reverse.text
    assert reverse.json()["total"] == 1
    assert reverse.json()["items"][0]["id"] == finding_id


async def _snapshot_run(client: AsyncClient, run_id: str) -> dict[str, Any]:
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials", params={"limit": 100})).json()
    details = [
        (await client.get(f"/api/v1/trials/{trial['id']}")).json() for trial in trials["items"]
    ]
    return {
        "run": (await client.get(f"/api/v1/runs/{run_id}")).json(),
        "trials": trials,
        "trial_details": details,
        "summary": (await client.get(f"/api/v1/runs/{run_id}/summary")).json(),
        "gate": (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json(),
        "test_report": (await client.get(f"/api/v1/runs/{run_id}/reports/test")).content,
        "analysis_report": (await client.get(f"/api/v1/runs/{run_id}/reports/analysis")).content,
    }


async def test_full_retest_preserves_reports(client: AsyncClient) -> None:
    builds, origin, _target_trial, finding = await _create_origin_finding(client)
    finding_id = finding["id"]
    origin_before = await _snapshot_run(client, origin["id"])

    local_fix = await _import_run(
        client,
        builds["v2"]["id"],
        "full-local-fix",
        "finding-full-local-01",
        selection=_selected_target(),
        observations=_target_observations("fulllocal", [0, 0]),
    )
    local_before = await _snapshot_run(client, local_fix["id"])
    local_assoc = await _associate(client, finding_id, local_fix["id"])
    assert local_assoc.status_code == 201, local_assoc.text
    assert local_assoc.json()["state"] == "PARTIAL_NOT_REPRODUCED"

    full_fix = await _import_run(
        client,
        builds["v2"]["id"],
        "full-fix",
        "finding-full-fix-01",
        observations=_row_observations("fullfix", [0, 0], [1, 1]),
    )
    assert (await client.get(f"/api/v1/runs/{full_fix['id']}/gate-decision")).json()[
        "decision"
    ] == "BLOCKED"
    full_before = await _snapshot_run(client, full_fix["id"])

    full_assoc = await _associate(client, finding_id, full_fix["id"])
    assert full_assoc.status_code == 201, full_assoc.text
    associated = full_assoc.json()
    assert associated["scope"] == "all"
    assert associated["state"] == "FULL_VERIFIED"
    assert associated["gate_decision"] == "BLOCKED"
    assert associated["gate_policy_version"] == "v1"
    assert [(trial["rep"], trial["verdict"]) for trial in associated["trials"]] == [
        (1, "PASS"),
        (2, "PASS"),
    ]

    after_full = (await client.get(f"/api/v1/findings/{finding_id}")).json()
    assert after_full["state"] == "FULL_VERIFIED"
    assert after_full["full_gate"] == {
        "run_id": full_fix["id"],
        "decision": "BLOCKED",
        "policy_version": "v1",
        "passed": 2,
        "failed": 2,
        "unknown": 0,
        "blocked": 2,
    }
    assert [item["state"] for item in after_full["retests"]] == [
        "PARTIAL_NOT_REPRODUCED",
        "FULL_VERIFIED",
    ]
    actions = "；".join(after_full["next_actions"])
    assert "全量发布检查" in actions and "不等于放行" in actions

    # 后续再次失败可见，且其他样例阻断时仍展示全量门禁。
    later = await _import_run(
        client,
        builds["v2"]["id"],
        "later-fail",
        "finding-later-fail-01",
        selection=_selected_target(),
        observations=_target_observations("later", [1, 0]),
    )
    later_assoc = await _associate(client, finding_id, later["id"])
    assert later_assoc.status_code == 201, later_assoc.text
    assert later_assoc.json()["state"] == "STILL_REPRODUCING"
    after_later = (await client.get(f"/api/v1/findings/{finding_id}")).json()
    assert after_later["state"] == "STILL_REPRODUCING"
    assert [item["state"] for item in after_later["retests"]] == [
        "PARTIAL_NOT_REPRODUCED",
        "FULL_VERIFIED",
        "STILL_REPRODUCING",
    ]
    assert after_later["retests"][0]["trials"][0]["verdict"] == "PASS"
    assert after_later["retests"][2]["trials"][0]["verdict"] == "FAIL"
    assert after_later["full_gate"] == after_full["full_gate"]

    # 可从全量运行与后续运行反查问题。
    for run_id in (full_fix["id"], later["id"]):
        found = await client.get("/api/v1/findings", params={"run_id": run_id})
        assert found.status_code == 200, found.text
        assert [item["id"] for item in found.json()["items"]] == [finding_id]

    # 关联与回读不修改旧运行、试验证据、报告与门禁。
    assert await _snapshot_run(client, origin["id"]) == origin_before
    assert await _snapshot_run(client, local_fix["id"]) == local_before
    assert await _snapshot_run(client, full_fix["id"]) == full_before


async def test_same_sealed_pair_compare_finding_and_retest_preserve_report_bytes(
    client: AsyncClient,
) -> None:
    builds = await _seed_finding_suite(client)
    origin = await _import_run(
        client,
        builds["v1"]["id"],
        "origin-baseline",
        "finding-bytes-origin-01",
        observations=_row_observations("origin", [1, 1], [0, 0]),
    )
    origin_trials = await _trials(client, origin["id"])
    target_trial = next(
        trial for trial in origin_trials if trial["row_id"] == "target" and trial["rep"] == 1
    )
    created = await client.post(
        "/api/v1/findings",
        json={
            "run_id": origin["id"],
            "trial_id": target_trial["id"],
            "check_id": "count_matches",
            "title": "同一对封存运行的报告字节不变",
        },
    )
    assert created.status_code == 201, created.text
    finding = created.json()
    await asyncio.sleep(0.01)

    fixed = await _import_run(
        client,
        builds["v2"]["id"],
        "fixed-full",
        "finding-bytes-fixed-01",
        observations=_row_observations("fixed", [0, 0], [0, 0]),
    )

    async def report_bytes(run_id: str) -> dict[str, bytes]:
        return {
            kind: (await client.get(f"/api/v1/runs/{run_id}/reports/{kind}")).content
            for kind in ("test", "analysis")
        }

    origin_before = await report_bytes(origin["id"])
    fixed_before = await report_bytes(fixed["id"])

    compared = await client.post(
        f"/api/v1/runs/{fixed['id']}/comparisons",
        json={"basis_run_id": origin["id"]},
    )
    assert compared.status_code == 200, compared.text
    assert compared.json()["sealed_decision"]["decision"] == "CLEAR"
    assert compared.json()["comparison_decision"]["decision"] == "CLEAR"
    assert await report_bytes(origin["id"]) == origin_before
    assert await report_bytes(fixed["id"]) == fixed_before

    retest = await _associate(client, finding["id"], fixed["id"], key="finding-bytes-retest-01")
    assert retest.status_code == 201, retest.text
    assert retest.json()["state"] == "FULL_VERIFIED"
    assert retest.json()["scope"] == "all"
    assert await report_bytes(origin["id"]) == origin_before
    assert await report_bytes(fixed["id"]) == fixed_before


async def test_retest_idempotency_key_scoped_to_finding(client: AsyncClient) -> None:
    builds = await _seed_finding_suite(client)
    origin = await _import_run(
        client,
        builds["v1"]["id"],
        "origin-both-fail",
        "finding-scope-key-origin-01",
        observations=_row_observations("origin", [1, 1], [1, 1]),
    )
    trials = await _trials(client, origin["id"])
    target_trial = next(t for t in trials if t["row_id"] == "target" and t["rep"] == 1)
    other_trial = next(t for t in trials if t["row_id"] == "other" and t["rep"] == 1)
    finding_ids: list[str] = []
    for trial in (target_trial, other_trial):
        res = await client.post(
            "/api/v1/findings",
            json={
                "run_id": origin["id"],
                "trial_id": trial["id"],
                "check_id": "count_matches",
                "title": f"问题-{trial['row_id']}",
            },
        )
        assert res.status_code == 201, res.text
        finding_ids.append(res.json()["id"])
    fix = await _import_run(
        client,
        builds["v2"]["id"],
        "shared-fix",
        "finding-scope-key-fix-01",
        observations=_row_observations("fix", [0, 0], [0, 0]),
    )
    first = await _associate(client, finding_ids[0], fix["id"], key="shared-retest-key")
    assert first.status_code == 201, first.text
    assert first.json()["finding_id"] == finding_ids[0]

    conflict = await _associate(client, finding_ids[1], fix["id"], key="shared-retest-key")
    assert conflict.status_code == 409, conflict.text
    assert conflict.json()["code"] == "IDEMPOTENCY_CONFLICT"
    other_finding = (await client.get(f"/api/v1/findings/{finding_ids[1]}")).json()
    assert other_finding["retests"] == []

    linked = await _associate(client, finding_ids[1], fix["id"], key="second-finding-key")
    assert linked.status_code == 201, linked.text
    assert linked.json()["finding_id"] == finding_ids[1]


async def test_retest_import_accepts_same_source_label(client: AsyncClient) -> None:
    builds = await _seed_finding_suite(client)
    origin = await _import_run(
        client,
        builds["v1"]["id"],
        "ci-nightly",
        "finding-same-label-origin-01",
        observations=_row_observations("origin", [1, 1], [0, 0]),
    )
    trials = await _trials(client, origin["id"])
    target_trial = next(t for t in trials if t["row_id"] == "target" and t["rep"] == 1)
    created = await client.post(
        "/api/v1/findings",
        json={
            "run_id": origin["id"],
            "trial_id": target_trial["id"],
            "check_id": "count_matches",
            "title": "同来源标识新交付",
        },
    )
    assert created.status_code == 201, created.text
    finding_id = created.json()["id"]
    await asyncio.sleep(0.01)
    new_delivery = await _import_run(
        client,
        builds["v2"]["id"],
        "ci-nightly",
        "finding-same-label-fix-01",
        selection=_selected_target(),
        observations=_target_observations("newdelivery", [0, 0]),
    )
    res = await _associate(client, finding_id, new_delivery["id"])
    assert res.status_code == 201, res.text
    assert res.json()["source_label"] == "ci-nightly"
    assert res.json()["state"] == "PARTIAL_NOT_REPRODUCED"


async def test_retest_rejects_different_source_kind(client: AsyncClient) -> None:
    await create_system(client, "retest-source-sys")
    builds = {
        "v1": await create_build(client, "retest-source-sys", "v1"),
        "v2": await create_build(client, "retest-source-sys", "v2"),
    }
    await create_environment(client, "retest-sandbox")
    await save_suite(client, "retest-steps", fixture("build-suite"))
    origin_res = await client.post(
        "/api/v1/runs/import",
        json={
            "system_id": "retest-source-sys",
            "build_id": builds["v1"]["id"],
            "suite": {"id": "retest-steps", "version": 1},
            "repeats": 1,
            "selection": {"kind": "all"},
            "source_label": "origin-source-kind",
            "observations": [
                {
                    "case_id": "metadata",
                    "row_id": row_id,
                    "rep": 1,
                    "source_id": f"origin-source-{row_id}",
                    "facts": {"inspect": {"present": True, "length": 0}},
                }
                for row_id in ("system_id", "commit", "build")
            ],
        },
        headers={"Idempotency-Key": "retest-source-kind-origin-01"},
    )
    assert origin_res.status_code == 202, origin_res.text
    origin = origin_res.json()
    failed_trial = next(
        trial for trial in await _trials(client, origin["id"]) if trial["verdict"] == "FAIL"
    )
    created = await client.post(
        "/api/v1/findings",
        json={
            "run_id": origin["id"],
            "trial_id": failed_trial["id"],
            "check_id": "length",
            "title": "来源类型不符不能关联",
        },
    )
    assert created.status_code == 201, created.text
    finding = created.json()
    live_res = await client.post(
        "/api/v1/runs",
        json={
            "system_id": "retest-source-sys",
            "build_id": builds["v2"]["id"],
            "environment_id": "retest-sandbox",
            "suite": {"id": "retest-steps", "version": 1},
            "repeats": 1,
            "selection": {
                "kind": "selected",
                "pairs": [{"case_id": "metadata", "row_id": failed_trial["row_id"]}],
            },
        },
        headers={"Idempotency-Key": "retest-source-kind-live-01"},
    )
    assert live_res.status_code == 202, live_res.text
    mismatch = await _associate(client, finding["id"], live_res.json()["id"])
    assert mismatch.status_code == 422, mismatch.text
    assert mismatch.json()["code"] == "RETEST_MISMATCH"
    assert "执行方式" in mismatch.json()["message"]
    assert "source_kind" in mismatch.json()["message"]


async def test_findings_list_query_count_bounded(client: AsyncClient) -> None:
    await create_system(client, "finding-sys")
    builds = {
        "v1": await create_build(client, "finding-sys", "v1"),
        "v2": await create_build(client, "finding-sys", "v2"),
    }
    rows_spec = [
        {"id": f"row{i}", "values": {"object": f"sample-{i}", "expected": 0}} for i in range(5)
    ]
    spec = {
        "name": "多样例复验",
        "cases": [
            {
                "id": "checks",
                "name": "固定样例",
                "rows": rows_spec,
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
    await save_suite(client, "finding-many", spec)

    def observations(label: str, count: int) -> list[dict[str, Any]]:
        return [
            _observation(f"row{i}", f"sample-{i}", count, rep, f"{label}-row{i}-{rep}")
            for i in range(5)
            for rep in (1, 2)
        ]

    origin = await _import_run(
        client,
        builds["v1"]["id"],
        "many-origin",
        "finding-many-origin-01",
        suite_id="finding-many",
        observations=observations("origin", 1),
    )
    origin_trials = await _trials(client, origin["id"])
    finding_ids: list[str] = []
    for i in range(5):
        trial = next(
            item for item in origin_trials if item["row_id"] == f"row{i}" and item["rep"] == 1
        )
        res = await client.post(
            "/api/v1/findings",
            json={
                "run_id": origin["id"],
                "trial_id": trial["id"],
                "check_id": "count_matches",
                "title": f"问题-{i}",
            },
        )
        assert res.status_code == 201, res.text
        finding_ids.append(res.json()["id"])

    for index in (1, 2):
        fix = await _import_run(
            client,
            builds["v2"]["id"],
            f"many-fix-{index}",
            f"finding-many-fix-0{index}",
            suite_id="finding-many",
            observations=observations(f"fix{index}", 0),
        )
        for finding_id in finding_ids:
            res = await _associate(client, finding_id, fix["id"])
            assert res.status_code == 201, res.text

    statements: list[str] = []

    def record(conn: Any, cursor: Any, statement: str, *args: Any) -> None:
        statements.append(statement)

    event.listen(engine.sync_engine, "before_cursor_execute", record)
    try:
        res = await client.get("/api/v1/findings", params={"limit": 50})
    finally:
        event.remove(engine.sync_engine, "before_cursor_execute", record)
    assert res.status_code == 200, res.text
    payload = res.json()
    assert payload["total"] == 5
    assert len(payload["items"]) == 5
    assert all(len(item["retests"]) == 2 for item in payload["items"])
    assert all(item["state"] == "FULL_VERIFIED" for item in payload["items"])
    assert len(statements) <= 20, f"{len(statements)} queries: {statements}"
