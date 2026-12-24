"""Personal accounts and revocable sessions."""

from __future__ import annotations

from typing import Any

from sqlalchemy import BigInteger, Boolean, CheckConstraint, ForeignKey, Index, Text, false
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from test_lens.shared.db import Base


class UserModel(Base):
    __tablename__ = "users"
    __table_args__ = (
        CheckConstraint("length(username) > 0", name="users_username_check"),
        CheckConstraint("length(password_hash) > 0", name="users_password_hash_check"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    username: Mapped[str] = mapped_column(Text, unique=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(Text, nullable=False)
    disabled: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
    is_admin: Mapped[bool] = mapped_column(
        Boolean, nullable=False, default=False, server_default=false()
    )
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class SessionModel(Base):
    __tablename__ = "sessions"
    __table_args__ = (
        CheckConstraint("kind IN ('web', 'cli')", name="sessions_kind_check"),
        CheckConstraint("expires_ms > created_ms", name="sessions_expiry_check"),
        CheckConstraint(
            "revoked_ms IS NULL OR revoked_ms >= created_ms", name="sessions_revoked_check"
        ),
        Index("sessions_user", "user_id", "expires_ms"),
    )

    token_hash: Mapped[str] = mapped_column(Text, primary_key=True)
    user_id: Mapped[str] = mapped_column(ForeignKey("users.id"), nullable=False)
    kind: Mapped[str] = mapped_column(Text, nullable=False)
    csrf_token: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    expires_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    revoked_ms: Mapped[int | None] = mapped_column(BigInteger, nullable=True)


class BrowserTargetModel(Base):
    __tablename__ = "browser_targets"
    __table_args__ = (
        CheckConstraint(
            "login_mode IN ('none', 'manual', 'auto')",
            name="browser_targets_login_mode_check",
        ),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    entry_url: Mapped[str] = mapped_column(Text, nullable=False)
    allowed_origins: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    dependency_origins: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    login_mode: Mapped[str] = mapped_column(Text, nullable=False)
    login: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)
    system_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    build_id: Mapped[str | None] = mapped_column(Text, nullable=True)
    capture: Mapped[dict[str, Any] | None] = mapped_column(JSONB, nullable=True)
    reset_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    cleanup_url: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    updated_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class BrowserLoginCredentialModel(Base):
    __tablename__ = "browser_login_credentials"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    username: Mapped[str] = mapped_column(Text, nullable=False)
    password_ciphertext: Mapped[str] = mapped_column(Text, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    updated_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
