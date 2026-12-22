"""Personal accounts and revocable sessions."""

from __future__ import annotations

from sqlalchemy import BigInteger, Boolean, CheckConstraint, ForeignKey, Index, Text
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
