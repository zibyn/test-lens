"""Reusable ownership checks: personal records are owner-only, legacy rows are team-readable."""

from __future__ import annotations

from sqlalchemy import ColumnElement, or_

from test_lens.shared.errors import ApiError


def visible_to(owner_user_id: str | None, user_id: str) -> bool:
    return owner_user_id is None or owner_user_id == user_id


def visible_clause(column, user_id: str) -> ColumnElement[bool]:
    return or_(column.is_(None), column == user_id)


def require_personal(owner_user_id: str | None, user_id: str, message: str) -> None:
    if owner_user_id != user_id:
        raise ApiError(404, "NOT_FOUND", message)
