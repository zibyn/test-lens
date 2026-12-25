"""Database-backed browser target and login credential storage."""

from __future__ import annotations

from typing import Any

from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.catalog.models import SystemModel
from test_lens.identity.credentials import (
    LoginCredential,
    LoginCredentialError,
    validate_credential_password,
    validate_credential_ref,
    validate_credential_username,
)
from test_lens.identity.models import BrowserLoginCredentialModel, BrowserTargetModel
from test_lens.identity.targets import TargetConfig
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError
from test_lens.shared.schemas import StrictModel
from test_lens.shared.secretbox import SecretBoxError, decrypt_secret, encrypt_secret


class CredentialSummary(StrictModel):
    id: str
    username: str
    created_ms: int
    updated_ms: int


_MODEL_FIELD_HINTS = (
    ("免登录站点", "login"),
    ("自动登录站点必须配置", "login.auto"),
    ("自动登录站点必须在", "login.allowed_requests"),
    ("仅 login_mode=auto", "login.auto"),
    ("登录策略来源", "login.allowed_origins"),
    ("登录策略必须配置", "login"),
    ("站点重置与清理地址", "reset_url"),
    ("站点重置地址", "reset_url"),
    ("站点清理地址", "cleanup_url"),
)


def _validation_error(exc: ValidationError, prefix: str | None = None) -> ApiError:
    first = exc.errors()[0]
    location = ".".join(str(part) for part in first.get("loc", ()))
    message = str(first.get("msg") or "配置无效")
    if message.startswith("Value error, "):
        message = message[len("Value error, ") :]
    if not location:
        for hint, field in _MODEL_FIELD_HINTS:
            if hint in message:
                location = field
                break
    field = f"{prefix}.{location}" if prefix and location else (location or prefix)
    return ApiError(422, "VALIDATION_ERROR", message, field)


def target_row_values(config: TargetConfig) -> dict[str, Any]:
    return {
        "id": config.id,
        "name": config.name,
        "entry_url": config.entry_url,
        "allowed_origins": list(config.allowed_origins),
        "dependency_origins": list(config.dependency_origins),
        "login_mode": config.login_mode,
        "login": config.login.model_dump(mode="json") if config.login is not None else None,
        "system_id": config.system_id,
        "capture": (config.capture.model_dump(mode="json") if config.capture is not None else None),
        "reset_url": config.reset_url,
        "cleanup_url": config.cleanup_url,
    }


def _target_from_row(row: BrowserTargetModel) -> TargetConfig:
    return TargetConfig.model_validate(
        {
            "id": row.id,
            "name": row.name,
            "entry_url": row.entry_url,
            "allowed_origins": row.allowed_origins,
            "dependency_origins": row.dependency_origins,
            "login_mode": row.login_mode,
            "login": row.login,
            "system_id": row.system_id,
            "capture": row.capture,
            "reset_url": row.reset_url,
            "cleanup_url": row.cleanup_url,
        }
    )


def validate_target_payload(data: dict[str, Any]) -> TargetConfig:
    try:
        return TargetConfig.model_validate(data)
    except ValidationError as exc:
        raise _validation_error(exc) from exc


async def list_target_configs() -> list[TargetConfig]:
    async with async_session_factory() as session:
        rows = (
            await session.scalars(
                select(BrowserTargetModel).order_by(
                    BrowserTargetModel.created_ms.desc(), BrowserTargetModel.id.asc()
                )
            )
        ).all()
    return [_target_from_row(row) for row in rows]


async def get_target_config(target_id: str) -> TargetConfig | None:
    async with async_session_factory() as session:
        row = await session.get(BrowserTargetModel, target_id)
    if row is None:
        return None
    return _target_from_row(row)


async def _require_system(session, system_id: str) -> None:
    if await session.get(SystemModel, system_id) is None:
        raise ApiError(422, "INVALID_REFERENCE", f"被测对象不存在: {system_id}", "system_id")


async def create_target_config(config: TargetConfig) -> TargetConfig:
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await _require_system(session, config.system_id)
                session.add(
                    BrowserTargetModel(
                        **target_row_values(config),
                        created_ms=created,
                        updated_ms=created,
                    )
                )
                await session.flush()
    except IntegrityError as exc:
        raise ApiError(409, "TARGET_EXISTS", "站点 ID 已存在", "id") from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return config


