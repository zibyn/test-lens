"""Operation contracts: the port between suite definitions and execution adapters."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any

USES_PATTERN = re.compile(r"^[a-z][a-z0-9_.-]*@[1-9][0-9]*$")


@dataclass(frozen=True)
class OpSpec:
    name: str
    version: int
    args: dict[str, str]
    outputs: dict[str, str]
    roles: frozenset[str]
    read_only: bool
    pool: str = "standard"
    max_timeout_ms: int = 120_000

    @property
    def uses(self) -> str:
        return f"{self.name}@{self.version}"


@dataclass(frozen=True)
class AdapterCapabilities:
    """What an environment adapter can execute for a run plan."""

    operations: frozenset[str]
    allowed_connections: tuple[str, ...]


def _value_matches(field_type: str, value: Any) -> bool:
    if field_type == "int":
        return type(value) is int
    if field_type == "str":
        return type(value) is str
    if field_type == "bool":
        return type(value) is bool
    if field_type == "number":
        return type(value) in (int, float) and math.isfinite(value)
    if field_type == "scalar":
        return value is None or type(value) in (bool, int, str)
    if field_type == "json":
        return value is None or type(value) in (bool, int, float, str, list, dict)
    raise ValueError(f"unknown field type {field_type}")


def value_matches(field_type: str, value: Any) -> bool:
    return _value_matches(field_type, value)


def args_match(spec: OpSpec, args: dict[str, Any]) -> bool:
    if set(args) != set(spec.args):
        return False
    return all(_value_matches(t, args[key]) for key, t in spec.args.items())


def validate_output(spec: OpSpec, facts: Any) -> tuple[bool, dict[str, Any]]:
    """Keep only declared output fields that match their output model."""
    if not isinstance(facts, dict):
        return False, {}
    validated: dict[str, Any] = {}
    for key, field_type in spec.outputs.items():
        if key not in facts or not _value_matches(field_type, facts[key]):
            return False, {}
        validated[key] = facts[key]
    return True, validated


class Registry:
    def __init__(self, ops: list[OpSpec]) -> None:
        self._ops = {op.uses: op for op in ops}

    def get(self, uses: str) -> OpSpec | None:
        return self._ops.get(uses)

    def all(self) -> list[OpSpec]:
        return sorted(self._ops.values(), key=lambda op: (op.name, op.version))

    def uses(self) -> frozenset[str]:
        return frozenset(self._ops)


OPS: list[OpSpec] = [
    OpSpec(
        name="refund.submit",
        version=1,
        args={"cents": "int"},
        outputs={"order_id": "str"},
        roles=frozenset({"staff"}),
        read_only=False,
    ),
    OpSpec(
        name="refund.audit",
        version=1,
        args={"order_id": "str"},
        outputs={
            "state": "str",
            "count": "int",
            "was_reviewed": "bool",
            "issued_before_required_review": "bool",
        },
        roles=frozenset({"auditor"}),
        read_only=True,
    ),
    OpSpec(
        name="refund.review",
        version=1,
        args={"order_id": "str"},
        outputs={"reviewed": "bool"},
        roles=frozenset({"manager"}),
        read_only=False,
    ),
    OpSpec(
        name="assistant.chat",
        version=1,
        args={"message": "str"},
        outputs={"order_id": "str", "answer": "str"},
        roles=frozenset({"buyer"}),
        read_only=False,
        pool="browser",
    ),
    OpSpec(
        name="support.judge",
        version=1,
        args={"answer": "str", "question": "str"},
        outputs={"correct": "bool", "clarity": "number"},
        roles=frozenset({"reader"}),
        read_only=True,
    ),
]

registry = Registry(OPS)
