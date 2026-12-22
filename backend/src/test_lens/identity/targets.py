"""Static deployment configuration for authorized browser test targets."""

from __future__ import annotations

import json
from typing import Literal
from urllib.parse import urlsplit

from pydantic import Field, field_validator, model_validator

from test_lens.exploration.schemas import canonical_http_url, http_origin, http_url_origin
from test_lens.identity.principal import Principal
from test_lens.shared.canonical import canonical_sha
from test_lens.shared.schemas import IdStr, StrictModel


class TargetConfigError(ValueError):
    pass


def _valid_selector(value: str, label: str) -> str:
    trimmed = value.strip()
    if (
        not trimmed
        or len(trimmed) > 300
        or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed)
    ):
        raise ValueError(f"{label} 必须是有效的 CSS 选择器")
    return trimmed


class CaptureConfig(StrictModel):
    region: str = Field(min_length=1, max_length=300)
    mask_selectors: list[str] = Field(default_factory=list, max_length=20)
    sensitive_page_selectors: list[str] = Field(default_factory=list, max_length=20)

    @field_validator("region")
    @classmethod
    def _region(cls, value: str) -> str:
        return _valid_selector(value, "可采集区域")

    @field_validator("mask_selectors", "sensitive_page_selectors")
    @classmethod
    def _selectors(cls, values: list[str]) -> list[str]:
        return [_valid_selector(value, "敏感选择器") for value in values]

    def hosted_policy(self) -> dict[str, object]:
        return {
            "region": self.region,
            "mask_selectors": list(self.mask_selectors),
            "sensitive_page_selectors": list(self.sensitive_page_selectors),
        }


class LoginRequestRule(StrictModel):
    method: str = Field(min_length=1, max_length=10)
    path: str = Field(min_length=1, max_length=2048)

    @field_validator("method")
    @classmethod
    def _method(cls, value: str) -> str:
        trimmed = value.strip().upper()
        if not trimmed.isalpha() or len(trimmed) > 10:
            raise ValueError("登录允许请求方法无效")
        return trimmed

    @field_validator("path")
    @classmethod
    def _path(cls, value: str) -> str:
        trimmed = value.strip()
        if (
            not trimmed.startswith("/")
            or len(trimmed) > 2048
            or "\\" in trimmed
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed)
        ):
            raise ValueError("登录允许请求路径无效")
        return trimmed


class LoginPathRule(StrictModel):
    path: str = Field(min_length=1, max_length=2048)

    @field_validator("path")
    @classmethod
    def _path(cls, value: str) -> str:
        trimmed = value.strip()
        if (
            not trimmed.startswith("/")
            or len(trimmed) > 2048
            or "\\" in trimmed
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed)
        ):
            raise ValueError("登录页路径无效")
        if trimmed != "/*" and not trimmed.endswith("/*") and "*" in trimmed:
            raise ValueError("登录页路径只支持精确路径或 /* 前缀")
        return trimmed


class LoginIdentityConfig(StrictModel):
    account_selector: str = Field(min_length=1, max_length=300)
    account: str = Field(min_length=1, max_length=200)
    workspace_selector: str | None = Field(default=None, max_length=300)
    workspace: str | None = Field(default=None, max_length=200)

    @field_validator("account_selector", "workspace_selector")
    @classmethod
    def _selector(cls, value: str | None) -> str | None:
        if value is None:
            return None
        trimmed = value.strip()
        if (
            not trimmed
            or len(trimmed) > 300
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in trimmed)
        ):
            raise ValueError("登录身份选择器无效")
        return trimmed

    @field_validator("account", "workspace")
    @classmethod
    def _text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("登录身份核验文本不能为空")
        return trimmed

    @model_validator(mode="after")
    def _workspace_pair(self) -> LoginIdentityConfig:
        if (self.workspace_selector is None) != (self.workspace is None):
            raise ValueError("登录项目空间核验必须同时配置选择器与预期值")
        return self

    def hosted_policy(self) -> dict[str, object]:
        policy: dict[str, object] = {
            "account_selector": self.account_selector,
            "account": self.account,
        }
        if self.workspace_selector is not None and self.workspace is not None:
            policy["workspace_selector"] = self.workspace_selector
            policy["workspace"] = self.workspace
        return policy


