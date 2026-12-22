from __future__ import annotations

from test_lens.execution.adapters.base import (
    EnvironmentAdapter,
    StepFailure,
    StepOutcome,
    TrialEnvironment,
)
from test_lens.execution.adapters.browser import BrowserAdapter
from test_lens.execution.adapters.catalog import CatalogAdapter
from test_lens.execution.adapters.sandbox import SandboxAdapter

_sandbox: EnvironmentAdapter = SandboxAdapter()
_catalog: EnvironmentAdapter = CatalogAdapter()
_browser: EnvironmentAdapter = BrowserAdapter()
ADAPTERS: dict[str, EnvironmentAdapter] = {
    _sandbox.name: _sandbox,
    _catalog.name: _catalog,
    _browser.name: _browser,
}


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
