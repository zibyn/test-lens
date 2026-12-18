import logging
import uuid
from datetime import UTC, datetime

from taskiq_redis import RedisStreamBroker

from test_lens import storage
from test_lens.config import settings
from test_lens.db import async_session_factory
from test_lens.models import Run, RunStatus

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


async def _mark_failed(run_id: uuid.UUID, error: str) -> None:
    async with async_session_factory() as session:
        run = await session.get(Run, run_id)
        if run is None:
            return
        run.status = RunStatus.failed
        run.error = error
        run.finished_at = datetime.now(UTC)
        await session.commit()


async def process_run(run_id: str) -> None:
    """执行一次评测运行，并把报告写入对象存储。

    目前是演示逻辑：写一份占位报告证明 队列 → DB → RustFS 链路可用。
    接入真实评测时替换中间的报告生成部分即可。
    """
    uid = uuid.UUID(run_id)
    async with async_session_factory() as session:
        run = await session.get(Run, uid)
        if run is None:
            logger.warning("run %s not found, skip", run_id)
            return
        if run.status in (RunStatus.succeeded, RunStatus.failed):
            logger.info("run %s already %s, skip", run_id, run.status)
            return

        run.status = RunStatus.running
        run.started_at = datetime.now(UTC)
        try:
            await session.commit()
            await storage.ensure_bucket()
            report = {
                "run_id": str(run.id),
                "name": run.name,
                "generated_at": datetime.now(UTC).isoformat(),
                "message": "演示评测已完成：请在此处接入真实评测逻辑",
            }
            key = f"runs/{run.id}/report.json"
            await storage.put_json(key, report)
            run.status = RunStatus.succeeded
            run.report_key = key
            run.summary = {"message": report["message"]}
            run.finished_at = datetime.now(UTC)
            await session.commit()
        except Exception as exc:
            logger.exception("run %s failed", run_id)
            await session.rollback()
            try:
                await _mark_failed(uid, str(exc) or exc.__class__.__name__)
            except Exception:
                logger.exception("failed to mark run %s as failed", run_id)


@broker.task
async def execute_run(run_id: str) -> None:
    await process_run(run_id)
