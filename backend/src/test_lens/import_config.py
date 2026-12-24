"""One-time import of legacy target configuration environment variables."""

from __future__ import annotations

import asyncio
import sys
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from test_lens.catalog.models import CatalogTargetModel
from test_lens.catalog.targets import ID_PATTERN, CatalogTargetConfig, parse_catalog_targets
from test_lens.config import settings
from test_lens.identity.credentials import LoginCredential, parse_login_credentials
from test_lens.identity.models import BrowserLoginCredentialModel, BrowserTargetModel
from test_lens.identity.targets import TargetConfig, parse_targets
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.secretbox import SecretBoxError, encrypt_secret


class ImportConfigError(ValueError):
    pass


def _target_row(config: TargetConfig, now: int) -> dict[str, Any]:
    return {
        "id": config.id,
        "name": config.name,
        "entry_url": config.entry_url,
        "allowed_origins": list(config.allowed_origins),
        "dependency_origins": list(config.dependency_origins),
        "login_mode": config.login_mode,
        "login": config.login.model_dump(mode="json") if config.login is not None else None,
        "system_id": config.system_id,
        "build_id": config.build_id,
        "capture": (config.capture.model_dump(mode="json") if config.capture is not None else None),
        "reset_url": config.reset_url,
        "cleanup_url": config.cleanup_url,
        "created_ms": now,
        "updated_ms": now,
    }


def _load_configs() -> tuple[
    list[TargetConfig],
    dict[str, LoginCredential],
    dict[str, CatalogTargetConfig],
]:
    try:
        targets = parse_targets(settings.browser_targets)
    except ValueError as exc:
        raise ImportConfigError(f"BROWSER_TARGETS 校验失败：{exc}") from None
    try:
        credentials = parse_login_credentials(settings.browser_login_credentials)
    except ValueError as exc:
        raise ImportConfigError(f"BROWSER_LOGIN_CREDENTIALS 校验失败：{exc}") from None
    try:
        catalog = parse_catalog_targets(settings.catalog_targets)
    except ValueError as exc:
        raise ImportConfigError(f"CATALOG_TARGETS 校验失败：{exc}") from None
    for build_id in catalog:
        if ID_PATTERN.fullmatch(build_id) is None:
            raise ImportConfigError("CATALOG_TARGETS 校验失败：catalog 目标构建 ID 无效")
    return targets, credentials, catalog


def _encrypt_credentials(
    credentials: dict[str, LoginCredential],
) -> list[tuple[str, str, str]]:
    encrypted: list[tuple[str, str, str]] = []
    for ref, credential in credentials.items():
        try:
            ciphertext = encrypt_secret(credential.password)
        except SecretBoxError:
            raise ImportConfigError("自动登录凭据加密密钥未配置或无效") from None
        encrypted.append((ref, credential.username, ciphertext))
    return encrypted


async def _write(
    targets: list[TargetConfig],
    encrypted_credentials: list[tuple[str, str, str]],
    catalog: dict[str, CatalogTargetConfig],
) -> None:
    now = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                occupied: list[str] = []
                if await session.scalar(select(BrowserTargetModel.id).limit(1)) is not None:
                    occupied.append("browser_targets")
                if (
                    await session.scalar(select(BrowserLoginCredentialModel.id).limit(1))
                    is not None
                ):
                    occupied.append("browser_login_credentials")
                if await session.scalar(select(CatalogTargetModel.build_id).limit(1)) is not None:
                    occupied.append("catalog_targets")
                if occupied:
                    raise ImportConfigError(f"目标配置表已有数据，拒绝导入：{'、'.join(occupied)}")
                for target in targets:
                    session.add(BrowserTargetModel(**_target_row(target, now)))
                for ref, username, ciphertext in encrypted_credentials:
                    session.add(
                        BrowserLoginCredentialModel(
                            id=ref,
                            username=username,
                            password_ciphertext=ciphertext,
                            created_ms=now,
                            updated_ms=now,
                        )
                    )
                for build_id, config in catalog.items():
                    session.add(
                        CatalogTargetModel(
                            build_id=build_id,
                            base_url=config.base_url,
                            systems=list(config.systems),
                            created_ms=now,
                            updated_ms=now,
                        )
                    )
                await session.flush()
    except SQLAlchemyError:
        raise ImportConfigError("写入目标配置失败") from None


async def _run() -> tuple[int, int, int]:
    targets, credentials, catalog = _load_configs()
    encrypted = _encrypt_credentials(credentials)
    await _write(targets, encrypted, catalog)
    return len(targets), len(credentials), len(catalog)


def main() -> int:
    try:
        counts = asyncio.run(_run())
    except ValueError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 1
    print(
        f"browser_targets={counts[0]} "
        f"browser_login_credentials={counts[1]} "
        f"catalog_targets={counts[2]}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
