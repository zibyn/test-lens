"""Request and response models for systems, builds and environments."""

from __future__ import annotations

from typing import Any

from pydantic import Field, model_validator

from test_lens.shared.schemas import IdStr, StrictModel


class SystemCreate(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    description: str = ""


class SystemPatch(StrictModel):
    name: str | None = Field(default=None, min_length=1)
    description: str | None = None

    @model_validator(mode="before")
    @classmethod
    def _reject_explicit_nulls(cls, data: Any) -> Any:
        if isinstance(data, dict):
            for key in ("name", "description"):
                if key in data and data[key] is None:
                    raise ValueError(f"{key} 不能为 null")
        return data

    @model_validator(mode="after")
    def _require_field(self) -> SystemPatch:
        if self.name is None and self.description is None:
            raise ValueError("至少需要修改一个字段")
        return self


class System(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    description: str
    created_ms: int = Field(ge=0)


class SystemList(StrictModel):
    items: list[System]
    total: int = Field(ge=0)


class BuildCreate(StrictModel):
    build: str = Field(min_length=1)
    commit: str | None = None


class Build(StrictModel):
    id: IdStr
    system_id: IdStr
    build: str = Field(min_length=1)
    commit: str | None
    created_ms: int = Field(ge=0)


class BuildList(StrictModel):
    items: list[Build]
    total: int = Field(ge=0)


class EnvironmentCreate(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    adapter: IdStr
    config: dict[str, Any] = Field(default_factory=dict)


class Environment(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    adapter: IdStr
    config: dict[str, Any]
    created_ms: int = Field(ge=0)


class EnvironmentList(StrictModel):
    items: list[Environment]
    total: int = Field(ge=0)


class CatalogTargetCreate(StrictModel):
    build_id: str
    base_url: str
    systems: list[str]


class CatalogTargetUpdate(StrictModel):
    build_id: str | None = None
    base_url: str
    systems: list[str]


class CatalogTarget(StrictModel):
    build_id: str
    base_url: str
    systems: list[str]
    created_ms: int = Field(ge=0)
    updated_ms: int = Field(ge=0)


class CatalogTargetList(StrictModel):
    items: list[CatalogTarget]
    total: int = Field(ge=0)
