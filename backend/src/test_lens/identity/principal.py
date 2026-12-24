"""Authenticated caller identity shared by HTTP routes and later WebSocket checks."""

from __future__ import annotations

from dataclasses import dataclass

ISOLATED_USER_ID = "usr_isolated"


@dataclass(frozen=True)
class Principal:
    user_id: str
    username: str
    kind: str
    token_hash: str | None = None
    csrf_token: str | None = None
    expires_ms: int | None = None
    is_admin: bool = False
