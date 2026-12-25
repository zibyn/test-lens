"""Identity and browser target API models."""

from __future__ import annotations

from typing import Literal

from pydantic import Field, field_validator

from test_lens.shared.schemas import IdStr, StrictModel


class LoginRequest(StrictModel):
    username: str = Field(min_length=1, max_length=128)
    password: str = Field(min_length=1, max_length=1024)
    client: Literal["web", "cli"] = "web"

    @field_validator("username")
    @classmethod
    def _trim_username(cls, value: str) -> str:
        trimmed = value.strip()
        if not trimmed:
            raise ValueError("用户名不能为空")
        return trimmed


class SessionUser(StrictModel):
    id: IdStr
    username: str = Field(min_length=1, max_length=128)
    is_admin: bool


class Session(StrictModel):
    user: SessionUser
    expires_ms: int = Field(ge=0)
    csrf_token: str | None = None
    token: str | None = None


class BrowserTarget(StrictModel):
    id: IdStr
    name: str = Field(min_length=1, max_length=200)
    entry_url: str = Field(min_length=1, max_length=2048)
    login_mode: Literal["none", "manual", "auto"]
    system_id: IdStr


class BrowserTargetList(StrictModel):
    items: list[BrowserTarget]
    total: int = Field(ge=0)


class BrowserLoginCredential(StrictModel):
    id: IdStr
    username: str = Field(min_length=1, max_length=200)
    created_ms: int = Field(ge=0)
    updated_ms: int = Field(ge=0)


class BrowserLoginCredentialList(StrictModel):
    items: list[BrowserLoginCredential]
    total: int = Field(ge=0)


class BrowserLoginCredentialCreate(StrictModel):
    id: str
    username: str
    password: str


class BrowserLoginCredentialUpdate(StrictModel):
    username: str
    password: str | None = None
