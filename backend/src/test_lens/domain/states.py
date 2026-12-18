"""Canonical state enums shared by the database, worker and API layers."""

from __future__ import annotations

from enum import StrEnum


class RunState(StrEnum):
    QUEUED = "QUEUED"
    RUNNING = "RUNNING"
    CANCELLING = "CANCELLING"
    FINISHED = "FINISHED"
    CANCELLED = "CANCELLED"


class TrialState(StrEnum):
    READY = "READY"
    RUNNING = "RUNNING"
    DONE = "DONE"
    CANCELLED = "CANCELLED"


class AttemptState(StrEnum):
    ACTIVE = "ACTIVE"
    COMPLETED = "COMPLETED"
    EXPIRED = "EXPIRED"
    CANCELLED = "CANCELLED"


class Verdict(StrEnum):
    PASS = "PASS"
    FAIL = "FAIL"
    UNKNOWN = "UNKNOWN"


TERMINAL_RUN_STATES = frozenset({RunState.FINISHED, RunState.CANCELLED})
TERMINAL_TRIAL_STATES = frozenset({TrialState.DONE, TrialState.CANCELLED})
ACTIVE_RUN_STATES = frozenset({RunState.QUEUED, RunState.RUNNING})
