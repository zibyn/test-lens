import asyncio

import pytest
from httpx import AsyncClient
from taskiq.receiver import Receiver

from test_lens import storage
from test_lens.api import runs as runs_api
from test_lens.tasks import broker, process_run


async def test_create_run_returns_pending_and_is_listed(client: AsyncClient) -> None:
    res = await client.post("/api/runs", json={"name": "  demo eval  "})

    assert res.status_code == 201
    run = res.json()
    assert run["name"] == "demo eval"
    assert run["status"] == "pending"
    assert run["report_key"] is None

    listed = (await client.get("/api/runs")).json()
    assert [item["id"] for item in listed] == [run["id"]]


async def test_create_run_rejects_blank_name(client: AsyncClient) -> None:
    res = await client.post("/api/runs", json={"name": "   "})

    assert res.status_code == 422


async def test_create_run_rejects_control_characters(client: AsyncClient) -> None:
    res = await client.post("/api/runs", json={"name": "a\x00b"})

    assert res.status_code == 422


async def test_create_run_marks_failed_when_enqueue_fails(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    class BrokenTask:
        async def kiq(self, run_id: str) -> None:
            raise RuntimeError("redis down")

    monkeypatch.setattr(runs_api, "execute_run", BrokenTask())
    res = await client.post("/api/runs", json={"name": "demo eval"})

    assert res.status_code == 503
    listed = (await client.get("/api/runs")).json()
    assert len(listed) == 1
    assert listed[0]["status"] == "failed"
    assert "任务入队失败" in listed[0]["error"]
    assert listed[0]["finished_at"] is not None


async def test_get_missing_run_returns_404(client: AsyncClient) -> None:
    res = await client.get("/api/runs/00000000-0000-0000-0000-000000000000")

    assert res.status_code == 404


async def test_report_is_unavailable_before_run_finishes(client: AsyncClient) -> None:
    run = (await client.post("/api/runs", json={"name": "demo eval"})).json()

    res = await client.get(f"/api/runs/{run['id']}/report", follow_redirects=False)

    assert res.status_code == 404


async def test_process_run_writes_report_to_storage(client: AsyncClient) -> None:
    run = (await client.post("/api/runs", json={"name": "demo eval"})).json()

    await process_run(run["id"])

    detail = (await client.get(f"/api/runs/{run['id']}")).json()
    assert detail["status"] == "succeeded"
    assert detail["error"] is None
    assert detail["report_key"] == f"runs/{run['id']}/report.json"
    assert detail["started_at"] is not None
    assert detail["finished_at"] is not None

    redirect = await client.get(f"/api/runs/{run['id']}/report", follow_redirects=False)
    assert redirect.status_code == 307
    async with AsyncClient() as http:
        report = await http.get(redirect.headers["location"])
    assert report.status_code == 200
    assert report.json()["run_id"] == run["id"]
    assert report.json()["name"] == "demo eval"


async def test_process_run_marks_failed_when_storage_fails(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    run = (await client.post("/api/runs", json={"name": "demo eval"})).json()

    async def broken_put(key: str, data: object) -> None:
        raise RuntimeError("rustfs unreachable")

    monkeypatch.setattr(storage, "put_json", broken_put)
    await process_run(run["id"])

    detail = (await client.get(f"/api/runs/{run['id']}")).json()
    assert detail["status"] == "failed"
    assert detail["error"] == "rustfs unreachable"
    assert detail["report_key"] is None
    assert detail["finished_at"] is not None


async def test_process_run_skips_already_finished_run(client: AsyncClient) -> None:
    run = (await client.post("/api/runs", json={"name": "demo eval"})).json()
    await process_run(run["id"])
    first = (await client.get(f"/api/runs/{run['id']}")).json()

    await process_run(run["id"])

    second = (await client.get(f"/api/runs/{run['id']}")).json()
    assert second["status"] == "succeeded"
    assert second["started_at"] == first["started_at"]
    assert second["finished_at"] == first["finished_at"]


async def test_queued_run_is_consumed_from_redis_stream(client: AsyncClient) -> None:
    run = (await client.post("/api/runs", json={"name": "queued eval"})).json()

    receiver = Receiver(broker=broker, max_tasks_to_execute=1)
    await receiver.listen(asyncio.Event())

    detail = (await client.get(f"/api/runs/{run['id']}")).json()
    assert detail["status"] == "succeeded"
    assert detail["report_key"] == f"runs/{run['id']}/report.json"
