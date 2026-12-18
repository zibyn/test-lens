import asyncio
import hashlib
import json
from pathlib import Path

import pytest
from conftest import fixture
from httpx import AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.db import async_session_factory
from test_lens.domain.errors import ProtocolError
from test_lens.worker import (
    TrialOutcome,
    _stage_child_file,
    claim_next,
    commit_trial,
    drain_run,
    finalize_run,
    mark_dispatched,
    minimal_result,
    now_ms,
    reap_expired,
    release_undispatched,
)


async def _seed_target_and_suite(client: AsyncClient) -> None:
    assert (
        await client.post("/api/v1/targets", json=fixture("approval-target-v1"))
    ).status_code == 201
    assert (await client.post("/api/v1/suites", json=fixture("approval-suite"))).status_code == 201


async def _single_trial_run(client: AsyncClient, key: str) -> str:
    await _seed_target_and_suite(client)
    payload = {
        "target": {"id": "checkout", "rev": 1},
        "suite": {"id": "approval", "rev": 1},
        "scope": "selected",
        "selection": [{"case_id": "approval", "row_id": "low"}],
        "mode": "live",
        "repeats": 1,
    }
    res = await client.post("/api/v1/runs", json=payload, headers={"Idempotency-Key": key})
    assert res.status_code == 202, res.text
    return res.json()["id"]


async def _expire_lease(trial_id: str, value: int) -> None:
    async with async_session_factory() as session:
        async with session.begin():
            await session.execute(
                text("UPDATE trials SET lease_until_ms = :until WHERE id = :id"),
                {"until": value, "id": trial_id},
            )


async def test_claim_exclusivity_expiry_and_late_commit(client: AsyncClient) -> None:
    run_id = await _single_trial_run(client, "worker-claim-01")
    current = now_ms()
    leases = await asyncio.gather(claim_next("w1", current), claim_next("w2", current))
    claimed = [lease for lease in leases if lease is not None]
    assert len(claimed) == 1
    lease = claimed[0]
    assert lease.run_id == run_id
    assert lease.epoch == 1
    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert run["state"] == "RUNNING"

    await _expire_lease(lease.trial_id, current - 1)
    reaped = await reap_expired(current)
    assert reaped == 1
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert trials[0]["state"] == "READY"
    assert trials[0]["epoch"] == 1

    second = await claim_next("w2", current)
    assert second is not None and second.epoch == 2

    late = TrialOutcome(
        state="DONE",
        verdict="PASS",
        reason=None,
        result=minimal_result(),
    )
    assert await commit_trial(lease, late, now_ms()) is False
    detail = (await client.get(f"/api/v1/trials/{lease.trial_id}")).json()
    assert detail["trial"]["state"] == "RUNNING"
    assert detail["trial"]["epoch"] == 2

    fresh = TrialOutcome(
        state="DONE",
        verdict="UNKNOWN",
        reason="MISSING_FACT",
        result=minimal_result(),
    )
    assert await commit_trial(second, fresh, now_ms()) is True
    detail = (await client.get(f"/api/v1/trials/{lease.trial_id}")).json()
    assert detail["trial"]["state"] == "DONE"
    assert detail["trial"]["verdict"] == "UNKNOWN"
    assert detail["trial"]["reason"] == "MISSING_FACT"
    assert [a["epoch"] for a in detail["attempts"]] == [1, 2]
    assert detail["attempts"][0]["state"] == "EXPIRED"
    assert detail["attempts"][1]["state"] == "COMPLETED"


async def test_dispatched_expiry_never_reruns_and_undispatched_retries_once(
    client: AsyncClient,
) -> None:
    await _single_trial_run(client, "worker-dispatch-01")
    current = now_ms()
    lease = await claim_next("w1", current)
    assert lease is not None
    assert await mark_dispatched(lease, current) is True
    assert await mark_dispatched(lease, current) is False

    await _expire_lease(lease.trial_id, current - 1)
    await reap_expired(current)
    detail = (await client.get(f"/api/v1/trials/{lease.trial_id}")).json()
    assert detail["trial"]["state"] == "DONE"
    assert detail["trial"]["verdict"] == "UNKNOWN"
    assert detail["trial"]["reason"] == "EFFECT_UNKNOWN"
    assert detail["attempts"][0]["state"] == "EXPIRED"
    assert await claim_next("w1", current) is None

    # A second run where both attempts expire before dispatch -> START_FAILED.
    other_run = await client.post(
        "/api/v1/runs",
        json={
            "target": {"id": "checkout", "rev": 1},
            "suite": {"id": "approval", "rev": 1},
            "scope": "selected",
            "selection": [{"case_id": "approval", "row_id": "low"}],
            "mode": "live",
            "repeats": 1,
        },
        headers={"Idempotency-Key": "worker-dispatch-02"},
    )
    assert other_run.status_code == 202
    other_id = other_run.json()["id"]
    first = await claim_next("w1", current)
    assert first is not None and first.run_id == other_id
    await _expire_lease(first.trial_id, current - 1)
    await reap_expired(current)
    second = await claim_next("w1", current)
    assert second is not None and second.epoch == 2
    await _expire_lease(second.trial_id, current - 1)
    await reap_expired(current)
    other_detail = (await client.get(f"/api/v1/trials/{first.trial_id}")).json()
    assert other_detail["trial"]["state"] == "DONE"
    assert other_detail["trial"]["reason"] == "START_FAILED"
    assert await claim_next("w1", current) is None


