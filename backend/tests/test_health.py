import pytest
from httpx import AsyncClient

from test_lens.shared import storage


async def test_health_reports_all_dependencies_ok(client: AsyncClient) -> None:
    res = await client.get("/api/health")

    assert res.status_code == 200
    assert res.json() == {
        "status": "ok",
        "checks": {
            "database": {"ok": True, "detail": None},
            "redis": {"ok": True, "detail": None},
            "storage": {"ok": True, "detail": None},
        },
    }


async def test_health_reports_degraded_when_storage_check_fails(
    client: AsyncClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def broken_check() -> None:
        raise RuntimeError("storage down")

    monkeypatch.setattr(storage, "check", broken_check)
    res = await client.get("/api/health")

    assert res.status_code == 503
    body = res.json()
    assert body["status"] == "degraded"
    assert body["checks"]["storage"] == {"ok": False, "detail": "storage down"}
    assert body["checks"]["database"]["ok"] is True
    assert body["checks"]["redis"]["ok"] is True


async def test_storage_check_fails_when_bucket_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(storage, "_bucket_exists", lambda: False)

    with pytest.raises(RuntimeError, match="不存在"):
        await storage.check()
