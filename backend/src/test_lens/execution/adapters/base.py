"""Adapter contracts for isolated trial execution."""

from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass, field
from typing import Any

from test_lens.suites.registry import AdapterCapabilities


class StepFailure(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


@dataclass
class StepOutcome:
    status: str
    facts: dict[str, Any] = field(default_factory=dict)
    files: list[dict[str, str]] = field(default_factory=list)
    error_code: str | None = None
    diagnostics: dict[str, Any] | None = None
    media: list[dict[str, Any]] = field(default_factory=list)
    operations: list[dict[str, Any]] = field(default_factory=list)
    login_required: bool = False


class TrialEnvironment(ABC):
    @abstractmethod
    def execute(self, uses: str, role: str, args: dict[str, Any]) -> StepOutcome: ...


class EnvironmentAdapter(ABC):
    name: str

    @abstractmethod
    def validate_config(self, config: dict[str, Any]) -> None: ...

    @abstractmethod
    def capabilities(self) -> AdapterCapabilities: ...

    @abstractmethod
    def create_environment(
        self,
        build: dict[str, Any],
        config: dict[str, Any],
        target: dict[str, Any] | None = None,
    ) -> TrialEnvironment: ...
