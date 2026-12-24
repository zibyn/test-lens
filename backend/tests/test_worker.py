import asyncio
import hashlib
import json
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest
from conftest import (
    create_build,
    create_environment,
    create_system,
    fixture,
    save_suite,
)
from httpx import AsyncClient
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.evaluation.results import minimal_result
from test_lens.execution.scheduler import (
    TrialOutcome,
    claim_next,
    commit_trial,
    mark_dispatched,
    reap_expired,
    release_undispatched,
)
from test_lens.execution.service import seal_run
from test_lens.execution.worker import _LiveRunner, _stage_child_file, drain_run
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, engine
from test_lens.shared.errors import ProtocolError


async def _seed(client: AsyncClient) -> dict:
    await create_system(client, "test-lens")
    build = await create_build(client, "test-lens", "v1")
    await create_environment(client, "sandbox")
    await save_suite(client, "metadata", fixture("build-suite"))
    return build


def _single_trial_payload(build_id: str) -> dict:
    return {
        "system_id": "test-lens",
        "build_id": build_id,
        "environment_id": "sandbox",
        "suite": {"id": "metadata", "version": 1},
        "repeats": 1,
        "selection": {
            "kind": "selected",
            "pairs": [{"case_id": "metadata", "row_id": "system_id"}],
        },
    }


async def _single_trial_run(client: AsyncClient, key: str) -> str:
    build = await _seed(client)
    res = await client.post(
        "/api/v1/runs",
        json=_single_trial_payload(build["id"]),
        headers={"Idempotency-Key": key},
    )
    assert res.status_code == 202, res.text
    return res.json()["id"]


async def _expire_lease(trial_id: str, value: int) -> None:
    async with async_session_factory() as session:
        async with session.begin():
            await session.execute(
                text("UPDATE trials SET lease_until_ms = :until WHERE id = :id"),
                {"until": value, "id": trial_id},
            )


async def test_oversized_build_field_finishes_as_unknown(client: AsyncClient) -> None:
    await _seed(client)
    build = await create_build(client, "test-lens", "long-field", "a" * 65_536)
    payload = _single_trial_payload(build["id"])
    payload["selection"]["pairs"][0]["row_id"] = "commit"
    response = await client.post(
        "/api/v1/runs", json=payload, headers={"Idempotency-Key": "large-commit"}
    )
    assert response.status_code == 202
    run_id = response.json()["id"]
    await drain_run(run_id)
    [trial] = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert (trial["state"], trial["verdict"], trial["reason"]) == (
        "DONE",
        "UNKNOWN",
        "PROTOCOL_ERROR",
    )
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "INCOMPLETE"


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

    # Retrying the same trial adds an attempt, not a planned sample.
    run = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert (run["expected"], run["settled"]) == (1, 1)
    trials = (await client.get(f"/api/v1/runs/{run_id}/trials")).json()["items"]
    assert len(trials) == 1
    assert await seal_run(run_id, now_ms()) is True
    summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    assert summary["totals"]["planned"] == 1
    assert summary["totals"]["unknown"] == 1
    assert summary["totals"]["passed"] == 0


async def test_dispatched_expiry_never_reruns_and_undispatched_retries_once(
    client: AsyncClient,
) -> None:
    build = await _seed(client)
    res = await client.post(
        "/api/v1/runs",
        json=_single_trial_payload(build["id"]),
        headers={"Idempotency-Key": "worker-dispatch-01"},
    )
    assert res.status_code == 202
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
        json=_single_trial_payload(build["id"]),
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
    build = await _seed(client)
    cancel_body = {
        "system_id": "test-lens",
        "build_id": build["id"],
        "environment_id": "sandbox",
        "suite": {"id": "metadata", "version": 1},
        "repeats": 1,
        "selection": {"kind": "all"},
    }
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
    assert await seal_run(run_id, now_ms()) is True
    detail = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert detail["state"] == "CANCELLED"
    assert detail["settled"] == 3
    assert detail["ended_ms"] is not None
    report = await client.get(f"/api/v1/runs/{run_id}/reports/test")
    assert "运行状态：已取消（`CANCELLED`）" in report.text

    summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    assert summary["totals"]["planned"] == 3
    assert summary["totals"]["passed"] == 0
    assert summary["totals"]["unknown"] == 3
    assert summary["unknown_checks"] == 0
    listed = {run["id"]: run for run in (await client.get("/api/v1/runs")).json()["items"]}
    assert listed[run_id]["outcome"]["unknown"] == 3
    assert listed[run_id]["outcome"]["unknown_checks"] == 0
    cancelled_trial = next(trial for trial in trials if trial["state"] == "CANCELLED")
    cancelled_detail = (await client.get(f"/api/v1/trials/{cancelled_trial['id']}")).json()
    assert cancelled_detail["trial"]["reason"] == "CANCELLED"
    assert cancelled_detail["result"]["checks"] == []
    assert cancelled_detail["unknown_checks"] == 0
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "INCOMPLETE"

    repeat = await client.post(f"/api/v1/runs/{run_id}/cancel")
    assert repeat.status_code == 200
    assert repeat.json()["state"] == "CANCELLED"
    assert repeat.json()["ended_ms"] == detail["ended_ms"]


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


