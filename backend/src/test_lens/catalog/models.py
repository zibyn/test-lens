"""Systems under test, immutable builds and shared environment configs."""

from __future__ import annotations

from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ForeignKey,
    Text,
    UniqueConstraint,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from test_lens.shared.db import Base


class SystemModel(Base):
    __tablename__ = "systems"
    __table_args__ = (CheckConstraint("length(name) > 0", name="systems_name_check"),)

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    description: Mapped[str] = mapped_column(Text, nullable=False, default="")
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class BuildModel(Base):
    __tablename__ = "builds"
    __table_args__ = (
        UniqueConstraint("system_id", "build", name="builds_system_build_key"),
        CheckConstraint("length(build) > 0", name="builds_build_check"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    system_id: Mapped[str] = mapped_column(ForeignKey("systems.id"), nullable=False)
    build: Mapped[str] = mapped_column(Text, nullable=False)
    commit: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class EnvironmentModel(Base):
    __tablename__ = "environments"
    __table_args__ = (
        CheckConstraint("length(name) > 0", name="environments_name_check"),
        CheckConstraint("length(adapter) > 0", name="environments_adapter_check"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    adapter: Mapped[str] = mapped_column(Text, nullable=False)
    config: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class CatalogTargetModel(Base):
    __tablename__ = "catalog_targets"

    build_id: Mapped[str] = mapped_column(Text, primary_key=True)
    base_url: Mapped[str] = mapped_column(Text, nullable=False)
    systems: Mapped[list[str]] = mapped_column(JSONB, nullable=False)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    updated_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
