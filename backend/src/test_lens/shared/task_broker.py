"""Redis Streams broker used only as a wake-up hint for the worker loop."""

from __future__ import annotations

from taskiq_redis import RedisStreamBroker

from test_lens.config import settings

# 消息进入 stream 后最多保留 10000 条；未确认消息 30 分钟后可被重投；
# 认领锁 30 秒自动过期，避免 worker 崩溃后锁永久残留。
broker = RedisStreamBroker(
    url=settings.redis_url,
    maxlen=10_000,
    idle_timeout=30 * 60 * 1000,
    unacknowledged_lock_timeout=30,
)
