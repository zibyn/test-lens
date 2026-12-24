"""Validation models for trusted build history catalog targets."""

from __future__ import annotations

import json
import re
from typing import Annotated, Any
from urllib.parse import urlsplit

from pydantic import BeforeValidator, field_validator

from test_lens.shared.schemas import StrictModel

ID_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")


def parse_base_url(value: Any) -> str:
    if not isinstance(value, str) or not value:
        raise ValueError("catalog 目标缺少 base_url")
    parsed = urlsplit(value)
    if parsed.scheme not in ("http", "https") or not parsed.hostname:
        raise ValueError("catalog 目标地址必须是 http 或 https")
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("catalog 目标地址不能包含凭据")
    if parsed.path not in ("", "/") or parsed.query or parsed.fragment:
        raise ValueError("catalog 目标地址只能是服务根地址")
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("catalog 目标端口无效") from exc
    host = parsed.hostname
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    return f"{parsed.scheme}://{host}{'' if port is None else f':{port}'}"


def parse_system_id(value: Any) -> str:
    if not isinstance(value, str) or ID_PATTERN.fullmatch(value) is None:
        raise ValueError("catalog 目标系统 ID 无效")
    return value


def parse_systems(value: Any) -> tuple[str, ...]:
    if not isinstance(value, list) or not value:
        raise ValueError("catalog 目标必须列出允许访问的系统")
    systems: list[str] = []
    for item in value:
        valid = parse_system_id(item)
        if valid not in systems:
            systems.append(valid)
    return tuple(systems)


CatalogSystemId = Annotated[str, BeforeValidator(parse_system_id)]


class CatalogTargetConfig(StrictModel):
    base_url: str
    systems: list[CatalogSystemId]

    @field_validator("base_url", mode="before")
    @classmethod
    def _base_url(cls, value: Any) -> str:
        return parse_base_url(value)

    @field_validator("systems", mode="before")
    @classmethod
    def _systems_present(cls, value: Any) -> Any:
        if not isinstance(value, list) or not value:
            raise ValueError("catalog 目标必须列出允许访问的系统")
        return value

    @field_validator("systems")
    @classmethod
    def _unique_systems(cls, values: list[str]) -> list[str]:
        return list(dict.fromkeys(values))


def parse_catalog_targets(raw: str | None) -> dict[str, CatalogTargetConfig]:
    if raw is None or not raw.strip():
        return {}
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError("CATALOG_TARGETS 必须是 JSON 对象") from exc
    if not isinstance(parsed, dict):
        raise ValueError("CATALOG_TARGETS 必须是 JSON 对象")
    targets: dict[str, CatalogTargetConfig] = {}
    for build_id, entry in parsed.items():
        if not isinstance(entry, dict) or set(entry) != {"base_url", "systems"}:
            raise ValueError("catalog 目标配置无效")
        targets[build_id] = CatalogTargetConfig.model_validate(entry)
    return targets