async def test_cancel_running_and_ready_trials_e10(client: AsyncClient) -> None:
    await _seed_target_and_suite(client)
    cancel_body = fixture("approval-run")
    cancel_body["target"]["rev"] = 1
    created = await client.post(
        "/api/v1/runs",
        json=cancel_body,
        headers={"Idempotency-Key": "worker-cancel-01"},
    )
    assert created.status_code == 202
    run_id = created.json()["id"]
    lease = await claim_next("w1", now_ms())
    assert lease is not None and lease.run_id == run_id

    cancelled = await client.post(f"/api/v1/runs/{run_id}/cancel")
    assert cancelled.status_code == 200
    assert cancelled.json()["state"] == "CANCELLING"

    # Dispatch is refused once cancelling.
    assert await mark_dispatched(lease, now_ms()) is False

    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    states = {t["id"]: t["state"] for t in trials}
    assert states[lease.trial_id] == "RUNNING"
    assert sum(1 for state in states.values() if state == "CANCELLED") == 2

    await release_undispatched(lease, now_ms(), "CANCELLED")
    assert await finalize_run(run_id, now_ms()) is True
    detail = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert detail["state"] == "CANCELLED"
    assert detail["settled"] == 3
    assert detail["ended_ms"] is not None

    summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    assert summary["totals"]["planned"] == 3
    assert summary["totals"]["passed"] == 0
    assert summary["totals"]["unknown"] == 3
    assert summary["decision"] == "INCOMPLETE"

    repeat = await client.post(f"/api/v1/runs/{run_id}/cancel")
    assert repeat.status_code == 200
    assert repeat.json()["state"] == "CANCELLED"
    assert repeat.json()["ended_ms"] == detail["ended_ms"]


async def test_report_barriers_and_immutability(client: AsyncClient) -> None:
    run_id = await _single_trial_run(client, "worker-report-01")
    assert await finalize_run(run_id, now_ms()) is False

    async with async_session_factory() as session:
        with pytest.raises((IntegrityError, DBAPIError)):
            async with session.begin():
                await session.execute(
                    text(
                        """
                        INSERT INTO reports(run_id, summary, test_md, analysis_md, created_ms)
                        VALUES (:run_id, '{}'::jsonb, 't', 'a', 1)
                        """
                    ),
                    {"run_id": run_id},
                )
        with pytest.raises((IntegrityError, DBAPIError)):
            async with session.begin():
                await session.execute(
                    text("UPDATE runs SET state = 'FINISHED', ended_ms = 1 WHERE id = :id"),
                    {"id": run_id},
                )

    await drain_run(run_id)
    detail = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert detail["state"] == "FINISHED"
    assert await finalize_run(run_id, now_ms()) is False
    reports = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    assert reports["decision"] == "CLEAR"

    async with async_session_factory() as session:
        with pytest.raises((IntegrityError, DBAPIError)):
            async with session.begin():
                await session.execute(
                    text("UPDATE reports SET analysis_md = 'changed' WHERE run_id = :id"),
                    {"id": run_id},
                )
        with pytest.raises((IntegrityError, DBAPIError)):
            async with session.begin():
                await session.execute(
                    text("DELETE FROM reports WHERE run_id = :id"), {"id": run_id}
                )


def test_stage_child_file_rejects_unsafe_paths_and_redacts(tmp_path: Path) -> None:
    work_dir = tmp_path / "trial"
    files_dir = work_dir / "files"
    files_dir.mkdir(parents=True)
    payload = {"password": "hunter2", "nested": {"token": "abc"}, "ok": 1}
    (files_dir / "receipt.json").write_text(json.dumps(payload), encoding="utf-8")

    artifact, body, trace = _stage_child_file(
        work_dir,
        {"name": "receipt.json", "media_type": "application/json"},
        run_id="run_x",
        trial_id="tr_x",
        epoch=1,
        step_id="apply",
    )
    assert trace["name"] == "receipt.json"
    assert b"hunter2" not in body
    assert b"***" in body
    assert artifact.sha256 == hashlib.sha256(body).hexdigest()
    assert artifact.object_key == f"artifacts/run_x/tr_x/1/{artifact.id}"

    with pytest.raises(ProtocolError):
        _stage_child_file(
            work_dir,
            {"name": "../escape.json", "media_type": "application/json"},
            run_id="run_x",
            trial_id="tr_x",
            epoch=1,
            step_id="apply",
        )
    with pytest.raises(ProtocolError):
        _stage_child_file(
            work_dir,
            {"name": "/etc/passwd", "media_type": "text/plain"},
            run_id="run_x",
            trial_id="tr_x",
            epoch=1,
            step_id="apply",
        )
    with pytest.raises(ProtocolError):
        _stage_child_file(
            work_dir,
            {"name": "receipt.json", "media_type": "application/x-unknown"},
            run_id="run_x",
            trial_id="tr_x",
            epoch=1,
            step_id="apply",
        )
    link = files_dir / "link.json"
    link.symlink_to(files_dir / "receipt.json")
    with pytest.raises(ProtocolError):
        _stage_child_file(
            work_dir,
            {"name": "link.json", "media_type": "application/json"},
            run_id="run_x",
            trial_id="tr_x",
            epoch=1,
            step_id="apply",
        )
