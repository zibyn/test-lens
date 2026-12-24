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
        CheckConstraint(
            "(source_exploration_id IS NULL) = (source_review_id IS NULL)",
            name="suite_versions_source_check",
        ),
        CheckConstraint(
            "request_sha IS NULL OR length(request_sha) = 64",
            name="suite_versions_request_sha_check",
        ),
        Index("suite_versions_history", "suite_id", text("version DESC")),
    )

    suite_id: Mapped[str] = mapped_column(ForeignKey("suites.id"), primary_key=True)
    version: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(Text, nullable=False)
    spec: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    source_exploration_id: Mapped[str | None] = mapped_column(
        ForeignKey("explorations.id"), nullable=True
    )
    source_review_id: Mapped[str | None] = mapped_column(
        ForeignKey("exploration_reviews.id"), nullable=True
    )
    request_key: Mapped[str | None] = mapped_column(Text, unique=True, nullable=True)
    request_sha: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)


class SuiteDraftModel(Base):
    __tablename__ = "suite_drafts"
    __table_args__ = (
        CheckConstraint(
            "kind IN ('checklist', 'discovery', 'manual')", name="suite_drafts_kind_check"
        ),
        CheckConstraint("revision >= 1", name="suite_drafts_revision_check"),
        CheckConstraint("base_version >= 0", name="suite_drafts_base_version_check"),
        CheckConstraint(
            "published_version IS NULL OR published_version >= 1",
            name="suite_drafts_published_version_check",
        ),
        CheckConstraint(
            "(source_exploration_id IS NULL) = (source_review_id IS NULL)",
            name="suite_drafts_source_check",
        ),
        Index("suite_drafts_updated", "updated_ms", "id"),
        Index("suite_drafts_source", "source_exploration_id"),
    )

    id: Mapped[str] = mapped_column(Text, primary_key=True)
    kind: Mapped[str] = mapped_column(Text, nullable=False)
    content: Mapped[dict[str, Any]] = mapped_column(JSONB, nullable=False)
    target_suite_id: Mapped[str] = mapped_column(Text, nullable=False)
    owner_user_id: Mapped[str | None] = mapped_column(
        ForeignKey("users.id", name="suite_drafts_owner_user_id_fkey"), nullable=True
    )
    base_version: Mapped[int] = mapped_column(Integer, nullable=False)
    revision: Mapped[int] = mapped_column(Integer, nullable=False)
    source_exploration_id: Mapped[str | None] = mapped_column(
        ForeignKey("explorations.id"), nullable=True
    )
    source_review_id: Mapped[str | None] = mapped_column(
        ForeignKey("exploration_reviews.id"), nullable=True
    )
    published_version: Mapped[int | None] = mapped_column(Integer, nullable=True)
    created_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
    updated_ms: Mapped[int] = mapped_column(BigInteger, nullable=False)
