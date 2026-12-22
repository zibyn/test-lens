"""Read-only operations on the frozen build snapshot supplied to the worker."""

from __future__ import annotations

from typing import Any

from test_lens.execution.adapters.base import (
    EnvironmentAdapter,
    StepFailure,
    StepOutcome,
    TrialEnvironment,
)
from test_lens.suites.registry import (
    AdapterCapabilities,
    args_match,
    registry,
)


class SandboxEnvironment(TrialEnvironment):
    def __init__(self, build: dict[str, Any], config: dict[str, Any]) -> None:
        if config:
            raise StepFailure("INVALID_CONFIG")
        self.build = build

    def execute(self, uses: str, role: str, args: dict[str, Any]) -> StepOutcome:
        op = registry.get(uses)
        if op is None:
            raise StepFailure("UNKNOWN_OPERATOR")
        if role not in op.roles:
            raise StepFailure("ROLE_FORBIDDEN")
        if not args_match(op, args):
            raise StepFailure("INVALID_ARGS")
        if uses == "build.field@1":
            field = args["field"]
            if field not in {"id", "system_id", "build", "commit"}:
                raise StepFailure("INVALID_ARGS")
            # An explicitly unset commit is an empty field. A missing snapshot key is a gap.
            if field not in self.build:
                raise StepFailure("MISSING_INPUT")
            value = self.build[field]
            return StepOutcome("OK", {"text": "" if value is None else value})
        if uses == "text.inspect@1":
            text = args["text"].strip()
            return StepOutcome("OK", {"present": bool(text), "length": len(text)})
        raise StepFailure("UNKNOWN_OPERATOR")


class SandboxAdapter(EnvironmentAdapter):
    name = "sandbox"

    def validate_config(self, config: dict[str, Any]) -> None:
        if config:
            raise ValueError("sandbox 环境不接受配置项")

    def capabilities(self) -> AdapterCapabilities:
        return AdapterCapabilities(
            operations=frozenset({"build.field@1", "text.inspect@1"}),
            allowed_connections=("sandbox",),
        )

    def create_environment(
        self,
        build: dict[str, Any],
        config: dict[str, Any],
        target: dict[str, Any] | None = None,
    ) -> SandboxEnvironment:
        if target is not None:
            raise ValueError("sandbox 环境不接受目标配置")
        return SandboxEnvironment(build, config)
