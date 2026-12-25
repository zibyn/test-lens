"""One-time import of legacy target configuration environment variables."""

from __future__ import annotations

import asyncio
import hashlib
import json
import sys
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError

from test_lens.catalog.models import CatalogTargetModel, SystemModel
from test_lens.catalog.targets import ID_PATTERN, CatalogTargetConfig, parse_catalog_targets
from test_lens.config import settings
from test_lens.identity.credentials import LoginCredential, parse_login_credentials
from test_lens.identity.models import BrowserLoginCredentialModel, BrowserTargetModel
from test_lens.identity.target_service import target_row_values
from test_lens.identity.targets import TargetConfig, parse_targets
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.secretbox import SecretBoxError, encrypt_secret


class ImportConfigError(ValueError):
    pass


def _target_row(config: TargetConfig, now: int) -> dict[str, Any]:
    return {**target_row_values(config), "created_ms": now, "updated_ms": now}


def _legacy_system_id(target_id: str) -> str:
    digest = hashlib.md5(target_id.encode("utf-8")).hexdigest()[:16]
    return f"legacy_{digest}"


def _normalize_legacy_targets(raw: str | None) -> str | None:
    if raw is None or not raw.strip():
        return raw
    data = json.loads(raw)
    if isinstance(data, dict) and set(data) == {"targets"}:
        data = data["targets"]
    if not isinstance(data, list):
        return raw
    normalized: list[Any] = []
    for item in data:
        if not isinstance(item, dict):
            normalized.append(item)
            continue
        payload = dict(item)
        if not payload.get("system_id") and isinstance(payload.get("id"), str):
            payload["system_id"] = _legacy_system_id(payload["id"])
        normalized.append(payload)
    return json.dumps(normalized)


def _load_configs() -> tuple[
    list[TargetConfig],
    dict[str, LoginCredential],
    dict[str, CatalogTargetConfig],
]:
    try:
        targets = parse_targets(_normalize_legacy_targets(settings.browser_targets))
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
                created_systems: set[str] = set()
                for target in targets:
                    if target.system_id in created_systems:
                        continue
                    if await session.get(SystemModel, target.system_id) is not None:
                        continue
                    created_systems.add(target.system_id)
                    legacy_name = (
                        target.name if target.system_id.startswith("legacy_") else target.system_id
                    )
                    session.add(
                        SystemModel(
                            id=target.system_id,
                            name=legacy_name,
                            description=(
                                f"迁移自动创建：来自 BROWSER_TARGETS 的访问入口 {target.id}"
                            ),
                            created_ms=now,
                        )
                    )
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