async def test_background_seal_failure_keeps_results_and_recovers(
    client: AsyncClient,
) -> None:
    run_id = await _single_trial_run(client, "worker-seal-fail-01")
    lease = await claim_next("w1", now_ms())
    assert lease is not None and lease.run_id == run_id
    outcome = TrialOutcome(
        state="DONE",
        verdict="PASS",
        reason=None,
        result=minimal_result(),
    )
    assert await commit_trial(lease, outcome, now_ms()) is True

    async with _reject_report_inserts():
        assert await seal_run(run_id, now_ms()) is False
        async with async_session_factory() as session:
            run_row = (
                await session.execute(
                    text("SELECT state, ended_ms FROM runs WHERE id = :id"),
                    {"id": run_id},
                )
            ).one()
            trial_rows = (
                await session.execute(
                    text("SELECT state FROM trials WHERE run_id = :id"),
                    {"id": run_id},
                )
            ).all()
            verdicts = (
                await session.execute(
                    text(
                        """
                        SELECT r.verdict FROM trial_results r
                        JOIN trials t ON t.id = r.trial_id
                        WHERE t.run_id = :id
                        """
                    ),
                    {"id": run_id},
                )
            ).all()
            reports = await session.scalar(
                text("SELECT count(*) FROM reports WHERE run_id = :id"), {"id": run_id}
            )
            summaries = await session.scalar(
                text("SELECT count(*) FROM summaries WHERE run_id = :id"), {"id": run_id}
            )
        assert run_row.state == "RUNNING" and run_row.ended_ms is None
        assert [row.state for row in trial_rows] == ["DONE"]
        assert [row.verdict for row in verdicts] == ["PASS"]
        assert reports == 0 and summaries == 0

    assert await seal_run(run_id, now_ms()) is True
    detail = (await client.get(f"/api/v1/runs/{run_id}")).json()
    assert detail["state"] == "FINISHED"
    assert detail["ended_ms"] is not None
    assert (await client.get(f"/api/v1/runs/{run_id}/reports/test")).status_code == 200
    summary = (await client.get(f"/api/v1/runs/{run_id}/summary")).json()
    assert summary["totals"]["planned"] == 1
    assert summary["totals"]["passed"] == 1
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "CLEAR"
    assert await seal_run(run_id, now_ms()) is False
    async with async_session_factory() as session:
        assert (
            await session.scalar(
                text("SELECT count(*) FROM reports WHERE run_id = :id"), {"id": run_id}
            )
            == 1
        )
        assert (
            await session.scalar(
                text("SELECT count(*) FROM summaries WHERE run_id = :id"), {"id": run_id}
            )
            == 1
        )


async def test_report_barriers_and_immutability(client: AsyncClient) -> None:
    run_id = await _single_trial_run(client, "worker-report-01")
    assert await seal_run(run_id, now_ms()) is False

    async with async_session_factory() as session:
        with pytest.raises((IntegrityError, DBAPIError)):
            async with session.begin():
                await session.execute(
                    text(
                        """
                        INSERT INTO reports(run_id, gate_decision, test_md, analysis_md, created_ms)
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
    assert await seal_run(run_id, now_ms()) is False
    gate = (await client.get(f"/api/v1/runs/{run_id}/gate-decision")).json()
    assert gate["decision"] == "CLEAR"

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
        with pytest.raises((IntegrityError, DBAPIError)):
            async with session.begin():
                await session.execute(
                    text(
                        """
                        UPDATE trial_results SET verdict = 'PASS'
                        WHERE trial_id IN (SELECT id FROM trials WHERE run_id = :id)
                        """
                    ),
                    {"id": run_id},
                )
        with pytest.raises((IntegrityError, DBAPIError)):
            async with session.begin():
                await session.execute(
                    text("UPDATE summaries SET metric_version = 'v9' WHERE run_id = :id"),
                    {"id": run_id},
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
        step_id="read",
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
            step_id="read",
        )
    with pytest.raises(ProtocolError):
        _stage_child_file(
            work_dir,
            {"name": "/etc/passwd", "media_type": "text/plain"},
            run_id="run_x",
            trial_id="tr_x",
            epoch=1,
            step_id="read",
        )
    with pytest.raises(ProtocolError):
        _stage_child_file(
            work_dir,
            {"name": "receipt.json", "media_type": "application/x-unknown"},
            run_id="run_x",
            trial_id="tr_x",
            epoch=1,
            step_id="read",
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
            step_id="read",
        )


async def test_resumed_message_accepts_large_media_nested_in_step_result() -> None:
    runner = _LiveRunner.__new__(_LiveRunner)
    runner.lease = cast(Any, SimpleNamespace(trial_id="tr_x", epoch=1))
    runner.last_in_seq = 3

    async def read_resumed() -> bytes:
        payload = {
            "trial_id": "tr_x",
            "epoch": 1,
            "seq": 4,
            "type": "RESUMED",
            "payload": {
                "ok": True,
                "step_result": {
                    "step_id": "read",
                    "status": "OK",
                    "media": [{"status": "AVAILABLE", "data_base64": "x" * 90_000}],
                },
            },
        }
        return (json.dumps(payload) + "\n").encode("utf-8")

    runner._read_line = lambda *_args, **_kwargs: read_resumed()
    resumed = await runner._read_message("RESUMED", 1.0, cancel_grace=False)
    assert resumed["ok"] is True
    assert resumed["step_result"]["status"] == "OK"

    async def read_oversized() -> bytes:
        payload = {
            "trial_id": "tr_x",
            "epoch": 1,
            "seq": 4,
            "type": "RESUMED",
            "payload": {"ok": True, "text": "x" * 90_000},
        }
        return (json.dumps(payload) + "\n").encode("utf-8")

    runner._read_line = lambda *_args, **_kwargs: read_oversized()
    with pytest.raises(ProtocolError):
        await runner._read_message("RESUMED", 1.0, cancel_grace=False)
