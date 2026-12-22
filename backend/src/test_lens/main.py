from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from test_lens.api import api_router
from test_lens.api.common import register_exception_handlers
from test_lens.config import settings
from test_lens.identity import service as identity_service
from test_lens.identity.targets import TargetConfigError, parse_targets
from test_lens.log import setup_logging
from test_lens.shared import storage
from test_lens.shared.task_broker import broker
from test_lens.tasks import broker as _tasks_broker  # noqa: F401 - registers task handlers

setup_logging()


def validate_runtime_configuration() -> None:
    if not settings.hosted_browser_enabled:
        return
    if settings.test_lens_isolated_test_mode:
        raise RuntimeError("启用服务端浏览器时必须启用身份校验")
    try:
        targets = parse_targets(settings.browser_targets)
    except TargetConfigError as exc:
        raise RuntimeError("启用服务端浏览器时必须配置有效的授权站点") from exc
    if not targets:
        raise RuntimeError("启用服务端浏览器时必须配置授权站点")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncGenerator[None]:
    validate_runtime_configuration()
    if settings.test_lens_isolated_test_mode:
        await identity_service.ensure_isolated_user()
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
