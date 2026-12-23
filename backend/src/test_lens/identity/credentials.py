"""Deployment-held target login credentials for deterministic auto login.

Credentials live only in backend/worker deployment configuration and are sent
to the private executor per attempt. They are never stored in target policy
snapshots, evidence, logs or model prompts.
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass

from test_lens.config import settings

_REF_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
_MAX_USERNAME_LENGTH = 200
_MAX_PASSWORD_LENGTH = 1024


class LoginCredentialError(ValueError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class LoginCredential:
    username: str
    password: str


def parse_login_credentials(raw: str | None) -> dict[str, LoginCredential]:
    if raw is None or not raw.strip():
        return {}
    try:
        data = json.loads(raw)
    except ValueError as exc:
        raise LoginCredentialError(
            "LOGIN_CREDENTIALS_INVALID", "自动登录凭据配置不是合法 JSON"
        ) from exc
    if not isinstance(data, dict):
        raise LoginCredentialError("LOGIN_CREDENTIALS_INVALID", "自动登录凭据配置必须是对象")
    credentials: dict[str, LoginCredential] = {}
    for ref, item in data.items():
        if not isinstance(ref, str) or not _REF_PATTERN.fullmatch(ref):
            raise LoginCredentialError("LOGIN_CREDENTIALS_INVALID", "自动登录凭据引用无效")
        if not isinstance(item, dict):
            raise LoginCredentialError(
                "LOGIN_CREDENTIALS_INVALID", f"凭据 {ref} 必须包含 username 与 password"
            )
        username = item.get("username")
        password = item.get("password")
        if (
            not isinstance(username, str)
            or not username.strip()
            or len(username.strip()) > _MAX_USERNAME_LENGTH
        ):
            raise LoginCredentialError("LOGIN_CREDENTIALS_INVALID", f"凭据 {ref} 的账号无效")
        if not isinstance(password, str) or not password or len(password) > _MAX_PASSWORD_LENGTH:
            raise LoginCredentialError("LOGIN_CREDENTIALS_INVALID", f"凭据 {ref} 的密码无效")
        credentials[ref] = LoginCredential(username=username.strip(), password=password)
    return credentials


def resolve_login_credential(ref: str) -> LoginCredential:
    if not isinstance(ref, str) or not _REF_PATTERN.fullmatch(ref):
        raise LoginCredentialError("LOGIN_CREDENTIALS_INVALID", "自动登录凭据引用无效")
    credentials = parse_login_credentials(settings.browser_login_credentials)
    credential = credentials.get(ref)
    if credential is None:
        raise LoginCredentialError("LOGIN_CREDENTIALS_MISSING", f"未配置自动登录凭据 {ref}")
    return credential