async def update_target_config(target_id: str, config: TargetConfig) -> TargetConfig:
    if config.id != target_id:
        raise ApiError(422, "VALIDATION_ERROR", "站点 ID 与路径不一致", "id")
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(BrowserTargetModel)
                        .where(BrowserTargetModel.id == target_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "站点不存在")
                await _require_system(session, config.system_id)
                for key, value in target_row_values(config).items():
                    setattr(row, key, value)
                row.updated_ms = now_ms()
                await session.flush()
                return _target_from_row(row)
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


async def delete_target_config(target_id: str) -> None:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(BrowserTargetModel)
                        .where(BrowserTargetModel.id == target_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "站点不存在")
                await session.delete(row)
                await session.flush()
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


async def list_credential_summaries() -> list[CredentialSummary]:
    async with async_session_factory() as session:
        rows = (
            await session.scalars(
                select(BrowserLoginCredentialModel).order_by(
                    BrowserLoginCredentialModel.created_ms.desc(),
                    BrowserLoginCredentialModel.id.asc(),
                )
            )
        ).all()
    return [_credential_summary(row) for row in rows]


def _credential_summary(row: BrowserLoginCredentialModel) -> CredentialSummary:
    return CredentialSummary(
        id=row.id,
        username=row.username,
        created_ms=row.created_ms,
        updated_ms=row.updated_ms,
    )


def _validate_credential_ref(ref: object) -> str:
    try:
        return validate_credential_ref(ref)
    except ValueError as exc:
        raise ApiError(422, "VALIDATION_ERROR", str(exc), "id") from exc


def _validate_credential_username(ref: str, username: object) -> str:
    try:
        return validate_credential_username(ref, username)
    except ValueError as exc:
        raise ApiError(422, "VALIDATION_ERROR", str(exc), "username") from exc


def _validate_credential_password(ref: str, password: object) -> str:
    try:
        return validate_credential_password(ref, password)
    except ValueError as exc:
        raise ApiError(422, "VALIDATION_ERROR", str(exc), "password") from exc


def _encrypt_password(password: str) -> str:
    try:
        return encrypt_secret(password)
    except SecretBoxError:
        raise ApiError(503, "CONFIGURATION_ERROR", "自动登录凭据加密密钥未配置或无效") from None


async def create_credential(id: str, username: str, password: str) -> CredentialSummary:
    valid_ref = _validate_credential_ref(id)
    valid_username = _validate_credential_username(valid_ref, username)
    valid_password = _validate_credential_password(valid_ref, password)
    ciphertext = _encrypt_password(valid_password)
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                session.add(
                    BrowserLoginCredentialModel(
                        id=valid_ref,
                        username=valid_username,
                        password_ciphertext=ciphertext,
                        created_ms=created,
                        updated_ms=created,
                    )
                )
                await session.flush()
    except IntegrityError as exc:
        raise ApiError(409, "CREDENTIAL_EXISTS", "自动登录凭据 ID 已存在", "id") from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return CredentialSummary(
        id=valid_ref, username=valid_username, created_ms=created, updated_ms=created
    )


async def update_credential(id: str, username: str, password: str | None) -> CredentialSummary:
    valid_ref = _validate_credential_ref(id)
    valid_username = _validate_credential_username(valid_ref, username)
    ciphertext: str | None = None
    if password is not None and password != "":
        ciphertext = _encrypt_password(_validate_credential_password(valid_ref, password))
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(BrowserLoginCredentialModel)
                        .where(BrowserLoginCredentialModel.id == valid_ref)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "自动登录凭据不存在")
                row.username = valid_username
                if ciphertext is not None:
                    row.password_ciphertext = ciphertext
                row.updated_ms = now_ms()
                await session.flush()
                return _credential_summary(row)
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


async def delete_credential(id: str) -> None:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(BrowserLoginCredentialModel)
                        .where(BrowserLoginCredentialModel.id == id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "自动登录凭据不存在")
                await session.delete(row)
                await session.flush()
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


async def resolve_login_credential(ref: str) -> LoginCredential:
    try:
        valid_ref = validate_credential_ref(ref)
    except ValueError as exc:
        raise LoginCredentialError("LOGIN_CREDENTIALS_INVALID", str(exc)) from exc
    async with async_session_factory() as session:
        row = await session.get(BrowserLoginCredentialModel, valid_ref)
    if row is None:
        raise LoginCredentialError("LOGIN_CREDENTIALS_MISSING", f"未配置自动登录凭据 {valid_ref}")
    try:
        password = decrypt_secret(row.password_ciphertext)
    except SecretBoxError:
        raise LoginCredentialError("LOGIN_CREDENTIALS_INVALID", "自动登录凭据配置无效") from None
    return LoginCredential(username=row.username, password=password)
