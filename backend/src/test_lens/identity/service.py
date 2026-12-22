"""Account administration, password verification and revocable sessions."""

from __future__ import annotations

import asyncio
import hashlib
import re
import secrets

from pwdlib import PasswordHash
from redis.asyncio import Redis
from sqlalchemy import select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError

from test_lens.config import settings
from test_lens.identity.models import SessionModel, UserModel
from test_lens.identity.principal import ISOLATED_USER_ID, Principal
from test_lens.identity.schemas import BrowserTarget, BrowserTargetList
from test_lens.identity.targets import (
    TargetConfig,
    TargetConfigError,
    parse_targets,
    require_target_access,
    select_target,
)
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.errors import ApiError
from test_lens.shared.ids import new_id
from test_lens.shared.schemas import ID_PATTERN

HASHER = PasswordHash.recommended()
_DUMMY_HASH = HASHER.hash("test-lens-placeholder-password")
_USERNAME_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")


def hash_password(password: str) -> str:
    return HASHER.hash(password)


def verify_password(password: str, password_hash: str) -> bool:
    try:
        return HASHER.verify(password, password_hash)
    except Exception:
        return False


def _token_hash(raw: str) -> str:
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()


def _validate_new_password(password: str) -> None:
    if not password:
        raise ValueError("密码不能为空")


def _validate_username(username: str) -> str:
    trimmed = username.strip()
    if not _USERNAME_PATTERN.fullmatch(trimmed):
        raise ValueError("用户名需以字母或数字开头，仅包含字母、数字、下划线、点或短横线")
    return trimmed


async def create_user(username: str, password: str, user_id: str | None = None) -> UserModel:
    name = _validate_username(username)
    _validate_new_password(password)
    if user_id is None:
        user_id = new_id("usr")
    elif not re.fullmatch(ID_PATTERN, user_id):
        raise ValueError("用户 ID 格式无效")
    row = UserModel(
        id=user_id,
        username=name,
        password_hash=hash_password(password),
        disabled=False,
        created_ms=now_ms(),
    )
    try:
        async with async_session_factory() as session:
            async with session.begin():
                session.add(row)
    except IntegrityError as exc:
        raise ValueError("用户名或用户 ID 已存在") from exc
    return row


async def _get_user(session, username: str) -> UserModel | None:
    return await session.scalar(select(UserModel).where(UserModel.username == username))


async def set_user_disabled(username: str, disabled: bool = True) -> UserModel:
    name = username.strip()
    async with async_session_factory() as session:
        async with session.begin():
            user = await _get_user(session, name)
            if user is None:
                raise ValueError("用户不存在")
            user.disabled = disabled
            if disabled:
                await session.execute(
                    update(SessionModel)
                    .where(SessionModel.user_id == user.id, SessionModel.revoked_ms.is_(None))
                    .values(revoked_ms=now_ms())
                )
            await session.flush()
            return user


async def user_by_username(username: str) -> UserModel:
    name = username.strip()
    async with async_session_factory() as session:
        user = await _get_user(session, name)
    if user is None:
        raise ValueError("用户不存在")
    return user


async def issue_cli_token(username: str) -> tuple[UserModel, str]:
    user = await user_by_username(username)
    if user.disabled:
        raise ValueError("账号已禁用")
    raw, _csrf, _expires = await create_session(user.id, "cli")
    return user, raw


async def reset_password(username: str, password: str) -> UserModel:
    name = username.strip()
    _validate_new_password(password)
    async with async_session_factory() as session:
        async with session.begin():
            user = await _get_user(session, name)
            if user is None:
                raise ValueError("用户不存在")
            user.password_hash = hash_password(password)
            await session.execute(
                update(SessionModel)
                .where(SessionModel.user_id == user.id, SessionModel.revoked_ms.is_(None))
                .values(revoked_ms=now_ms())
            )
            await session.flush()
            return user


async def ensure_isolated_user() -> None:
    statement = (
        insert(UserModel)
        .values(
            id=ISOLATED_USER_ID,
            username="isolated",
            password_hash="!",
            disabled=False,
            created_ms=now_ms(),
        )
        .on_conflict_do_nothing(index_elements=["id"])
    )
    async with async_session_factory() as session:
        async with session.begin():
            await session.execute(statement)


def _failure_key(username: str) -> str:
    digest = hashlib.sha256(username.encode("utf-8")).hexdigest()
    return f"test-lens:login-fail:{digest}"


async def _failure_count(username: str) -> int:
    redis = Redis.from_url(settings.redis_url)
    try:
        value = await redis.get(_failure_key(username))
        return int(value or 0)
    finally:
        await redis.aclose()


