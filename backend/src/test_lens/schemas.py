import unicodedata
import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator

from test_lens.models import RunStatus

RunName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class RunCreate(BaseModel):
    name: RunName = Field(description="评测运行名称")

    @field_validator("name")
    @classmethod
    def reject_control_chars(cls, value: str) -> str:
        if any(unicodedata.category(ch) == "Cc" for ch in value):
            raise ValueError("名称不能包含控制字符")
        return value


class RunRead(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str
    status: RunStatus
    report_key: str | None
    summary: dict[str, Any] | None
    error: str | None
    created_at: datetime
    started_at: datetime | None
    finished_at: datetime | None


class HealthCheck(BaseModel):
    ok: bool
    detail: str | None = None


class HealthResponse(BaseModel):
    status: Literal["ok", "degraded"]
    checks: dict[str, HealthCheck]
