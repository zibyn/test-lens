"""Read-only lookup against a maintainer-configured build history service."""

from __future__ import annotations

import http.client
import json
import re
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

from test_lens.config import settings
from test_lens.execution.adapters.base import (
    EnvironmentAdapter,
    StepFailure,
    StepOutcome,
    TrialEnvironment,
)
from test_lens.suites.registry import AdapterCapabilities, args_match, registry

PAGE_SIZE = 100
ID_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")


class _Gap(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


@dataclass(frozen=True)
class CatalogTarget:
    base_url: str
    systems: tuple[str, ...]
    timeout_ms: int
    max_pages: int
    max_response_bytes: int

    def wire(self) -> dict[str, Any]:
        return {
            "base_url": self.base_url,
            "systems": list(self.systems),
            "timeout_ms": self.timeout_ms,
            "max_pages": self.max_pages,
            "max_response_bytes": self.max_response_bytes,
        }


def _parse_base_url(value: Any) -> str:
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


def _parse_systems(value: Any) -> tuple[str, ...]:
    if not isinstance(value, list) or not value:
        raise ValueError("catalog 目标必须列出允许访问的系统")
    systems: list[str] = []
    for item in value:
        if not isinstance(item, str) or ID_PATTERN.fullmatch(item) is None:
            raise ValueError("catalog 目标系统 ID 无效")
        if item not in systems:
            systems.append(item)
    return tuple(systems)


def catalog_target_for(build_id: str) -> CatalogTarget | None:
    raw = settings.catalog_targets.strip()
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError("CATALOG_TARGETS 必须是 JSON 对象") from exc
    if not isinstance(parsed, dict):
        raise ValueError("CATALOG_TARGETS 必须是 JSON 对象")
    entry = parsed.get(build_id)
    if entry is None:
        return None
    if not isinstance(entry, dict) or set(entry) != {"base_url", "systems"}:
        raise ValueError("catalog 目标配置无效")
    return CatalogTarget(
        base_url=_parse_base_url(entry["base_url"]),
        systems=_parse_systems(entry["systems"]),
        timeout_ms=settings.catalog_timeout_ms,
        max_pages=settings.catalog_max_pages,
        max_response_bytes=settings.catalog_max_response_bytes,
    )


class CatalogEnvironment(TrialEnvironment):
    def __init__(self, target: dict[str, Any] | None) -> None:
        if not isinstance(target, dict):
            raise StepFailure("TARGET_NOT_CONFIGURED")
        self.base_url = _parse_base_url(target.get("base_url"))
        systems = _parse_systems(target.get("systems"))
        self.systems = frozenset(systems)
        self.timeout_ms = int(target.get("timeout_ms", settings.catalog_timeout_ms))
        self.max_pages = int(target.get("max_pages", settings.catalog_max_pages))
        self.max_response_bytes = int(
            target.get("max_response_bytes", settings.catalog_max_response_bytes)
        )

    def _get_builds(self, system_id: str, offset: int) -> dict[str, Any]:
        parsed = urlsplit(self.base_url)
        host = parsed.hostname
        if host is None:
            raise _Gap("TARGET_INVALID")
        connection: http.client.HTTPConnection | None = None
        path = f"/api/v1/systems/{system_id}/builds?offset={offset}&limit={PAGE_SIZE}"
        try:
            if parsed.scheme == "https":
                connection = http.client.HTTPSConnection(
                    host,
                    parsed.port,
                    timeout=self.timeout_ms / 1000,
                )
            else:
                connection = http.client.HTTPConnection(
                    host,
                    parsed.port,
                    timeout=self.timeout_ms / 1000,
                )
            connection.request("GET", path)
            response = connection.getresponse()
            if response.status != 200:
                status = response.status
                if status in (401, 403):
                    raise _Gap("ACCESS_DENIED")
                if status == 404:
                    raise _Gap("SYSTEM_NOT_FOUND")
                if 300 <= status < 400:
                    raise _Gap("REDIRECT_BLOCKED")
                raise _Gap("CATALOG_UNAVAILABLE")
            content_length = response.getheader("Content-Length")
            if content_length is not None:
                try:
                    length = int(content_length)
                except ValueError:
                    length = 0
                if length > self.max_response_bytes:
                    raise _Gap("RESPONSE_TOO_LARGE")
            body = response.read(self.max_response_bytes + 1)
        except _Gap:
            raise
        except TimeoutError as exc:
            raise _Gap("TIMEOUT") from exc
        except OSError as exc:
            raise _Gap("UNREACHABLE") from exc
        except (http.client.HTTPException, ValueError) as exc:
            raise _Gap("UPSTREAM_ERROR") from exc
        finally:
            if connection is not None:
                connection.close()
        if len(body) > self.max_response_bytes:
            raise _Gap("RESPONSE_TOO_LARGE")
        try:
            payload = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise _Gap("INTEGRITY_UNKNOWN") from exc
        if (
            not isinstance(payload, dict)
            or type(payload.get("total")) is not int
            or payload["total"] < 0
            or not isinstance(payload.get("items"), list)
        ):
            raise _Gap("INTEGRITY_UNKNOWN")
        return payload

    def execute(self, uses: str, role: str, args: dict[str, Any]) -> StepOutcome:
        op = registry.get(uses)
        if op is None:
            raise StepFailure("UNKNOWN_OPERATOR")
        if role not in op.roles:
            raise StepFailure("ROLE_FORBIDDEN")
        if not args_match(op, args):
            raise StepFailure("INVALID_ARGS")
        if uses != "catalog.lookup@1":
            raise StepFailure("UNKNOWN_OPERATOR")
        system_id = args["system_id"]
        build_id = args["build_id"]
        if ID_PATTERN.fullmatch(system_id) is None or ID_PATTERN.fullmatch(build_id) is None:
            raise StepFailure("INVALID_ARGS")
        offset = 0
        pages = 0
        scanned = 0
        total: int | None = None
        found = False
        hit: str | None = None
        seen: set[str] = set()

        def gap_diagnostics(code: str) -> dict[str, Any]:
            return {
                "sample": {"system_id": system_id, "build_id": build_id},
                "found": found,
                "build": hit,
                "query": {
                    "offset_start": 0,
                    "offset_end": scanned,
                    "total": total,
                    "pages": pages,
                    "scanned": scanned,
                    "complete": False,
                    "gap_reason": code,
                },
            }

        try:
            if system_id not in self.systems:
                raise _Gap("ACCESS_DENIED")
            while True:
                if pages >= self.max_pages:
                    raise _Gap("PAGE_LIMIT")
                payload = self._get_builds(system_id, offset)
                items = payload["items"]
                page_total = payload["total"]
                if total is None:
                    total = page_total
                elif page_total != total:
                    raise _Gap("DATA_DRIFT")
                if len(items) != min(PAGE_SIZE, total - offset):
                    raise _Gap("DATA_DRIFT")
                page_ids: list[str] = []
                page_found = False
                page_hit: str | None = None
                for item in items:
                    if (
                        not isinstance(item, dict)
                        or not isinstance(item.get("id"), str)
                        or not isinstance(item.get("system_id"), str)
                        or not isinstance(item.get("build"), str)
                    ):
                        raise _Gap("INTEGRITY_UNKNOWN")
                    if item["system_id"] != system_id:
                        raise _Gap("INTEGRITY_UNKNOWN")
                    if item["id"] in seen or item["id"] in page_ids:
                        raise _Gap("DATA_DRIFT")
                    page_ids.append(item["id"])
                    if item["id"] == build_id:
                        page_found = True
                        page_hit = item["build"]
                seen.update(page_ids)
                pages += 1
                scanned += len(items)
                offset += len(items)
                if page_found:
                    found = True
                    hit = page_hit
                if scanned >= total:
                    break
                if not items:
                    raise _Gap("DATA_DRIFT")
        except _Gap as gap:
            return StepOutcome(
                "ERROR",
                {},
                error_code=gap.code,
                diagnostics=gap_diagnostics(gap.code),
            )
        query = {
            "offset_start": 0,
            "offset_end": scanned,
            "total": total,
            "pages": pages,
            "scanned": scanned,
            "complete": True,
            "gap_reason": None,
        }
        diagnostics = {
            "sample": {"system_id": system_id, "build_id": build_id},
            "found": found,
            "build": hit,
            "query": query,
        }
        return StepOutcome(
            "OK",
            {"found": found, "build": hit, "query": query},
            diagnostics=diagnostics,
        )


class CatalogAdapter(EnvironmentAdapter):
    name = "catalog"

    def validate_config(self, config: dict[str, Any]) -> None:
        if config:
            raise ValueError("catalog 环境不接受配置项")

    def capabilities(self) -> AdapterCapabilities:
        return AdapterCapabilities(
            operations=frozenset({"catalog.lookup@1"}),
            allowed_connections=("catalog",),
        )

    def create_environment(
        self, build: dict[str, Any], config: dict[str, Any], target: dict[str, Any] | None = None
    ) -> CatalogEnvironment:
        if config:
            raise StepFailure("INVALID_CONFIG")
        return CatalogEnvironment(target)