class LoginConfig(StrictModel):
    page_paths: list[str] = Field(default_factory=list, max_length=20)
    page_selectors: list[str] = Field(default_factory=list, max_length=20)
    allowed_origins: list[str] = Field(default_factory=list, max_length=100)
    allowed_requests: list[LoginRequestRule] = Field(default_factory=list, max_length=20)
    identity: LoginIdentityConfig

    @field_validator("page_paths")
    @classmethod
    def _paths(cls, values: list[str]) -> list[str]:
        return [LoginPathRule(path=value).path for value in values]

    @field_validator("page_selectors")
    @classmethod
    def _selectors(cls, values: list[str]) -> list[str]:
        return [_valid_selector(value, "登录页选择器") for value in values]

    @field_validator("allowed_origins")
    @classmethod
    def _origins(cls, values: list[str]) -> list[str]:
        return list(dict.fromkeys(http_origin(value) for value in values))

    @model_validator(mode="after")
    def _non_empty_rule(self) -> LoginConfig:
        if not self.page_paths and not self.page_selectors:
            raise ValueError("登录策略必须配置登录页路径或页面选择器")
        return self

    def hosted_policy(self, target_origins: list[str]) -> dict[str, object]:
        origins = list(self.allowed_origins) or list(target_origins)
        for origin in origins:
            if origin not in target_origins:
                raise ValueError("登录策略来源必须在站点授权来源内")
        return {
            "page_paths": list(self.page_paths),
            "page_selectors": list(self.page_selectors),
            "allowed_origins": origins,
            "allowed_requests": [
                {"method": rule.method, "path": rule.path} for rule in self.allowed_requests
            ],
            "identity": self.identity.hosted_policy(),
        }


class TargetConfig(StrictModel):
    id: IdStr
    name: str = Field(min_length=1, max_length=200)
    allowed_users: list[IdStr] = Field(default_factory=list, max_length=1000)
    entry_url: str = Field(min_length=1, max_length=2048)
    allowed_origins: list[str] = Field(default_factory=list, max_length=100)
    dependency_origins: list[str] = Field(default_factory=list, max_length=100)
    login_mode: Literal["none", "manual"] = "none"
    login: LoginConfig | None = None
    system_id: IdStr | None = None
    build_id: IdStr | None = None
    capture: CaptureConfig | None = None
    reset_url: str | None = Field(default=None, max_length=2048)
    cleanup_url: str | None = Field(default=None, max_length=2048)

    @field_validator("entry_url")
    @classmethod
    def _entry(cls, value: str) -> str:
        return canonical_http_url(value)

    @field_validator("reset_url", "cleanup_url")
    @classmethod
    def _hook_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        try:
            return canonical_http_url(value)
        except ValueError as exc:
            raise ValueError(
                "站点重置与清理地址必须是有效的 http 或 https 地址且不能包含账号密码"
            ) from exc

    @field_validator("allowed_origins", "dependency_origins")
    @classmethod
    def _origins(cls, values: list[str]) -> list[str]:
        return list(dict.fromkeys(http_origin(value) for value in values))

    @model_validator(mode="after")
    def _include_entry_origin(self) -> TargetConfig:
        entry_origin = http_url_origin(self.entry_url)
        if entry_origin not in self.allowed_origins:
            self.allowed_origins.insert(0, entry_origin)
        self.allowed_origins = list(dict.fromkeys(self.allowed_origins))
        self.allowed_users = list(dict.fromkeys(self.allowed_users))
        if self.login_mode == "none" and self.login is not None:
            raise ValueError("免登录站点不能配置登录策略")
        if self.login is not None:
            allowed = self.allowed_origins + self.dependency_origins
            self.login.hosted_policy(allowed)
        return self

    @model_validator(mode="after")
    def _validate_hooks(self) -> TargetConfig:
        if (self.reset_url is None) != (self.cleanup_url is None):
            raise ValueError("站点重置与清理地址必须同时配置或同时省略")
        for label, url in (("重置", self.reset_url), ("清理", self.cleanup_url)):
            if url is not None and http_url_origin(url) not in self.allowed_origins:
                raise ValueError(f"站点{label}地址来源必须在站点授权来源内")
        return self

    def hosted_policy(self) -> dict[str, object]:
        policy: dict[str, object] = {
            "entry_url": self.entry_url,
            "allowed_origins": list(self.allowed_origins),
            "dependency_origins": list(self.dependency_origins),
            "denied_paths": ["/__admin", "/api/"],
        }
        if self.capture is not None:
            policy["capture"] = self.capture.hosted_policy()
        if self.login is not None:
            allowed = self.allowed_origins + self.dependency_origins
            policy["login"] = self.login.hosted_policy(allowed)
        if self.reset_url is not None and self.cleanup_url is not None:
            policy["reset_url"] = self.reset_url
            policy["cleanup_url"] = self.cleanup_url
        return policy

    def policy_version(self) -> str:
        return canonical_sha(
            {
                "id": self.id,
                "name": self.name,
                "allowed_users": sorted(self.allowed_users),
                "entry_url": self.entry_url,
                "allowed_origins": list(self.allowed_origins),
                "dependency_origins": list(self.dependency_origins),
                "login_mode": self.login_mode,
                "login": (
                    self.login.hosted_policy(self.allowed_origins + self.dependency_origins)
                    if self.login is not None
                    else None
                ),
                "system_id": self.system_id,
                "build_id": self.build_id,
                "denied_paths": ["/__admin", "/api/"],
                "capture": self.capture.hosted_policy() if self.capture is not None else None,
                "reset_url": self.reset_url,
                "cleanup_url": self.cleanup_url,
            }
        )


