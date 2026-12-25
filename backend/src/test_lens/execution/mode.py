"""Pure derivation of the execution mode required by suite steps."""

from __future__ import annotations

from collections.abc import Iterable
from enum import StrEnum
from typing import Any


class ExecutionMode(StrEnum):
    SANDBOX = "sandbox"
    CATALOG = "catalog"
    BROWSER = "browser"


class MixedExecutionModesError(ValueError):
    """The selected steps cannot run under a single execution mode."""


def execution_mode_for_operations(operations: Iterable[str]) -> ExecutionMode | None:
    """Return the single execution mode implied by step operations, or None when empty."""
    modes: set[ExecutionMode] = set()
    for uses in operations:
        if uses.startswith("browser."):
            modes.add(ExecutionMode.BROWSER)
        elif uses.startswith("catalog."):
            modes.add(ExecutionMode.CATALOG)
        else:
            modes.add(ExecutionMode.SANDBOX)
    if not modes:
        return None
    if len(modes) > 1:
        raise MixedExecutionModesError("选中的步骤需要多种执行方式，不能在同一次运行中执行")
    return next(iter(modes))


def manifest_execution_mode(plan: dict[str, Any]) -> str | None:
    """Read the frozen execution mode, falling back to legacy environment snapshots."""
    mode = plan.get("execution_mode")
    if isinstance(mode, str):
        return mode
    environment = plan.get("environment")
    if isinstance(environment, dict):
        adapter = environment.get("adapter")
        if isinstance(adapter, str):
            return adapter
    return None
