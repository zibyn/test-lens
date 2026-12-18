import logging
import os
import sys
from pathlib import Path

from taskiq import TaskiqEvents, TaskiqState
from taskiq_redis import RedisStreamBroker

from test_lens import storage
from test_lens.config import settings
from test_lens.worker import (
    drain_run,
    start_supervisor,
    stop_supervisor,
    supervisor_running,
    wake_supervisor,
)

logger = logging.getLogger(__name__)

# 显式设置消费语义：消息进入 stream 后最多保留 10000 条；未确认消息 30 分钟后可被重投
# （shortcut: 单个任务超过 30 分钟会被其他 worker 重投，接入长耗时评测时调大 idle_timeout）；
# 认领锁 30 秒自动过期，避免 worker 崩溃后锁永久残留。
broker = RedisStreamBroker(
    url=settings.redis_url,
    maxlen=10_000,
    idle_timeout=30 * 60 * 1000,
    unacknowledged_lock_timeout=30,
)


def _should_start_supervisor() -> bool:
    if os.environ.get("TEST_LENS_WORKER_LOOP") == "1":
        return True
    argv = sys.argv
    if not argv:
        return False
    program = Path(argv[0]).name
    return "taskiq" in program and "worker" in argv[1:]


@broker.on_event(TaskiqEvents.WORKER_STARTUP)
async def _worker_startup(state: TaskiqState) -> None:
    if not _should_start_supervisor():
        return
    await storage.ensure_bucket()
    start_supervisor()
    logger.info("worker supervisor started")


@broker.on_event(TaskiqEvents.WORKER_SHUTDOWN)
async def _worker_shutdown(state: TaskiqState) -> None:
    await stop_supervisor()


@broker.task
async def execute_run(run_id: str) -> None:
    """Wake-up hint. The durable lease loop in the worker is the source of truth."""
    if supervisor_running():
        wake_supervisor()
        return
    await drain_run(run_id)