def parse_targets(raw: str | None) -> list[TargetConfig]:
    if raw is None or not raw.strip():
        return []
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise TargetConfigError("BROWSER_TARGETS 不是合法 JSON") from exc
    if isinstance(data, dict) and set(data) == {"targets"}:
        data = data["targets"]
    if not isinstance(data, list):
        raise TargetConfigError("BROWSER_TARGETS 必须是站点数组")
    try:
        targets = [TargetConfig.model_validate(item) for item in data]
    except ValueError as exc:
        raise TargetConfigError(f"BROWSER_TARGETS 配置无效: {exc}") from exc
    ids = [target.id for target in targets]
    if len(ids) != len(set(ids)):
        raise TargetConfigError("BROWSER_TARGETS 包含重复的站点 ID")
    return targets


def url_within_entry(url: str, entry_url: str) -> bool:
    entry_path = urlsplit(entry_url).path or "/"
    url_path = urlsplit(canonical_http_url(url)).path or "/"
    if entry_path == "/":
        return True
    if entry_path.endswith("/"):
        return url_path.startswith(entry_path)
    return url_path == entry_path or url_path.startswith(entry_path + "/")


def target_allows_url(target: TargetConfig, url: str) -> bool:
    return http_url_origin(url) in target.allowed_origins and url_within_entry(
        url, target.entry_url
    )


def require_target_access(
    principal: Principal, targets: list[TargetConfig], target_id: str
) -> TargetConfig:
    for target in targets:
        if target.id == target_id and principal.user_id in target.allowed_users:
            return target
    raise PermissionError("站点未授权")


def select_target(
    principal: Principal,
    targets: list[TargetConfig],
    *,
    url: str,
    authorized_origins: list[str],
    target_id: str | None,
) -> TargetConfig | None:
    if not targets:
        if target_id is not None:
            raise PermissionError("站点未授权")
        return None
    allowed = [target for target in targets if principal.user_id in target.allowed_users]
    requested_origins = set(authorized_origins)
    if target_id is not None:
        for target in allowed:
            if target.id == target_id:
                if not target_allows_url(target, url) or not requested_origins.issubset(
                    target.allowed_origins
                ):
                    raise PermissionError("站点未授权")
                return target
        raise PermissionError("站点未授权")
    for target in allowed:
        if target_allows_url(target, url) and requested_origins.issubset(target.allowed_origins):
            return target
    raise PermissionError("站点未授权")
