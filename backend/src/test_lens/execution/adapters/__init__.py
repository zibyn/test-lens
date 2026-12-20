from __future__ import annotations

from test_lens.execution.adapters.base import (
    EnvironmentAdapter,
    StepFailure,
    StepOutcome,
    TrialEnvironment,
)
from test_lens.execution.adapters.sandbox import SandboxAdapter

_sandbox: EnvironmentAdapter = SandboxAdapter()
ADAPTERS: dict[str, EnvironmentAdapter] = {_sandbox.name: _sandbox}


def get_adapter(name: str) -> EnvironmentAdapter | None:
    return ADAPTERS.get(name)


__all__ = [
    "ADAPTERS",
    "EnvironmentAdapter",
    "StepFailure",
    "StepOutcome",
    "TrialEnvironment",
    "get_adapter",
]
