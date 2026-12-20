from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from test_lens.api import api_router
from test_lens.api.common import register_exception_handlers
from test_lens.config import settings
from test_lens.log import setup_logging
from test_lens.shared import storage
from test_lens.shared.task_broker import broker
from test_lens.tasks import broker as _tasks_broker  # noqa: F401 - registers task handlers

setup_logging()


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
    await storage.ensure_bucket()
    # 先声明消费组，保证 worker 晚于 API 启动时也不会漏掉已入队的消息
    await broker.startup()
    try:
        yield
    finally:
        await broker.shutdown()


app = FastAPI(
    title="团队测试与测评 API",
    version="2.0.0",
    servers=[{"url": "/"}],
    lifespan=lifespan,
)
register_exception_handlers(app)

app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.cors_origin_list,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
app.include_router(api_router, prefix="/api")
