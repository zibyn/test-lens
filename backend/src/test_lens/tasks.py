import logging
import os
import sys
from pathlib import Path

from taskiq import TaskiqEvents, TaskiqState

from test_lens.execution.worker import (
    drain_run,
    start_supervisor,
    stop_supervisor,
    supervisor_running,
    wake_supervisor,
)
from test_lens.shared import storage
from test_lens.shared.task_broker import broker

logger = logging.getLogger(__name__)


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


@broker.task
async def execute_exploration(request_id: str) -> None:
    """Wake-up hint for hosted exploration; durable leases remain authoritative."""
    if supervisor_running():
        wake_supervisor()
        return
    from test_lens.exploration.runner import drain_exploration

    await drain_exploration(request_id)


@broker.task
async def execute_suite_suggestion(request_id: str) -> None:
    """Wake-up hint for AI case suggestions; durable leases remain authoritative."""
    if supervisor_running():
        wake_supervisor()
        return
    from test_lens.suites.suggestion_service import drain_suite_suggestions

    await drain_suite_suggestions(request_id)
