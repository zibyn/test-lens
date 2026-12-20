"""Worker liveness heartbeat in Redis."""

from __future__ import annotations

from redis.asyncio import Redis

from test_lens.config import settings
from test_lens.shared.clock import now_ms

HEARTBEAT_KEY = "test-lens:worker:heartbeat"


async def heartbeat() -> None:
    client = Redis.from_url(settings.redis_url)
    try:
        await client.set(
            HEARTBEAT_KEY,
            str(now_ms()),
            ex=max(60, settings.worker_heartbeat_timeout_ms // 1000 * 3),
        )
    finally:
        await client.aclose()


async def worker_online(now_ms_value: int | None = None) -> bool:
    current = now_ms_value if now_ms_value is not None else now_ms()
    client = Redis.from_url(settings.redis_url)
    try:
        raw = await client.get(HEARTBEAT_KEY)
    except Exception:  # noqa: BLE001
        return False
    finally:
        await client.aclose()
    if raw is None:
        return False
    try:
        stamp = int(raw)
    except TypeError, ValueError:
        return False
    return current - stamp <= settings.worker_heartbeat_timeout_ms
