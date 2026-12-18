"""Domain-level validation errors, independent of HTTP."""

from __future__ import annotations


class CompileError(Exception):
    """A definition or run request cannot be compiled."""

    def __init__(self, code: str, message: str, field: str | None = None) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.field = field


class ProtocolError(Exception):
    """Malformed message or output model from an execution process."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
