"""Authorized-target checks shared by exploration start, worker dispatch and actions."""

from __future__ import annotations

from sqlalchemy import select

from test_lens.config import settings
from test_lens.exploration.schemas import canonical_http_url, http_url_origin
from test_lens.identity.models import UserModel
from test_lens.identity.principal import Principal
from test_lens.identity.targets import (
    TargetConfig,
    TargetConfigError,
    parse_targets,
    select_target,
)
from test_lens.shared.db import async_session_factory


class ExplorationAccessError(Exception):
    def __init__(self, code: str, message: str, status_code: int = 403) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = status_code


async def authorize_execution_target(
    owner_user_id: str | None,
    *,
    url: str,
    authorized_origins: list[str],
    target_id: str | None,
) -> TargetConfig:
    """Resolve and authorize the site for an exploration owner.

    Called before start, before dispatch and again before every automatic action
    so revoked accounts, removed targets and reduced scopes stop execution.
    """
    if not owner_user_id:
        raise ExplorationAccessError("USER_DISABLED", "探索发起账号不存在或已禁用", 403)
    async with async_session_factory() as session:
        user = await session.scalar(select(UserModel).where(UserModel.id == owner_user_id))
    if user is None or user.disabled:
        raise ExplorationAccessError("USER_DISABLED", "探索发起账号不存在或已禁用", 403)
    try:
        targets = parse_targets(settings.browser_targets)
    except TargetConfigError as exc:
        raise ExplorationAccessError("CONFIGURATION_ERROR", "站点配置无效", 503) from exc
    if not targets:
        raise ExplorationAccessError("TARGET_NOT_CONFIGURED", "未配置授权站点", 422)
    principal = Principal(user_id=owner_user_id, username="", kind="worker")
    try:
        target = select_target(
            principal,
            targets,
            url=canonical_http_url(url),
            authorized_origins=authorized_origins,
            target_id=target_id,
        )
    except PermissionError as exc:
        raise ExplorationAccessError("TARGET_NOT_AUTHORIZED", "无权访问该站点", 403) from exc
    if target is None:
        raise ExplorationAccessError("TARGET_NOT_CONFIGURED", "探索请求关联的站点未配置", 422)
    if http_url_origin(url) != http_url_origin(target.entry_url):
        raise ExplorationAccessError(
            "TARGET_URL_INVALID", "探索网址必须位于所选站点的入口来源内", 422
        )
    return target
