"""Suite identity and immutable suite versions."""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Index,
    Integer,
    Text,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from test_lens.shared.db import Base


class SuiteModel(Base):
    __tablename__ = "suites"

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class SuiteVersionModel(Base):
    __tablename__ = "suite_versions"
    __table_args__ = (
        CheckConstraint("version >= 1", name="suite_versions_version_check"),
        Index("suite_versions_history", "suite_id", text("version DESC")),
    )

    suite_id: Mapped[str] = mapped_column(ForeignKey("suites.id"), primary_key=True)
    version: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    spec: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
