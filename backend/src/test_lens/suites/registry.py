"""Operation contracts: the port between suite definitions and execution adapters."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import Any

USES_PATTERN = re.compile(r"^[a-z][a-z0-9_.-]*@[1-9][0-9]*$")
PRESS_MODIFIERS = frozenset({"Control", "Shift", "Alt", "Meta"})
PRESS_KEYS = frozenset(
    {
        "Enter",
        "Tab",
        "Escape",
        "Backspace",
        "Delete",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
        "Space",
        "PageUp",
        "PageDown",
        *(f"F{index}" for index in range(1, 13)),
    }
)
MAX_FILL_VALUE_LENGTH = 1000
MAX_OPTION_TEXT_LENGTH = 200


def valid_key_sequence(key: Any) -> bool:
    if not isinstance(key, str) or not key or len(key) > 32:
        return False
    if any(ord(ch) < 0x20 or ord(ch) == 0x7F or ch.isspace() for ch in key):
        return False
    parts = key.split("+")
    if len(parts) > 4:
        return False
    main = parts[-1]
    if main not in PRESS_KEYS and not (len(main) == 1 and main.isascii() and main.isalnum()):
        return False
    modifiers: set[str] = set()
    for part in parts[:-1]:
        if part not in PRESS_MODIFIERS or part in modifiers:
            return False
        modifiers.add(part)
    return True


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
    arg_variants: tuple[dict[str, str], ...] = ()

    @property
    def uses(self) -> str:
        return f"{self.name}@{self.version}"

    def variants(self) -> tuple[dict[str, str], ...]:
        return self.arg_variants or (self.args,)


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
    for variant in spec.variants():
        if set(args) == set(variant) and all(
            _value_matches(t, args[key]) for key, t in variant.items()
        ):
            return True
    return False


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


_BROWSER_LOCATOR_VARIANTS = (
    {"role": "str", "name": "str"},
    {"testid": "str"},
    {"label": "str"},
    {"placeholder": "str"},
    {"role": "str", "name": "str", "nth": "int"},
    {"testid": "str", "nth": "int"},
    {"label": "str", "nth": "int"},
    {"placeholder": "str", "nth": "int"},
)


registry = Registry(
    [
        OpSpec(
            name="build.field",
            version=1,
            args={"field": "str"},
            outputs={"text": "str"},
            roles=frozenset({"reader"}),
            read_only=True,
        ),
        OpSpec(
            name="text.inspect",
            version=1,
            args={"text": "str"},
            outputs={"present": "bool", "length": "int"},
            roles=frozenset({"reader"}),
            read_only=True,
        ),
        OpSpec(
            name="catalog.lookup",
            version=1,
            args={"system_id": "str", "build_id": "str"},
            outputs={"found": "bool", "build": "scalar", "query": "json"},
            roles=frozenset({"reader"}),
            read_only=True,
        ),
        OpSpec(
            name="browser.open",
            version=1,
            args={"path": "str"},
            outputs={"url": "str"},
            roles=frozenset({"reader"}),
            read_only=True,
            pool="browser",
            max_timeout_ms=30_000,
        ),
        OpSpec(
            name="browser.click",
            version=1,
            args={"role": "str", "name": "str"},
            outputs={"clicked": "bool"},
            roles=frozenset({"reader"}),
            read_only=False,
            pool="browser",
            max_timeout_ms=15_000,
            arg_variants=(
                {"role": "str", "name": "str"},
                {"testid": "str"},
                {"label": "str"},
                {"placeholder": "str"},
                {"role": "str", "name": "str", "nth": "int"},
                {"testid": "str", "nth": "int"},
                {"label": "str", "nth": "int"},
                {"placeholder": "str", "nth": "int"},
            ),
        ),
        OpSpec(
            name="browser.read",
            version=1,
            args={"testid": "str"},
            outputs={"text": "str"},
            roles=frozenset({"reader"}),
            read_only=True,
            pool="browser",
            max_timeout_ms=15_000,
            arg_variants=(
                {"testid": "str"},
                {"role": "str", "name": "str"},
                {"label": "str"},
                {"placeholder": "str"},
                {"testid": "str", "nth": "int"},
                {"role": "str", "name": "str", "nth": "int"},
                {"label": "str", "nth": "int"},
                {"placeholder": "str", "nth": "int"},
            ),
        ),
        OpSpec(
            name="browser.fill",
            version=1,
            args={"role": "str", "name": "str", "value": "str"},
            outputs={"filled": "bool"},
            roles=frozenset({"reader"}),
            read_only=False,
            pool="browser",
            max_timeout_ms=15_000,
            arg_variants=(
                {"role": "str", "name": "str", "value": "str"},
                {"testid": "str", "value": "str"},
                {"label": "str", "value": "str"},
                {"placeholder": "str", "value": "str"},
                {"role": "str", "name": "str", "value": "str", "nth": "int"},
                {"testid": "str", "value": "str", "nth": "int"},
                {"label": "str", "value": "str", "nth": "int"},
                {"placeholder": "str", "value": "str", "nth": "int"},
            ),
        ),
        OpSpec(
            name="browser.press",
            version=1,
            args={"key": "str"},
            outputs={"pressed": "bool"},
            roles=frozenset({"reader"}),
            read_only=False,
            pool="browser",
            max_timeout_ms=15_000,
        ),
        OpSpec(
            name="browser.select",
            version=1,
            args={"role": "str", "name": "str", "value": "str"},
            outputs={"selected": "bool"},
            roles=frozenset({"reader"}),
            read_only=False,
            pool="browser",
            max_timeout_ms=15_000,
            arg_variants=tuple(
                {**variant, option: "str"}
                for variant in _BROWSER_LOCATOR_VARIANTS
                for option in ("value", "option_label")
            ),
        ),
        OpSpec(
            name="browser.check",
            version=1,
            args={"role": "str", "name": "str", "checked": "bool"},
            outputs={"checked": "bool"},
            roles=frozenset({"reader"}),
            read_only=False,
            pool="browser",
            max_timeout_ms=15_000,
            arg_variants=tuple(
                {**variant, "checked": "bool"} for variant in _BROWSER_LOCATOR_VARIANTS
            ),
        ),
        OpSpec(
            name="browser.hover",
            version=1,
            args={"role": "str", "name": "str"},
            outputs={"hovered": "bool"},
            roles=frozenset({"reader"}),
            read_only=True,
            pool="browser",
            max_timeout_ms=15_000,
            arg_variants=_BROWSER_LOCATOR_VARIANTS,
        ),
        OpSpec(
            name="browser.wait",
            version=1,
            args={"role": "str", "name": "str"},
            outputs={"waited": "bool"},
            roles=frozenset({"reader"}),
            read_only=True,
            pool="browser",
            max_timeout_ms=15_000,
            arg_variants=_BROWSER_LOCATOR_VARIANTS + ({"path": "str"},),
        ),
    ]
)
