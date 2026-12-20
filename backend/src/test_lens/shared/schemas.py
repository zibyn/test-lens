"""Shared Pydantic primitives and HTTP error envelope."""

from __future__ import annotations

from typing import Annotated, Any

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StrictStr,
    StringConstraints,
)

ID_PATTERN = r"^[A-Za-z][A-Za-z0-9_-]{0,63}$"
PATH_PATTERN = r"^(row|facts)(\.[A-Za-z][A-Za-z0-9_-]*)+$"
USES_PATTERN = r"^[a-z][a-z0-9_.-]*@[1-9][0-9]*$"

IdStr = Annotated[str, StringConstraints(pattern=ID_PATTERN)]
PathStr = Annotated[str, StringConstraints(pattern=PATH_PATTERN)]
UsesStr = Annotated[str, StringConstraints(pattern=USES_PATTERN)]


def _check_scalar(value: Any) -> Any:
    if value is None or type(value) in (bool, int, str):
        return value
    raise ValueError("值必须是整数、字符串、布尔或 null")


JsonScalar = Annotated[
    StrictBool | StrictInt | StrictStr | None,
    BeforeValidator(_check_scalar),
]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Error(StrictModel):
    code: str = Field(min_length=1)
    message: str = Field(min_length=1)
    field: str | None
    retryable: bool