async def _record_failure(username: str) -> None:
    redis = Redis.from_url(settings.redis_url)
    try:
        key = _failure_key(username)
        count = await redis.incr(key)
        if count == 1:
            ttl = max(1, settings.login_failure_window_ms // 1000)
            await redis.expire(key, ttl)
    finally:
        await redis.aclose()


async def _clear_failures(username: str) -> None:
    redis = Redis.from_url(settings.redis_url)
    try:
        await redis.delete(_failure_key(username))
    finally:
        await redis.aclose()


async def authenticate_credentials(username: str, password: str) -> UserModel:
    name = username.strip()
    if await _failure_count(name) >= settings.login_max_failures:
        raise ApiError(
            429,
            "LOGIN_RATE_LIMITED",
            "登录失败次数过多，请稍后再试",
            retryable=True,
        )
    async with async_session_factory() as session:
        user = await _get_user(session, name)
    stored_hash = user.password_hash if user is not None else _DUMMY_HASH
    candidate_ok = await asyncio.to_thread(verify_password, password, stored_hash)
    valid = user is not None and not user.disabled and candidate_ok
    if not valid:
        await _record_failure(name)
        raise ApiError(401, "INVALID_CREDENTIALS", "用户名或密码错误")
    await _clear_failures(name)
    return user


async def create_session(user_id: str, kind: str) -> tuple[str, str | None, int]:
    raw = secrets.token_urlsafe(32)
    csrf = secrets.token_urlsafe(32) if kind == "web" else None
    created = now_ms()
    ttl = settings.session_ttl_ms if kind == "web" else settings.cli_session_ttl_ms
    expires = created + ttl
    row = SessionModel(
        token_hash=_token_hash(raw),
        user_id=user_id,
        kind=kind,
        csrf_token=csrf,
        created_ms=created,
        expires_ms=expires,
        revoked_ms=None,
    )
    async with async_session_factory() as session:
        async with session.begin():
            session.add(row)
    return raw, csrf, expires


async def authenticate_token(raw_token: str, *, kind: str | None = None) -> Principal | None:
    token_hash = _token_hash(raw_token)
    async with async_session_factory() as session:
        row = await session.get(SessionModel, token_hash)
        if row is None:
            return None
        if kind is not None and row.kind != kind:
            return None
        if row.revoked_ms is not None or row.expires_ms <= now_ms():
            return None
        user = await session.get(UserModel, row.user_id)
        if user is None or user.disabled:
            return None
        return Principal(
            user_id=user.id,
            username=user.username,
            kind=row.kind,
            token_hash=row.token_hash,
            csrf_token=row.csrf_token,
            expires_ms=row.expires_ms,
        )


async def revoke_session(raw_token: str) -> None:
    token_hash = _token_hash(raw_token)
    async with async_session_factory() as session:
        async with session.begin():
            await session.execute(
                update(SessionModel)
                .where(SessionModel.token_hash == token_hash, SessionModel.revoked_ms.is_(None))
                .values(revoked_ms=now_ms())
            )


def browser_targets_for(principal: Principal) -> BrowserTargetList:
    try:
        targets = parse_targets(settings.browser_targets)
    except TargetConfigError as exc:
        raise ApiError(503, "CONFIGURATION_ERROR", "站点配置无效") from exc
    visible = [
        BrowserTarget(
            id=target.id,
            name=target.name,
            entry_url=target.entry_url,
            login_mode=target.login_mode,
        )
        for target in targets
        if principal.user_id in target.allowed_users
    ]
    return BrowserTargetList(items=visible, total=len(visible))


def require_target(principal: Principal, target_id: str) -> TargetConfig:
    """Reusable gate for later entry points: active user must still hold the target."""
    try:
        targets = parse_targets(settings.browser_targets)
    except TargetConfigError as exc:
        raise ApiError(503, "CONFIGURATION_ERROR", "站点配置无效") from exc
    try:
        return require_target_access(principal, targets, target_id)
    except PermissionError as exc:
        raise ApiError(403, "TARGET_NOT_AUTHORIZED", "无权访问该站点") from exc


def resolve_target(
    principal: Principal,
    *,
    url: str,
    authorized_origins: list[str],
    target_id: str | None,
) -> str | None:
    try:
        targets = parse_targets(settings.browser_targets)
    except TargetConfigError as exc:
        raise ApiError(503, "CONFIGURATION_ERROR", "站点配置无效") from exc
    try:
        target = select_target(
            principal,
            targets,
            url=url,
            authorized_origins=authorized_origins,
            target_id=target_id,
        )
    except PermissionError as exc:
        raise ApiError(403, "TARGET_NOT_AUTHORIZED", "无权访问该站点") from exc
    return target.id if target is not None else None
