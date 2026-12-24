"""Hosted exploration worker runner: model suggestions + isolated browser actions."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import time
from typing import Any, Literal
from urllib.parse import urljoin, urlsplit

from pydantic import ValidationError

from test_lens.browser_handoff import end_login, fetch_login, open_login_wait
from test_lens.config import settings
from test_lens.execution.adapters.browser import (
    ExecutorClientError,
    HostedExecutorClient,
    call_site_hook,
    hook_dataset_id,
)
from test_lens.exploration import model as model_client
from test_lens.exploration.access import ExplorationAccessError, authorize_execution_target
from test_lens.exploration.execution import (
    ExplorationInteractionSnapshot,
    ExplorationLease,
    ExplorationOutcome,
    PendingExplorationArtifact,
    claim_next_exploration,
    close_exploration_browser_session,
    commit_exploration_result,
    create_exploration_interaction,
    fetch_execution_state,
    fetch_exploration_interaction,
    mark_exploration_dispatched,
    open_exploration_browser_session,
    renew_exploration_lease,
    resolve_exploration_interaction,
    resume_exploration_execution,
    touch_exploration_browser_session,
    update_exploration_progress,
)
from test_lens.exploration.model import (
    AskUserValidationError,
    ClarificationQuestion,
    ModelFailure,
    ModelReply,
    normalize_question,
    validate_ask_user_action,
)
from test_lens.exploration.models import ExplorationRequestModel
from test_lens.identity import target_service
from test_lens.identity.credentials import LoginCredentialError
from test_lens.identity.targets import TargetConfig
from test_lens.shared import storage
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.evidence import Evidence
from test_lens.shared.ids import new_id
from test_lens.suites.registry import (
    MAX_FILL_VALUE_LENGTH,
    MAX_OPTION_TEXT_LENGTH,
    valid_key_sequence,
)

logger = logging.getLogger(__name__)

HOSTED_ROLES = frozenset(
    {
        "button",
        "link",
        "summary",
        "checkbox",
        "radio",
        "tab",
        "menuitem",
        "textbox",
        "searchbox",
        "combobox",
    }
)
TESTID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
MAX_RECENT_ACTIONS = 6
MAX_INTERNAL_ACTIONS = 24
RECENT_ACTION_TARGET_LIMIT = 160
RECENT_ACTION_TEXT_LIMIT = 300
RECENT_ACTION_FAILURE_LIMIT = 200
RECENT_ACTION_PATH_LIMIT = 200
MAX_TIMELINE_ENTRIES = 100
REROUTE_HINT = "连续两次动作没有带来页面进展，请换一种做法或重新观察，不要重复相同动作。"
WRITE_ACTIONS = frozenset({"click", "fill", "press", "select", "check"})
PURE_OBSERVATION_ACTIONS = frozenset({"read", "wait"})
UNEXECUTED_OBSERVATION_CODES = frozenset({"TARGET_NOT_FOUND", "TARGET_AMBIGUOUS", "WAIT_TIMEOUT"})
PRE_EXECUTION_WRITE_CODES = frozenset({"TARGET_NOT_FOUND", "TARGET_AMBIGUOUS"})
DENIED_CODES = frozenset(
    {
        "DENIED_PATH",
        "OUT_OF_SCOPE_ORIGIN",
        "NETWORK_OUT_OF_SCOPE",
        "SENSITIVE_ACTION_DENIED",
        "UNCLASSIFIED_CONTROL_DENIED",
        "GRANT_NOT_AUTHORIZED",
        "INVALID_ACTION",
        "INVALID_URL",
        "DISALLOWED_LINK",
        "PAGE_NOT_ALLOWED",
        "NOT_OPENED",
    }
)


def _clip(value: Any, max_len: int, *, multiline: bool = False) -> str:
    if not isinstance(value, str):
        return ""
    chars = []
    for ch in value:
        code = ord(ch)
        if code < 0x20 and not (multiline and ch in "\n"):
            if ch in "\t\r\n":
                chars.append(" ")
            continue
        if code == 0x7F:
            continue
        chars.append(ch)
    text = ("".join(chars) if multiline else " ".join("".join(chars).split())).strip()
    return text[:max_len]


def _bounded_reason(value: Any, fallback: str, max_len: int = 500) -> str:
    text = _clip(value, max_len)
    return text or fallback


def _display_path(value: Any, max_len: int = RECENT_ACTION_PATH_LIMIT) -> str:
    text = _clip(value, 2048)
    if "?" in text:
        base = text.split("?", 1)[0]
        text = f"{base}?[redacted]"
    return text[:max_len]


def _stable_locator_key(locator: Any) -> dict[str, Any] | None:
    if not isinstance(locator, dict):
        return None
    key = {
        name: locator.get(name)
        for name in ("testid", "role", "name", "label", "placeholder")
        if isinstance(locator.get(name), str) and locator.get(name)
    }
    return key or None


def _stable_target_description(target_display: Any, locator: Any) -> str:
    stable = _stable_locator_key(locator)
    if stable is not None:
        if stable.get("testid"):
            text = f"testid={stable['testid']}"
        elif stable.get("role"):
            text = f"role={stable['role']} name={stable.get('name', '')}"
        elif stable.get("label"):
            text = f"label={stable['label']}"
        else:
            text = f"placeholder={stable.get('placeholder', '')}"
    else:
        text = _display_path(target_display)
    return _clip(text, RECENT_ACTION_TARGET_LIMIT) or "page"


def _page_state(page: Any) -> dict[str, Any]:
    if not isinstance(page, dict):
        return {"path": "/", "title": "", "text": "", "controls": []}
    controls = []
    raw_elements = page.get("elements")
    if isinstance(raw_elements, list):
        for element in raw_elements[:80]:
            if not isinstance(element, dict):
                continue
            options = None
            raw_options = element.get("options")
            if isinstance(raw_options, list):
                options = [
                    [option.get("value"), option.get("label")]
                    for option in raw_options[:20]
                    if isinstance(option, dict)
                ]
            entry: dict[str, Any] = {
                "target": _stable_locator_key(element.get("target")),
                "tag": element.get("tag"),
                "type": element.get("type"),
                "label": element.get("label"),
                "placeholder": element.get("placeholder"),
                "href_path": element.get("href_path"),
                "disabled": bool(element.get("disabled")),
                "readonly": bool(element.get("readonly")),
            }
            if isinstance(element.get("checked"), bool):
                entry["checked"] = element["checked"]
            if isinstance(element.get("has_value"), bool):
                entry["has_value"] = element["has_value"]
            if options is not None:
                entry["options"] = options
            controls.append(entry)
    controls.sort(key=lambda item: json.dumps(item, ensure_ascii=False, sort_keys=True))
    return {
        "path": page.get("path") or "/",
        "title": page.get("title") or "",
        "text": page.get("text") or "",
        "controls": controls,
    }


def _page_change_summary(before_page: Any, after_page: Any) -> dict[str, Any]:
    after = _page_state(after_page)
    if not isinstance(before_page, dict):
        return {"changed": True, "path": _display_path(after["path"]), "parts": ["open"]}
    before = _page_state(before_page)
    parts = [
        name
        for name in ("path", "title", "text", "controls")
        if before.get(name) != after.get(name)
    ]
    change: dict[str, Any] = {
        "changed": bool(parts),
        "path": _display_path(after["path"]),
        "parts": parts,
    }
    return change


_SENSITIVE_TEXT_PATTERNS = (
    re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]+"),
    re.compile(r"(?i)\b(?:sid-[A-Za-z0-9_-]+|LOGIN-REDIRECT-SECRET[A-Za-z0-9_-]*)\b"),
    re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"),
    re.compile(r"(?i)\b[A-Za-z0-9_-]*SECRET[A-Za-z0-9_-]*\b"),
)


def _sanitize_text(value: Any, max_len: int, *, multiline: bool = False) -> str:
    text = _clip(value, max_len * 2, multiline=multiline)
    for pattern in _SENSITIVE_TEXT_PATTERNS:
        if pattern.groups:
            text = pattern.sub(r"\1[redacted]", text)
        else:
            text = pattern.sub("[redacted]", text)
    return text[:max_len]


def _state_signature(page: Any) -> str:
    return json.dumps(_page_state(page), ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _action_signature(
    action_name: str,
    action: dict[str, Any],
    locator: dict[str, Any] | None,
    target_display: Any,
) -> str:
    payload: dict[str, Any] = {"action": action_name}
    path = action.get("path")
    if isinstance(path, str) and path:
        payload["path"] = _display_path(path)
    elif locator is not None:
        payload["target"] = _stable_locator_key(locator)
    else:
        payload["target"] = _display_path(target_display)
    if action_name == "press" and isinstance(action.get("key"), str):
        payload["key"] = action["key"]
    if action_name in ("fill", "select") and isinstance(action.get("value"), str):
        payload["value"] = action["value"]
    if action_name == "select" and isinstance(action.get("label"), str):
        payload["label"] = action["label"]
    if action_name == "check":
        payload["checked"] = action.get("checked") is True
    return json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def normalize_timeline(entries: list[dict[str, Any]]) -> list[dict[str, Any]]:
    ordered = sorted(entries, key=lambda item: int(item.get("seq", 0)))
    result: list[dict[str, Any]] = []
    seen: set[tuple[Any, ...]] = set()
    for item in ordered:
        key = (
            item.get("kind"),
            item.get("action"),
            item.get("target"),
            item.get("detail"),
            item.get("evidence_step"),
        )
        if key in seen:
            continue
        seen.add(key)
        kind = item.get("kind")
        if kind not in ("action", "notice", "stop"):
            kind = "notice"
        entry: dict[str, Any] = {
            "seq": len(result) + 1,
            "kind": kind,
            "action": _clip(item.get("action"), 60) or "event",
            "target": _sanitize_text(item.get("target"), 240),
            "detail": _sanitize_text(item.get("detail"), 600),
        }
        step = item.get("evidence_step")
        if isinstance(step, int) and step > 0:
            entry["evidence_step"] = step
        result.append(entry)
    if len(result) > MAX_TIMELINE_ENTRIES:
        result = result[-MAX_TIMELINE_ENTRIES:]
        for index, item in enumerate(result, start=1):
            item["seq"] = index
    return result


def _valid_target(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    keys = set(raw)
    has_nth = "nth" in keys
    base = keys - {"nth"}
    normalized: dict[str, Any] | None = None
    if base == {"testid"}:
        testid = raw.get("testid")
        if isinstance(testid, str) and TESTID_PATTERN.match(testid):
            normalized = {"testid": testid}
    elif base == {"role", "name"}:
        role = raw.get("role")
        name = raw.get("name")
        if (
            isinstance(role, str)
            and role in HOSTED_ROLES
            and isinstance(name, str)
            and 0 < len(name.strip()) <= 120
            and _clip(name, 121) == name.strip()
        ):
            normalized = {"role": role, "name": name}
    elif base == {"label"}:
        label = raw.get("label")
        if (
            isinstance(label, str)
            and 0 < len(label.strip()) <= 120
            and _clip(label, 121) == label.strip()
        ):
            normalized = {"label": label}
    elif base == {"placeholder"}:
        placeholder = raw.get("placeholder")
        if (
            isinstance(placeholder, str)
            and 0 < len(placeholder.strip()) <= 120
            and _clip(placeholder, 121) == placeholder.strip()
        ):
            normalized = {"placeholder": placeholder}
    if normalized is None:
        return None
    if has_nth:
        nth = raw.get("nth")
        if type(nth) is not int or nth < 0 or nth > 9999:
            return None
        normalized["nth"] = nth
    return normalized


class _Cancelled(Exception):
    pass


class _Paused(Exception):
    pass


class _LeaseLost(Exception):
    pass


class _ExecutorLost(Exception):
    pass


class _DeadlineReached(Exception):
    pass


class _AccessDenied(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class _ExecutorFailure(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code
        self.message = message or code


class _ResultStopped(Exception):
    def __init__(self, stop_reason: str, code: str, detail: str) -> None:
        super().__init__(detail or code)
        self.stop_reason = stop_reason
        self.code = code
        self.detail = detail


class HostedExplorationRunner:
    def __init__(self, lease: ExplorationLease, request: ExplorationRequestModel) -> None:
        self.lease = lease
        self.request = request
        self.budget = request.budget if isinstance(request.budget, dict) else {}
        self.max_steps = int(self.budget.get("max_steps", 8))
        self.max_model_calls = int(self.budget.get("max_model_calls", 8))
        self.max_duration_ms = int(self.budget.get("max_duration_ms", 120_000))
        raw_auto = self.budget.get("max_auto_duration_ms")
        self.split_time_budget = type(raw_auto) is int
        if self.split_time_budget:
            auto_budget = int(self.budget["max_auto_duration_ms"])
            self.auto_budget_ms = max(1, min(auto_budget, self.max_duration_ms))
            self.manual_budget_ms: int | None = max(0, self.max_duration_ms - self.auto_budget_ms)
        else:
            self.auto_budget_ms = self.max_duration_ms
            self.manual_budget_ms = None
        self.manual_used_ms = 0
        self.wait_started_ms: int | None = None
        self.task_id = f"{lease.request_id}:explore"
        self.client = HostedExecutorClient(
            settings.browser_executor_url, settings.browser_executor_token, timeout_ms=30_000
        )
        self.session_id: str | None = None
        self.seq = 0
        self.deadline_ms: int | None = None
        self.lease_until_ms: int | None = None
        self.started_wall = now_ms()
        self.target: TargetConfig | None = None
        self.executor_version: str | None = None
        self.model_version: str | None = None
        self.model_calls = 0
        self.steps_executed = 0
        self.last_action: str | None = None
        self.current_path = "/"
        self.evidence: list[dict[str, Any]] = []
        self.missing_evidence: list[str] = []
        self.artifacts: list[PendingExplorationArtifact] = []
        self.staged_keys: list[str] = []
        self.session_stopped = False
        self.session_row_opened = False
        self.dispatched = False
        self.io_lock = asyncio.Lock()
        self.cancel_event = asyncio.Event()
        self.lost_event = asyncio.Event()
        self.pause_event = asyncio.Event()
        self.done_event = asyncio.Event()
        self.monitor_task: asyncio.Task[None] | None = None
        self.executor_lost = False
        self.db_lease_lost = False
        self.deadline_reached = False
        self.hooks: tuple[str, str] | None = None
        self.dataset_id: str | None = None
        self.reset_ok = False
        self.cleanup_attempted = False
        self.session_established = False
        self._current_page: dict[str, Any] | None = None
        self._pending_action: dict[str, Any] | None = None
        self._recent_actions: list[dict[str, Any]] = []
        self._timeline: list[dict[str, Any]] = []
        self._no_progress_streak = 0
        self._no_progress_observations: list[dict[str, Any]] = []
        self._last_reads: dict[str, str] = {}
        self._action_feedback_override: str | None = None
        self._clarifications: list[dict[str, str]] = []
        self._answered_questions: set[str] = set()
        self._pending_interaction_id: str | None = None
        self._manual_resume_feedback: str | None = None
        self._manual_cancel_state: dict[str, Any] | None = None

    def _login_supported(self) -> bool:
        return self.target is not None and self.target.login is not None

    def _auto_login_enabled(self) -> bool:
        return (
            self.target is not None
            and self.target.login_mode == "auto"
            and self.target.login is not None
            and self.target.login.auto is not None
        )

    async def _auto_login(self, action_name: str | None) -> ExplorationOutcome | None:
        if self.session_id is None or self.deadline_ms is None:
            raise _ExecutorFailure("EXECUTOR_UNAVAILABLE", "浏览器会话尚未准备")
        if self.target is None or self.target.login is None or self.target.login.auto is None:
            raise _ExecutorFailure("LOGIN_NOT_CONFIGURED", "站点未配置自动登录策略")
        assert self.session_id is not None
        try:
            credential = await target_service.resolve_login_credential(
                self.target.login.auto.credential_ref
            )
        except LoginCredentialError as exc:
            message = f"自动登录凭据不可用：{exc.message}"
            self._add_missing(message)
            self._record_policy(action_name, "LOGIN_REQUIRED", exc.code, message)
            return self._outcome("LOGIN_REQUIRED", exc.code)
        try:
            data = await self._wait(
                asyncio.to_thread(
                    self.client.login_auto,
                    self.session_id,
                    {
                        "task_id": self.task_id,
                        "epoch": self.lease.epoch,
                        "credentials": {
                            "username": credential.username,
                            "password": credential.password,
                        },
                    },
                ),
                honor_pause=True,
            )
        except ExecutorClientError as exc:
            code = exc.code or "LOGIN_FAILED"
            message = f"自动登录执行失败：{exc.message}"
            self._add_missing(message)
            self._record_policy(action_name, "LOGIN_REQUIRED", code, message)
            return self._outcome("LOGIN_REQUIRED", code)
        if (
            not isinstance(data, dict)
            or data.get("session_id") != self.session_id
            or data.get("task_id") != self.task_id
            or data.get("epoch") != self.lease.epoch
        ):
            raise _ExecutorFailure("PROTOCOL_ERROR", "浏览器执行器自动登录响应不匹配")
        if data.get("ok") is True and data.get("verified") is True:
            self._append_timeline("notice", "auto_login", "", "自动登录并身份核验完成")
            return None
        raw_code = data.get("code")
        code = raw_code if isinstance(raw_code, str) and raw_code else "LOGIN_FAILED"
        detail = _bounded_reason(data.get("detail"), "自动登录失败")
        message = f"自动登录失败（{code}）：{detail}"
        self._add_missing(message)
        self._record_policy(action_name, "LOGIN_REQUIRED", code, message)
        return self._outcome("LOGIN_REQUIRED", code)

    async def _resolve_login(
        self, action_name: str
    ) -> tuple[ExplorationOutcome | None, dict[str, Any] | None]:
        if self._auto_login_enabled():
            outcome = await self._auto_login(action_name)
            if outcome is not None:
                return outcome, None
            return await self._after_login_resume(action_name, include_screenshot=True)
        await self._enter_login_wait()
        return await self._after_login_resume(action_name)

    async def _enter_login_wait(self) -> None:
        if self.session_id is None or self.deadline_ms is None:
            raise _ExecutorFailure("EXECUTOR_UNAVAILABLE", "浏览器会话尚未准备")
        now_wall = now_ms()
        _, _, manual_remaining = self._remaining_time(now_wall)
        wait_limit = settings.browser_login_wait_timeout_ms
        if manual_remaining is not None:
            wait_limit = min(wait_limit, manual_remaining)
        if wait_limit <= 0:
            await self._stop_session("login_timeout")
            raise _ResultStopped("LOGIN_REQUIRED", "LOGIN_TIMEOUT", "登录等待超时")
        wait_expires = min(
            now_wall + wait_limit,
            max(now_wall + 1, self.deadline_ms - 1),
        )
        snapshot = await open_login_wait(
            session_id=self.session_id,
            task_id=self.task_id,
            kind="exploration",
            owner_user_id=self.lease.owner_user_id,
            epoch=self.lease.epoch,
            deadline_ms=self.deadline_ms,
            wait_expires_ms=wait_expires,
            now=now_wall,
        )
        self.wait_started_ms = snapshot.wait_started_ms
        self._append_timeline("notice", "wait_login", "", "等待人工登录")
        await self._persist_progress()
        self._add_missing("人工登录等待，未保存登录页面内容或截图")
        last_permission = 0.0
        try:
            while True:
                if self.cancel_event.is_set():
                    await end_login(self.session_id, "cancelled", "CANCELLED", now_ms())
                    raise _Cancelled()
                if self.deadline_reached:
                    await end_login(self.session_id, "expired", "LOGIN_TIMEOUT", now_ms())
                    raise _DeadlineReached()
                if self.lost_event.is_set():
                    reason = "EXECUTOR_LOST" if self.executor_lost else "LEASE_LOST"
                    await end_login(self.session_id, "cancelled", reason, now_ms())
                    if self.db_lease_lost:
                        raise _LeaseLost()
                    if self.executor_lost:
                        raise _ExecutorLost()
                    raise _LeaseLost()
                row = await fetch_login(self.session_id)
                if row is None:
                    raise _ExecutorFailure("LOGIN_STATE_LOST", "登录状态丢失")
                if row.state == "verified":
                    return
                if row.state == "expired":
                    raise _ResultStopped(
                        "LOGIN_REQUIRED", row.reason or "LOGIN_TIMEOUT", "登录等待超时"
                    )
                if row.state == "cancelled":
                    if row.reason == "AUTHORIZATION_DENIED":
                        raise _AccessDenied("TARGET_NOT_AUTHORIZED", "站点授权已撤销")
                    raise _Cancelled()
                current = now_ms()
                if current >= row.wait_expires_ms:
                    await end_login(self.session_id, "expired", "LOGIN_TIMEOUT", current)
                    await self._stop_session("login_timeout")
                    raise _ResultStopped("LOGIN_REQUIRED", "LOGIN_TIMEOUT", "登录等待超时")
                if time.monotonic() - last_permission >= 0.5:
                    last_permission = time.monotonic()
                    try:
                        await self._require_permission()
                    except _AccessDenied as exc:
                        await end_login(self.session_id, "cancelled", exc.code, current)
                        await self._stop_session("authorization_denied")
                        raise
                await asyncio.sleep(0.08)
        finally:
            ended = now_ms()
            if self.wait_started_ms is not None:
                if self.split_time_budget:
                    self.manual_used_ms += max(0, ended - self.wait_started_ms)
                self.wait_started_ms = None
                await self._persist_progress()

    def _record_interaction(
        self,
        question: ClarificationQuestion,
        intent: str,
        answer: str | None = None,
    ) -> None:
        step_no = len(self.evidence) + 1
        facts: dict[str, Any] = {
            "action": "ask_user",
            "intent": intent,
            "question": _sanitize_text(question.question, 300),
        }
        if answer:
            facts["answer"] = _sanitize_text(answer, 300, multiline=True)
        try:
            entry = Evidence.model_validate(
                {
                    "source": "interaction",
                    "step": step_no,
                    "object": (self.current_path or "/")[:256],
                    "observed_at_ms": now_ms(),
                    "facts": facts,
                    "attachment_ref": None,
                    "missing_reason": None,
                }
            ).model_dump(mode="json")
        except ValidationError:
            return
        self.evidence.append(entry)

    async def _wait_for_clarification(
        self, question: ClarificationQuestion
    ) -> ExplorationInteractionSnapshot:
        if self.session_id is None or self.deadline_ms is None:
            raise _ExecutorFailure("EXECUTOR_UNAVAILABLE", "浏览器会话尚未准备")
        now_wall = now_ms()
        _, _, manual_remaining = self._remaining_time(now_wall)
        wait_limit = settings.exploration_question_wait_timeout_ms
        if manual_remaining is not None:
            wait_limit = min(wait_limit, manual_remaining)
        if wait_limit <= 0:
            raise _ResultStopped("BUDGET_EXHAUSTED", "DURATION_EXCEEDED", "超过人工等待预算")
        wait_expires = min(now_wall + wait_limit, max(now_wall + 1, self.deadline_ms - 1))
        interaction_id = new_id("int")
        created = await create_exploration_interaction(
            self.lease,
            interaction_id=interaction_id,
            kind="question",
            question=question.question,
            reason=question.reason,
            options=list(question.options),
            expires_ms=wait_expires,
            now_ms_value=now_wall,
        )
        if not created:
            if self.cancel_event.is_set():
                raise _Cancelled()
            if self.lost_event.is_set():
                if self.db_lease_lost:
                    raise _LeaseLost()
                if self.executor_lost:
                    raise _ExecutorLost()
                raise _LeaseLost()
            raise _ExecutorFailure("INTERACTION_STATE_LOST", "补充信息交互状态丢失")
        self._pending_interaction_id = interaction_id
        self._append_timeline("notice", "ask_user", "", "等待补充信息")
        self.wait_started_ms = now_wall
        await self._persist_progress()
        last_permission = 0.0
        try:
            while True:
                if self.cancel_event.is_set():
                    await resolve_exploration_interaction(
                        interaction_id, self.lease, state="CANCELLED", now_ms_value=now_ms()
                    )
                    raise _Cancelled()
                if self.deadline_reached:
                    await resolve_exploration_interaction(
                        interaction_id, self.lease, state="EXPIRED", now_ms_value=now_ms()
                    )
                    raise _DeadlineReached()
                if self.lost_event.is_set():
                    await resolve_exploration_interaction(
                        interaction_id, self.lease, state="CANCELLED", now_ms_value=now_ms()
                    )
                    reason = "EXECUTOR_LOST" if self.executor_lost else "LEASE_LOST"
                    logger.info("exploration clarification interrupted: %s", reason)
                    if self.db_lease_lost:
                        raise _LeaseLost()
                    if self.executor_lost:
                        raise _ExecutorLost()
                    raise _LeaseLost()
                row = await fetch_exploration_interaction(interaction_id)
                if row is None:
                    raise _ExecutorFailure("INTERACTION_STATE_LOST", "补充信息交互状态丢失")
                if row.state in ("ANSWERED", "ENDED"):
                    return row
                if row.state == "EXPIRED":
                    raise _ResultStopped(
                        "USER_INPUT_REQUIRED", "QUESTION_TIMEOUT", "等待补充信息超时"
                    )
                if row.state == "CANCELLED":
                    raise _Cancelled()
                current = now_ms()
                if current >= row.expires_ms:
                    expired = await resolve_exploration_interaction(
                        interaction_id, self.lease, state="EXPIRED", now_ms_value=current
                    )
                    if not expired:
                        row = await fetch_exploration_interaction(interaction_id)
                        if row is not None and row.state in ("ANSWERED", "ENDED"):
                            return row
                    raise _ResultStopped(
                        "USER_INPUT_REQUIRED", "QUESTION_TIMEOUT", "等待补充信息超时"
                    )
                if time.monotonic() - last_permission >= 0.5:
                    last_permission = time.monotonic()
                    try:
                        await self._require_permission()
                    except _AccessDenied:
                        await resolve_exploration_interaction(
                            interaction_id, self.lease, state="CANCELLED", now_ms_value=current
                        )
                        raise
                await asyncio.sleep(0.05)
        finally:
            ended = now_ms()
            if self.wait_started_ms is not None:
                if self.split_time_budget:
                    self.manual_used_ms += max(0, ended - self.wait_started_ms)
                self.wait_started_ms = None
            self._pending_interaction_id = None
            await resolve_exploration_interaction(
                interaction_id, self.lease, state="CANCELLED", now_ms_value=ended
            )
            await self._persist_progress()

    def _record_manual_evidence(
        self,
        *,
        started_ms: int,
        ended_ms: int,
        result: str,
        control_used: bool = False,
        direction: str | None = None,
        generation: int | None = None,
        detail: str | None = None,
    ) -> None:
        duration_ms = max(0, ended_ms - started_ms)
        facts: dict[str, Any] = {
            "action": "manual_intervention",
            "started_ms": started_ms,
            "ended_ms": ended_ms,
            "duration_ms": duration_ms,
            "result": result,
        }
        if control_used:
            facts["control_used"] = True
        if generation is not None:
            facts["control_generation"] = int(generation)
        if direction:
            facts["direction"] = _sanitize_text(direction, 300, multiline=True)
        if detail:
            facts["detail"] = _sanitize_text(detail, 200)
        step_no = len(self.evidence) + 1
        try:
            entry = Evidence.model_validate(
                {
                    "source": "manual",
                    "step": step_no,
                    "object": (self.current_path or "/")[:256],
                    "observed_at_ms": ended_ms,
                    "facts": facts,
                    "attachment_ref": None,
                    "missing_reason": None,
                }
            ).model_dump(mode="json")
        except ValidationError:
            return
        self.evidence.append(entry)

    async def _revoke_manual_control(self) -> bool:
        if self.session_id is None:
            return True
        try:
            await asyncio.to_thread(
                self.client.manual_revoke,
                self.session_id,
                {"task_id": self.task_id, "epoch": self.lease.epoch},
            )
            return True
        except ExecutorClientError as exc:
            logger.warning("manual control revoke failed for %s: %s", self.session_id, exc.code)
            return False
        except Exception:  # noqa: BLE001 - revocation failure keeps pause
            logger.warning("manual control revoke failed for %s", self.session_id)
            return False

    async def _verify_manual_resume(self) -> tuple[str, str | None]:
        if self.session_id is None:
            return ("fail", "EXECUTOR_UNAVAILABLE")
        try:
            data = await asyncio.to_thread(
                self.client.manual_verify,
                self.session_id,
                {"task_id": self.task_id, "epoch": self.lease.epoch},
            )
        except ExecutorClientError as exc:
            return ("fail", exc.code)
        if isinstance(data, dict) and data.get("ok") is True and data.get("verified") is True:
            return ("ok", None)
        raw_code = data.get("code") if isinstance(data, dict) else None
        code = raw_code if isinstance(raw_code, str) and raw_code else "IDENTITY_UNVERIFIABLE"
        if code == "LOGIN_REQUIRED" and self._login_supported():
            return ("login", code)
        if code in DENIED_CODES or code in (
            "SENSITIVE_PAGE",
            "PAGE_NOT_ALLOWED",
            "SITE_NOT_ALLOWED",
            "OUT_OF_SCOPE_ORIGIN",
            "DENIED_PATH",
            "NETWORK_OUT_OF_SCOPE",
        ):
            return ("safety", code)
        return ("fail", code)

    def _manual_safety_stop(self, code: str, detail: str | None = None) -> ExplorationOutcome:
        if code in DENIED_CODES or code in (
            "OUT_OF_SCOPE_ORIGIN",
            "DENIED_PATH",
            "NETWORK_OUT_OF_SCOPE",
            "PAGE_NOT_ALLOWED",
            "SITE_NOT_ALLOWED",
        ):
            message = _bounded_reason(detail, "人工操作后页面超出授权范围，已安全停止")
            self._add_missing(message)
            self._record_policy(self.last_action, "AUTHORIZATION_DENIED", code, message)
            return self._outcome("AUTHORIZATION_DENIED", code)
        sensitive_code = "SENSITIVE_PAGE" if code == "LOGIN_REQUIRED" else code
        message = (
            "人工操作进入登录页，但站点未配置登录策略，已安全停止"
            if sensitive_code == "LOGIN_REQUIRED"
            else "人工操作进入敏感页面且站点未配置对应策略，已安全停止"
        )
        self._add_missing(message)
        self._record_policy(self.last_action, "LOGIN_REQUIRED", sensitive_code, message)
        return self._outcome("LOGIN_REQUIRED", sensitive_code)

    async def _finish_manual_pause(self) -> None:
        self._pending_action = None
        self._current_page = None
        self._no_progress_observations = []
        self._no_progress_streak = 0
        self._last_reads = {}
        self._action_feedback_override = None
        ended = now_ms()
        if not await resume_exploration_execution(self.lease, ended):
            if self.cancel_event.is_set():
                raise _Cancelled()
            if self.deadline_reached:
                raise _DeadlineReached()
            if self.lost_event.is_set():
                if self.db_lease_lost:
                    raise _LeaseLost()
                if self.executor_lost:
                    raise _ExecutorLost()
                raise _LeaseLost()
            state = await fetch_execution_state(self.lease.request_id)
            if state in ("CANCELLING", "CANCELLED"):
                raise _Cancelled()
            if state == "RUNNING":
                self.pause_event.clear()
                return
            raise _LeaseLost()
        self.pause_event.clear()

    async def _handle_manual_pause(
        self,
    ) -> tuple[ExplorationOutcome | None, str | None]:
        if self.session_id is None or self.deadline_ms is None:
            raise _ExecutorFailure("EXECUTOR_UNAVAILABLE", "浏览器会话尚未准备")
        state = await fetch_execution_state(self.lease.request_id)
        if state == "RUNNING":
            self.pause_event.clear()
            return None, None
        if state in ("CANCELLING", "CANCELLED"):
            raise _Cancelled()
        now_wall = now_ms()
        _, _, manual_remaining = self._remaining_time(now_wall)
        wait_limit = settings.exploration_question_wait_timeout_ms
        if manual_remaining is not None:
            wait_limit = min(wait_limit, manual_remaining)
        if wait_limit <= 0:
            raise _ResultStopped("BUDGET_EXHAUSTED", "DURATION_EXCEEDED", "超过人工等待预算")
        wait_expires = min(now_wall + wait_limit, max(now_wall + 1, self.deadline_ms - 1))
        interaction_id = new_id("int")
        created = await create_exploration_interaction(
            self.lease,
            interaction_id=interaction_id,
            kind="manual",
            question="探索已暂停",
            reason="已停止自动操作，可继续、补充说明或接管页面",
            options=[],
            expires_ms=wait_expires,
            now_ms_value=now_wall,
        )
        if not created:
            if self.cancel_event.is_set():
                raise _Cancelled()
            if self.lost_event.is_set():
                if self.db_lease_lost:
                    raise _LeaseLost()
                if self.executor_lost:
                    raise _ExecutorLost()
                raise _LeaseLost()
            if await fetch_execution_state(self.lease.request_id) == "RUNNING":
                self.pause_event.clear()
                return None, None
            raise _ExecutorFailure("INTERACTION_STATE_LOST", "人工暂停交互状态丢失")
        self._pending_interaction_id = interaction_id
        handoff_open = await open_login_wait(
            session_id=self.session_id,
            task_id=self.task_id,
            kind="exploration",
            owner_user_id=self.lease.owner_user_id,
            epoch=self.lease.epoch,
            deadline_ms=self.deadline_ms,
            wait_expires_ms=wait_expires,
            mode="manual",
            now=now_wall,
        )
        initial_generation = handoff_open.generation
        self._manual_cancel_state = {
            "started_ms": now_wall,
            "initial_generation": initial_generation,
            "evidence_mark": len(self.evidence),
            "latest_generation": initial_generation,
        }
        self._append_timeline("notice", "manual_pause", "", "探索已暂停，等待用户操作")
        self.wait_started_ms = now_wall
        await self._persist_progress()
        last_permission = 0.0
        interaction_result: ExplorationInteractionSnapshot | None = None
        handoff_result: Any = None
        login_transition = False
        try:
            while True:
                if self.cancel_event.is_set():
                    await end_login(self.session_id, "cancelled", "CANCELLED", now_ms())
                    raise _Cancelled()
                if self.deadline_reached:
                    await end_login(self.session_id, "expired", "MANUAL_TIMEOUT", now_ms())
                    raise _DeadlineReached()
                if self.lost_event.is_set():
                    reason = "EXECUTOR_LOST" if self.executor_lost else "LEASE_LOST"
                    await end_login(self.session_id, "cancelled", reason, now_ms())
                    if self.db_lease_lost:
                        raise _LeaseLost()
                    if self.executor_lost:
                        raise _ExecutorLost()
                    raise _LeaseLost()
                interaction = await fetch_exploration_interaction(interaction_id)
                if interaction is None:
                    raise _ExecutorFailure("INTERACTION_STATE_LOST", "人工暂停交互状态丢失")
                if interaction.state in ("ANSWERED", "ENDED"):
                    interaction_result = interaction
                    break
                if interaction.state == "EXPIRED":
                    await end_login(self.session_id, "expired", "MANUAL_TIMEOUT", now_ms())
                    raise _ResultStopped(
                        "USER_INPUT_REQUIRED", "MANUAL_TIMEOUT", "等待人工操作超时"
                    )
                if interaction.state == "CANCELLED":
                    raise _Cancelled()
                current = now_ms()
                if current >= interaction.expires_ms:
                    expired = await resolve_exploration_interaction(
                        interaction_id, self.lease, state="EXPIRED", now_ms_value=current
                    )
                    if not expired:
                        row = await fetch_exploration_interaction(interaction_id)
                        if row is not None and row.state in ("ANSWERED", "ENDED"):
                            interaction_result = row
                            break
                    await end_login(self.session_id, "expired", "MANUAL_TIMEOUT", current)
                    raise _ResultStopped(
                        "USER_INPUT_REQUIRED", "MANUAL_TIMEOUT", "等待人工操作超时"
                    )
                handoff = await fetch_login(self.session_id)
                if handoff is None:
                    raise _ExecutorFailure("MANUAL_STATE_LOST", "人工控制状态丢失")
                if self._manual_cancel_state is not None:
                    self._manual_cancel_state["latest_generation"] = handoff.generation
                if handoff.mode == "login":
                    login_transition = True
                    handoff_result = handoff
                    break
                if handoff.mode == "manual":
                    if handoff.state == "verified":
                        handoff_result = handoff
                        break
                    if handoff.state == "cancelled":
                        handoff_result = handoff
                        break
                    if handoff.state == "expired":
                        handoff_result = handoff
                        break
                if time.monotonic() - last_permission >= 0.5:
                    last_permission = time.monotonic()
                    try:
                        await self._require_permission()
                    except _AccessDenied as exc:
                        await end_login(self.session_id, "cancelled", exc.code, current)
                        raise
                await asyncio.sleep(0.05)
        finally:
            ended = now_ms()
            if self.wait_started_ms is not None:
                if self.split_time_budget:
                    self.manual_used_ms += max(0, ended - self.wait_started_ms)
                self.wait_started_ms = None
            self._pending_interaction_id = None
            await resolve_exploration_interaction(
                interaction_id, self.lease, state="CANCELLED", now_ms_value=ended
            )
            await self._persist_progress()
        ended = now_ms()
        login_snapshot = await fetch_login(self.session_id)
        generation = (
            login_snapshot.generation
            if login_snapshot is not None
            else getattr(handoff_result, "generation", None)
        )
        control_used = isinstance(generation, int) and generation > initial_generation
        login_mode = login_snapshot is not None and login_snapshot.mode == "login"

        async def prepare_resume() -> ExplorationOutcome | None:
            if self.cancel_event.is_set():
                raise _Cancelled()
            if self.deadline_reached:
                raise _DeadlineReached()
            if self.lost_event.is_set():
                if self.db_lease_lost:
                    raise _LeaseLost()
                if self.executor_lost:
                    raise _ExecutorLost()
                raise _LeaseLost()
            await self._require_permission()
            if control_used:
                status, code = await self._verify_manual_resume()
                if status == "login":
                    await self._enter_login_wait()
                    await self._require_permission()
                elif status == "safety":
                    return self._manual_safety_stop(code or "SENSITIVE_PAGE")
                elif status == "fail":
                    return self._manual_safety_stop(code or "IDENTITY_UNVERIFIABLE")
            return None

        if login_transition:
            await self._enter_login_wait()
            self._record_manual_evidence(
                started_ms=now_wall,
                ended_ms=now_ms(),
                result="login_verified",
                control_used=True,
                generation=generation,
            )
            self._add_missing("人工暂停/接管期间未自动取证，仅记录边界、耗时与脱敏结果")
            self._append_timeline(
                "notice",
                "manual_resume",
                "",
                f"登录核验完成并继续，人工介入耗时 {max(0, now_ms() - now_wall)} ms",
            )
            await self._finish_manual_pause()
            self._manual_resume_feedback = (
                "用户接管期间进入登录页并完成身份核验，请从当前页面重新观察后继续。"
            )
            return None, self._manual_resume_feedback

        if interaction_result is not None:
            if interaction_result.state == "ENDED" or interaction_result.intent == "end":
                await self._revoke_manual_control()
                await end_login(self.session_id, "cancelled", "USER_ENDED", now_ms())
                self._record_manual_evidence(
                    started_ms=now_wall,
                    ended_ms=now_ms(),
                    result="ended",
                    control_used=control_used,
                    generation=generation,
                )
                self._append_timeline(
                    "notice",
                    "manual_resume",
                    "",
                    f"用户结束人工暂停，耗时 {max(0, now_ms() - now_wall)} ms",
                )
                raise _ResultStopped("USER_INPUT_REQUIRED", "USER_ENDED", "用户选择结束人工暂停")
            text = (interaction_result.reply_text or "").strip()
            if not await self._revoke_manual_control():
                self._record_manual_evidence(
                    started_ms=now_wall,
                    ended_ms=now_ms(),
                    result="CONTROL_REVOKE_FAILED",
                    control_used=control_used,
                    generation=generation,
                )
                raise _ResultStopped(
                    "EXECUTION_ERROR", "CONTROL_REVOKE_FAILED", "无法撤销人工输入，已保持停止"
                )
            if not login_mode:
                await end_login(self.session_id, "cancelled", "INTERACTION_ANSWERED", now_ms())
            outcome = await prepare_resume()
            if outcome is not None:
                self._record_manual_evidence(
                    started_ms=now_wall,
                    ended_ms=now_ms(),
                    result=_sanitize_text(outcome.stop_detail or "stopped", 80),
                    control_used=control_used,
                    direction=text or None,
                    generation=generation,
                )
                return outcome, None
            result_label = "supplement" if text else "continued"
            if text:
                sanitized_direction = _sanitize_text(text, 300, multiline=True)
                self._clarifications.append(
                    {"question": "探索暂停期间用户补充的方向", "answer": sanitized_direction}
                )
                if len(self._clarifications) > 6:
                    del self._clarifications[:-6]
                self._manual_resume_feedback = (
                    "已收到用户在暂停期间补充的方向，请保留原始目标、站点与已发生事实，"
                    "从当前页面重新观察后继续。"
                )
            else:
                self._manual_resume_feedback = "用户已暂停并继续探索，请从当前页面重新观察后继续。"
            self._record_manual_evidence(
                started_ms=now_wall,
                ended_ms=now_ms(),
                result=result_label,
                control_used=control_used,
                direction=text or None,
                generation=generation,
            )
            self._add_missing("人工暂停/接管期间未自动取证，仅记录边界、耗时与脱敏结果")
            self._append_timeline(
                "notice",
                "manual_resume",
                "",
                f"人工介入结束（{result_label}），耗时 {max(0, now_ms() - now_wall)} ms",
            )
            await self._finish_manual_pause()
            feedback = self._manual_resume_feedback
            self._manual_resume_feedback = None
            return None, feedback

        if handoff_result is not None and getattr(handoff_result, "state", None) == "verified":
            outcome = await prepare_resume()
            if outcome is not None:
                self._record_manual_evidence(
                    started_ms=now_wall,
                    ended_ms=now_ms(),
                    result=_sanitize_text(outcome.stop_detail or "stopped", 80),
                    control_used=True,
                    generation=generation,
                )
                return outcome, None
            self._record_manual_evidence(
                started_ms=now_wall,
                ended_ms=now_ms(),
                result="handed_back",
                control_used=True,
                generation=generation,
            )
            self._add_missing("人工接管/暂停期间未自动取证，仅记录边界、耗时与脱敏结果")
            self._append_timeline(
                "notice",
                "manual_resume",
                "",
                f"人工交还页面并复核，耗时 {max(0, now_ms() - now_wall)} ms",
            )
            await self._finish_manual_pause()
            self._manual_resume_feedback = "用户已交还页面控制，请从当前页面重新观察后继续。"
            feedback = self._manual_resume_feedback
            self._manual_resume_feedback = None
            return None, feedback

        if handoff_result is not None and getattr(handoff_result, "state", None) == "cancelled":
            reason = getattr(handoff_result, "reason", None) or "SENSITIVE_PAGE"
            self._record_manual_evidence(
                started_ms=now_wall,
                ended_ms=ended,
                result=_sanitize_text(reason, 80),
                control_used=control_used,
                generation=generation,
            )
            return self._manual_safety_stop(reason), None

        self._record_manual_evidence(
            started_ms=now_wall,
            ended_ms=ended,
            result="MANUAL_TIMEOUT",
            control_used=control_used,
            generation=generation,
        )
        await end_login(self.session_id, "expired", "MANUAL_TIMEOUT", ended)
        raise _ResultStopped("USER_INPUT_REQUIRED", "MANUAL_TIMEOUT", "等待人工操作超时")

    async def _record_cancelled_manual_pause(self) -> None:
        state = self._manual_cancel_state
        if state is None:
            return
        ended = now_ms()
        generation = int(state["latest_generation"])
        if self.session_id is not None:
            snapshot = await fetch_login(self.session_id)
            if snapshot is not None:
                generation = snapshot.generation
        already_recorded = any(
            isinstance(step, dict)
            and step.get("source") == "manual"
            and isinstance(step.get("facts"), dict)
            and step["facts"].get("action") == "manual_intervention"
            for step in self.evidence[int(state["evidence_mark"]) :]
        )
        if not already_recorded:
            control_used = generation > int(state["initial_generation"])
            self._record_manual_evidence(
                started_ms=int(state["started_ms"]),
                ended_ms=ended,
                result="CANCELLED",
                control_used=control_used,
                generation=generation,
            )
        if self.session_id is not None:
            await end_login(self.session_id, "cancelled", "CANCELLED", ended)

    async def _manual_pause_step(self) -> tuple[ExplorationOutcome | None, str | None]:
        try:
            return await self._handle_manual_pause()
        except _Cancelled:
            await self._record_cancelled_manual_pause()
            return self._cancelled_outcome(), None
        except _LeaseLost:
            return self._deal_with_lease_lost(), None
        except _ExecutorLost:
            return self._executor_lost_outcome(), None
        except _DeadlineReached:
            return self._stop_budget("DURATION_EXCEEDED", "超过执行时长上限"), None
        except _AccessDenied as exc:
            return self._denied_outcome(exc), None
        except _ExecutorFailure as exc:
            if exc.code in ("SESSION_LEASE_LOST", "SESSION_EXPIRED"):
                return self._executor_lost_outcome(), None
            return self._executor_failure_outcome(exc), None
        except _ResultStopped as exc:
            self._add_missing(f"停止原因: {exc.detail}")
            self._record_policy(self.last_action, exc.stop_reason, exc.code, exc.detail)
            return self._outcome(exc.stop_reason, exc.code), None
        finally:
            self._manual_cancel_state = None

    async def _after_login_resume(
        self, action_name: str, *, include_screenshot: bool = False
    ) -> tuple[ExplorationOutcome | None, dict[str, Any] | None]:
        await self._require_permission()
        page = await self._observe_hosted(include_screenshot=include_screenshot)
        await self._require_permission()
        if page.get("sensitive") is True:
            return (
                self._sensitive_stop(
                    action_name,
                    page=True,
                    login_required=page.get("login_required") is True,
                ),
                page,
            )
        if page.get("ok") is not True:
            raw_code = page.get("code")
            code = raw_code if isinstance(raw_code, str) else "STEP_ERROR"
            detail = _bounded_reason(page.get("reason"), code)
            stop_reason = "AUTHORIZATION_DENIED" if code in DENIED_CODES else "EXECUTION_ERROR"
            self._add_missing(f"停止原因: {detail}")
            self._record_policy(self.last_action, stop_reason, code, detail)
            return self._outcome(stop_reason, code), page
        return None, page

    def _uncertain_write_outcome(
        self, action_name: str, reason_code: str, detail: str
    ) -> ExplorationOutcome:
        message = (
            f"写动作 {action_name} 结果未知（{reason_code}）："
            f"{_sanitize_text(detail, 200)}；缺少可确认写入结果的页面证据，已停止且不会自动重发"
        )
        self._add_missing(message)
        self._record_policy(action_name, "EXECUTION_ERROR", "EFFECT_UNKNOWN", message)
        return self._outcome("EXECUTION_ERROR", "EFFECT_UNKNOWN")

    def _observed_target_matches(
        self, page: dict[str, Any] | None, locator: dict[str, Any] | None
    ) -> bool:
        if locator is None:
            return True
        if not isinstance(page, dict):
            return False
        expected = _stable_locator_key(locator)
        if expected is None:
            return False
        elements = page.get("elements")
        if not isinstance(elements, list):
            return False
        matches = 0
        for element in elements:
            if not isinstance(element, dict):
                continue
            normalized = _valid_target(element.get("target"))
            if normalized is not None and _stable_locator_key(normalized) == expected:
                matches += 1
        if type(locator.get("nth")) is int:
            return matches > locator["nth"]
        return matches == 1

    def _target_changed_outcome(
        self, action_name: str, locator: dict[str, Any] | None
    ) -> ExplorationOutcome:
        target_desc = _stable_target_description(self.current_path, locator)
        message = f"登录交还后目标控件 {target_desc} 已变化，未重新派发未执行的动作 {action_name}"
        self._add_missing(message)
        self._record_policy(action_name, "EXECUTION_ERROR", "TARGET_CHANGED", message)
        return self._outcome("EXECUTION_ERROR", "TARGET_CHANGED")

    def _add_missing(self, note: str) -> None:
        text = _clip(note, 500)
        if text and text not in self.missing_evidence and len(self.missing_evidence) < 100:
            self.missing_evidence.append(text)

    def _timing_state(self) -> dict[str, Any]:
        return {
            "started_ms": self.started_wall,
            "auto_budget_ms": self.auto_budget_ms,
            "manual_budget_ms": self.manual_budget_ms,
            "manual_used_ms": self.manual_used_ms,
            "wait_started_ms": self.wait_started_ms,
            "hard_deadline_ms": self.deadline_ms,
            "split": self.split_time_budget,
        }

    def _remaining_time(self, now: int) -> tuple[int, int, int | None]:
        if self.deadline_ms is None:
            hard_deadline = self.started_wall + min(
                self.max_duration_ms, settings.exploration_hard_deadline_ms
            )
        else:
            hard_deadline = self.deadline_ms
        hard_remaining = max(0, hard_deadline - now)
        if not self.split_time_budget:
            return hard_remaining, hard_remaining, None
        waiting = max(0, now - self.wait_started_ms) if self.wait_started_ms is not None else 0
        manual_used = self.manual_used_ms + waiting
        auto_elapsed = max(0, (now - self.started_wall) - manual_used)
        auto_remaining = max(0, self.auto_budget_ms - auto_elapsed)
        manual_remaining = max(0, (self.manual_budget_ms or 0) - manual_used)
        return auto_remaining, hard_remaining, manual_remaining

    def _progress(self) -> dict[str, Any]:
        return {
            "steps": self.steps_executed,
            "model_calls": self.model_calls,
            "last_action": self.last_action,
            "timing": self._timing_state(),
            "timeline": normalize_timeline(self._timeline),
        }

    async def _persist_progress(self) -> None:
        await update_exploration_progress(
            self.lease,
            self._progress(),
            model_version=self.model_version,
            executor_version=self.executor_version,
            now_ms_value=now_ms(),
        )

    async def _require_permission(self) -> TargetConfig:
        try:
            target = await authorize_execution_target(
                self.lease.owner_user_id,
                url=self.request.url,
                authorized_origins=list(self.request.authorized_origins),
                target_id=self.lease.target_id or self.request.target_id,
            )
        except ExplorationAccessError as exc:
            raise _AccessDenied(exc.code, exc.message) from exc
        self.target = target
        return target

    async def _mark_session_ended(self, reason: str) -> None:
        if self.session_id is None or not self.session_row_opened:
            return
        await close_exploration_browser_session(self.session_id, self.lease.epoch, now_ms(), reason)

    async def _stop_session(self, reason: str) -> None:
        if self.session_id is None:
            return
        if self.session_stopped:
            await self._mark_session_ended(reason)
            return
        self.session_stopped = True
        session_id = self.session_id

        def _do_stop() -> None:
            try:
                self.client.stop(
                    session_id,
                    {"task_id": self.task_id, "epoch": self.lease.epoch},
                )
            except ExecutorClientError:
                pass

        with contextlib.suppress(Exception):
            await asyncio.to_thread(_do_stop)
        await self._mark_session_ended(reason)

    async def _renew_session(self, now_wall: int) -> bool:
        if self.session_id is None or self.session_stopped or self.deadline_ms is None:
            return True
        if now_wall >= self.deadline_ms:
            return False
        lease_until = min(now_wall + settings.lease_ms, self.deadline_ms)
        session_id = self.session_id
        async with self.io_lock:
            try:
                data = await asyncio.to_thread(
                    self.client.renew,
                    session_id,
                    {
                        "task_id": self.task_id,
                        "epoch": self.lease.epoch,
                        "deadline_ms": self.deadline_ms,
                        "lease_until_ms": lease_until,
                    },
                )
            except ExecutorClientError as exc:
                logger.warning("exploration session renew failed for %s: %s", session_id, exc.code)
                return False
            if (
                not isinstance(data, dict)
                or data.get("session_id") != session_id
                or data.get("task_id") != self.task_id
                or data.get("epoch") != self.lease.epoch
                or not isinstance(data.get("seq"), int)
                or data["seq"] < self.seq
                or data.get("deadline_ms") != self.deadline_ms
                or data.get("lease_until_ms") != lease_until
            ):
                return False
            self.seq = data["seq"]
            self.lease_until_ms = lease_until
        await touch_exploration_browser_session(
            session_id, self.lease.epoch, self.deadline_ms, lease_until, now_wall
        )
        return True

    async def _monitor(self) -> None:
        next_heartbeat = time.monotonic() + settings.heartbeat_ms / 1000
        while not self.done_event.is_set():
            await asyncio.sleep(0.2)
            if self.done_event.is_set():
                return
            now_wall = now_ms()
            state = await fetch_execution_state(self.lease.request_id)
            if state in ("CANCELLING", "CANCELLED") and not self.cancel_event.is_set():
                self.cancel_event.set()
                await self._stop_session("cancelled")
            elif state == "PAUSING":
                self.pause_event.set()
            if (
                self.deadline_ms is not None
                and now_wall >= self.deadline_ms
                and not self.cancel_event.is_set()
            ):
                self.deadline_reached = True
                self.lost_event.set()
                await self._stop_session("deadline")
                return
            if time.monotonic() >= next_heartbeat:
                if not await renew_exploration_lease(self.lease, now_wall):
                    self.db_lease_lost = True
                    self.lost_event.set()
                    await self._stop_session("lease_lost")
                    return
                if (
                    self.session_id is not None
                    and not self.session_stopped
                    and not self.cancel_event.is_set()
                    and not self.executor_lost
                ):
                    if not await self._renew_session(now_wall):
                        self.executor_lost = True
                        self.lost_event.set()
                        await self._mark_session_ended("lost")
                        return
                next_heartbeat = time.monotonic() + settings.heartbeat_ms / 1000

    def start_monitor(self) -> None:
        self.monitor_task = asyncio.create_task(self._monitor())

    async def stop_monitor(self) -> None:
        self.done_event.set()
        if self.monitor_task is not None:
            self.monitor_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.monitor_task

    async def _wait(self, coro: Any, *, honor_pause: bool = False) -> Any:
        task = asyncio.create_task(coro)
        try:
            while not task.done():
                if self.cancel_event.is_set():
                    raise _Cancelled()
                if self.deadline_reached:
                    raise _DeadlineReached()
                if self.lost_event.is_set():
                    if self.db_lease_lost:
                        raise _LeaseLost()
                    if self.executor_lost:
                        raise _ExecutorLost()
                    raise _LeaseLost()
                if honor_pause and self.pause_event.is_set():
                    raise _Paused()
                await asyncio.wait({task}, timeout=0.05)
            return task.result()
        finally:
            if not task.done():
                task.cancel()
                task.add_done_callback(
                    lambda item: item.exception() if not item.cancelled() else None
                )

    async def _execute_hosted(
        self, action: dict[str, Any], *, honor_pause: bool = True
    ) -> dict[str, Any]:
        if self.session_id is None or self.deadline_ms is None:
            raise _ExecutorFailure("EXECUTOR_UNAVAILABLE", "浏览器会话尚未准备")
        if honor_pause and self.pause_event.is_set():
            raise _Paused()
        async with self.io_lock:
            try:
                data = await self._wait(
                    asyncio.to_thread(
                        self.client.execute,
                        self.session_id,
                        {"task_id": self.task_id, "epoch": self.lease.epoch, "action": action},
                    )
                )
            except ExecutorClientError as exc:
                raise _ExecutorFailure(exc.code, exc.message) from exc
            lease = data.get("lease_until_ms") if isinstance(data, dict) else None
            if (
                not isinstance(data, dict)
                or data.get("session_id") != self.session_id
                or data.get("task_id") != self.task_id
                or data.get("epoch") != self.lease.epoch
                or data.get("seq") != self.seq + 1
                or data.get("deadline_ms") != self.deadline_ms
                or not isinstance(lease, int)
                or lease <= 0
                or lease > self.deadline_ms
            ):
                raise _ExecutorFailure("PROTOCOL_ERROR", "浏览器执行器响应不匹配")
            self.seq += 1
            self.lease_until_ms = lease
        await touch_exploration_browser_session(
            self.session_id, self.lease.epoch, self.deadline_ms, lease, now_ms()
        )
        result = data.get("result")
        if not isinstance(result, dict):
            raise _ExecutorFailure("PROTOCOL_ERROR", "浏览器执行器缺少动作结果")
        return result

    async def _observe_hosted(self, *, include_screenshot: bool = False) -> dict[str, Any]:
        if self.session_id is None or self.deadline_ms is None:
            raise _ExecutorFailure("EXECUTOR_UNAVAILABLE", "浏览器会话尚未准备")
        payload: dict[str, Any] = {"task_id": self.task_id, "epoch": self.lease.epoch}
        if include_screenshot:
            payload["include_screenshot"] = True
        async with self.io_lock:
            try:
                data = await self._wait(
                    asyncio.to_thread(
                        self.client.observe,
                        self.session_id,
                        payload,
                    )
                )
            except ExecutorClientError as exc:
                raise _ExecutorFailure(exc.code, exc.message) from exc
            lease = data.get("lease_until_ms") if isinstance(data, dict) else None
            if (
                not isinstance(data, dict)
                or data.get("session_id") != self.session_id
                or data.get("task_id") != self.task_id
                or data.get("epoch") != self.lease.epoch
                or data.get("seq") != self.seq + 1
                or data.get("deadline_ms") != self.deadline_ms
                or not isinstance(lease, int)
                or lease <= 0
                or lease > self.deadline_ms
            ):
                raise _ExecutorFailure("PROTOCOL_ERROR", "浏览器执行器响应不匹配")
            self.seq += 1
            self.lease_until_ms = lease
        await touch_exploration_browser_session(
            self.session_id, self.lease.epoch, self.deadline_ms, lease, now_ms()
        )
        result = data.get("result")
        if not isinstance(result, dict):
            raise _ExecutorFailure("PROTOCOL_ERROR", "浏览器执行器缺少观察结果")
        if result.get("ok") is True and isinstance(result.get("path"), str):
            self.current_path = _clip(result["path"], 256) or "/"
        return result

    def _outcome(
        self,
        stop_reason: str,
        stop_detail: str | None = None,
        *,
        state: str = "FINISHED",
    ) -> ExplorationOutcome:
        if stop_reason:
            self._append_timeline("stop", stop_reason, stop_detail or "", "")
        return ExplorationOutcome(
            stop_reason=stop_reason,
            stop_detail=stop_detail,
            steps=list(self.evidence),
            missing_evidence=list(self.missing_evidence),
            state=state,
            model_version=self.model_version,
            executor_version=self.executor_version,
            model_calls=self.model_calls,
            progress=self._progress(),
            artifacts=list(self.artifacts),
        )

    def _append_timeline(
        self,
        kind: str,
        action: str,
        target: str = "",
        detail: str = "",
        evidence_step: int | None = None,
    ) -> None:
        entry: dict[str, Any] = {
            "seq": len(self._timeline) + 1,
            "kind": kind,
            "action": action,
            "target": target,
            "detail": detail,
        }
        if evidence_step is not None:
            entry["evidence_step"] = evidence_step
        self._timeline.append(entry)
        if len(self._timeline) > MAX_TIMELINE_ENTRIES * 2:
            del self._timeline[: len(self._timeline) - MAX_TIMELINE_ENTRIES * 2]

    def _match_repeat(self, action_key: str, state_sig: str | None) -> str | None:
        for offset, item in enumerate(reversed(self._no_progress_observations[-4:]), start=1):
            if item.get("action_key") == action_key and item.get("state_key") == state_sig:
                return "REPEATED_ACTION" if offset == 1 else "REPEATED_CYCLE"
        return None

    def _record_no_progress_observation(self, action_key: str, state_sig: str | None) -> None:
        self._no_progress_observations.append({"action_key": action_key, "state_key": state_sig})
        if len(self._no_progress_observations) > 12:
            del self._no_progress_observations[:-12]

    def _stop_no_progress(self, code: str) -> ExplorationOutcome:
        messages = {
            "REPEATED_ACTION": "重复执行相同动作且页面没有变化，已停止自动探索以避免重复操作",
            "REPEATED_CYCLE": "在相同页面状态之间反复循环，已停止自动探索以避免重复操作",
            "NO_PROGRESS": "连续多次动作没有带来页面进展，已停止自动探索",
        }
        detail = messages.get(code, messages["NO_PROGRESS"])
        self._add_missing(f"停止原因: {detail}")
        self._record_policy(self.last_action, "NO_PROGRESS", code, detail)
        return self._outcome("NO_PROGRESS", code)

    def _reject_suggestion(self, action_name: Any, feedback: str) -> str:
        text = _sanitize_text(feedback, RECENT_ACTION_FAILURE_LIMIT)
        entry: dict[str, Any] = {
            "evidence_step": None,
            "action": action_name if isinstance(action_name, str) and action_name else "invalid",
            "target": "当前页面快照",
            "ok": False,
            "read_value": None,
            "failure": text,
            "page_change": {
                "changed": False,
                "path": _display_path(self.current_path),
                "parts": [],
            },
        }
        self._recent_actions.append(entry)
        if len(self._recent_actions) > MAX_INTERNAL_ACTIONS:
            del self._recent_actions[: len(self._recent_actions) - MAX_INTERNAL_ACTIONS]
        self._append_timeline("notice", "rejected", "", text)
        return feedback

    def _block_repeat_action(
        self,
        action_name: str,
        action_key: str,
        target_display: str,
        locator: dict[str, Any] | None,
        state_sig: str | None,
    ) -> ExplorationOutcome | None:
        repeat_kind = self._match_repeat(action_key, state_sig)
        failure = "相同动作在当前页面状态下已经执行且没有带来进展，已阻止再次执行"
        target_desc = _stable_target_description(target_display, locator)
        entry: dict[str, Any] = {
            "evidence_step": None,
            "action": action_name,
            "target": target_desc,
            "ok": False,
            "read_value": None,
            "failure": failure,
            "page_change": {
                "changed": False,
                "path": _display_path(self.current_path),
                "parts": [],
            },
            "_action_key": action_key,
            "_after_sig": state_sig,
            "_progress": False,
            "_repeat": repeat_kind,
        }
        self._recent_actions.append(entry)
        if len(self._recent_actions) > MAX_INTERNAL_ACTIONS:
            del self._recent_actions[: len(self._recent_actions) - MAX_INTERNAL_ACTIONS]
        self._append_timeline("notice", "blocked", target_desc, failure)
        self._no_progress_streak += 1
        if self._no_progress_streak >= 3:
            return self._stop_no_progress(repeat_kind or "NO_PROGRESS")
        if self._no_progress_streak == 2:
            self._append_timeline("notice", "reroute", "", REROUTE_HINT)
            self._action_feedback_override = f"{failure}。{REROUTE_HINT}"
        else:
            self._action_feedback_override = f"{failure}。请换一种做法。"
        return None

    def _recover_observation_failure(
        self,
        action: dict[str, Any],
        *,
        action_name: str,
        target_display: str,
        locator: dict[str, Any] | None,
        code: str,
        detail: str,
    ) -> None:
        failure_text = _sanitize_text(f"{code}: {detail}", RECENT_ACTION_FAILURE_LIMIT)
        evidence_step = self._record_action(
            action_name=action_name,
            target_display=target_display,
            locator=locator,
            attachment_ref=None,
            missing_reason=None,
            extra_facts={"ok": False, "code": code, "failure": failure_text},
        )
        target_desc = _stable_target_description(target_display, locator)
        state_sig = (
            _state_signature(self._current_page) if isinstance(self._current_page, dict) else None
        )
        entry: dict[str, Any] = {
            "evidence_step": evidence_step,
            "action": action_name,
            "target": target_desc,
            "ok": False,
            "read_value": None,
            "failure": failure_text,
            "page_change": {
                "changed": False,
                "path": _display_path(self.current_path),
                "parts": [],
            },
            "_action_key": _action_signature(action_name, action, locator, target_display),
            "_after_sig": state_sig,
            "_progress": False,
        }
        self._recent_actions.append(entry)
        if len(self._recent_actions) > MAX_INTERNAL_ACTIONS:
            del self._recent_actions[: len(self._recent_actions) - MAX_INTERNAL_ACTIONS]
        self._append_timeline(
            "action",
            action_name,
            target_desc,
            f"未执行失败（{code}）：{_sanitize_text(detail, 200)}",
            evidence_step,
        )
        self._action_feedback_override = (
            f"未执行 {action_name} 失败（{code}）：{detail}。可在预算内调整后重试。"
        )

    def _record_policy(
        self,
        action_name: str | None,
        stop_reason: str,
        code: str | None,
        detail: str | None = None,
        *,
        missing_reason: str | None = None,
    ) -> None:
        step_no = len(self.evidence) + 1
        facts: dict[str, Any] = {
            "action": action_name or "system",
            "stop_reason": stop_reason,
            "code": code,
        }
        detail_text = _clip(detail, 300)
        if detail_text:
            facts["detail"] = detail_text
        try:
            entry = Evidence.model_validate(
                {
                    "source": "policy",
                    "step": step_no,
                    "object": (self.current_path or "/")[:256],
                    "observed_at_ms": now_ms(),
                    "facts": facts,
                    "attachment_ref": None,
                    "missing_reason": missing_reason,
                }
            ).model_dump(mode="json")
        except ValidationError:
            return
        self.evidence.append(entry)

    async def _stage_screenshot(
        self, step_no: int, shot: Any
    ) -> tuple[str | None, str | None, dict[str, Any]]:
        """Return (attachment_ref, missing_reason, extra_facts) for one action screenshot."""
        if shot is None:
            return None, "未收到截图证据，未保存", {}
        if not isinstance(shot, dict):
            return None, "截图证据格式无效，未保存", {}
        status = shot.get("status")
        if status == "MISSING":
            code = shot.get("code") if isinstance(shot.get("code"), str) else None
            reason = _bounded_reason(shot.get("reason"), "未保存截图")
            return None, reason, {"capture_code": code} if code else {}
        if status != "AVAILABLE":
            return None, "截图证据格式无效，未保存", {}
        try:
            media_type, data, digest, description = storage.decode_evidence_media(shot)
        except ValueError:
            return None, "截图证据校验失败，未保存", {}
        artifact_id = new_id("art")
        object_key = (
            f"exploration-artifacts/{self.lease.request_id}/{self.lease.epoch}/{artifact_id}"
        )
        artifact = PendingExplorationArtifact(
            id=artifact_id,
            epoch=self.lease.epoch,
            step_id=f"step-{step_no}",
            media_type=media_type,
            object_key=object_key,
            sha256=digest,
            bytes=len(data),
            created_ms=now_ms(),
        )
        try:
            await storage.put_bytes(object_key, data, media_type)
        except Exception:  # noqa: BLE001 - screenshot upload failure keeps structured evidence
            logger.warning(
                "exploration evidence upload failed for %s/%s",
                self.lease.request_id,
                step_no,
            )
            return None, "截图证据上传失败，未保存", {}
        self.artifacts.append(artifact)
        self.staged_keys.append(object_key)
        return artifact_id, None, {"media_note": description, "redacted": True}

    async def _discard_artifact(self, artifact_ref: str | None) -> None:
        if not isinstance(artifact_ref, str) or not artifact_ref:
            return
        artifact = next((item for item in self.artifacts if item.id == artifact_ref), None)
        if artifact is None:
            return
        self.artifacts = [item for item in self.artifacts if item.id != artifact_ref]
        self.staged_keys = [key for key in self.staged_keys if key != artifact.object_key]
        await _cleanup_artifacts([artifact.object_key])

    async def _adopt_landing_evidence(
        self, step_no: int | None, page: dict[str, Any] | None
    ) -> None:
        if not isinstance(step_no, int) or step_no < 1 or step_no > len(self.evidence):
            return
        if (
            not isinstance(page, dict)
            or page.get("ok") is not True
            or page.get("sensitive") is True
        ):
            return
        entry = self.evidence[step_no - 1]
        if not isinstance(entry, dict) or entry.get("step") != step_no:
            return
        old_ref = entry.get("attachment_ref")
        attachment_ref, missing_reason, screenshot_facts = await self._stage_screenshot(
            step_no, page.get("screenshot")
        )
        path = _clip(self.current_path or page.get("path") or "/", 256) or "/"
        facts = dict(entry.get("facts") or {})
        for key in ("capture_code", "media_note", "redacted"):
            facts.pop(key, None)
        facts["path"] = path
        if facts.get("action") == "open":
            facts["target"] = path
        facts.update(screenshot_facts)
        try:
            updated = Evidence.model_validate(
                {
                    "source": entry.get("source") or "ui",
                    "step": step_no,
                    "object": path,
                    "observed_at_ms": entry.get("observed_at_ms") or now_ms(),
                    "facts": facts,
                    "attachment_ref": attachment_ref,
                    "missing_reason": missing_reason,
                    "missing_target": "attachment" if missing_reason is not None else None,
                }
            ).model_dump(mode="json")
        except ValidationError:
            if attachment_ref != old_ref:
                await self._discard_artifact(attachment_ref)
            logger.warning(
                "invalid exploration landing evidence for %s step %s",
                self.lease.request_id,
                step_no,
            )
            return
        if old_ref != attachment_ref:
            await self._discard_artifact(old_ref)
        self.evidence[step_no - 1] = updated

    async def _record_landing_evidence(self, page: dict[str, Any] | None) -> int | None:
        if (
            not isinstance(page, dict)
            or page.get("ok") is not True
            or page.get("sensitive") is True
        ):
            return None
        path = _clip(self.current_path or page.get("path") or "/", 256) or "/"
        step_no = len(self.evidence) + 1
        attachment_ref, missing_reason, screenshot_facts = await self._stage_screenshot(
            step_no, page.get("screenshot")
        )
        facts: dict[str, Any] = {"action": "open", "path": path, "target": path}
        facts.update(screenshot_facts)
        try:
            entry = Evidence.model_validate(
                {
                    "source": "ui",
                    "step": step_no,
                    "object": path,
                    "observed_at_ms": now_ms(),
                    "facts": facts,
                    "attachment_ref": attachment_ref,
                    "missing_reason": missing_reason,
                    "missing_target": "attachment" if missing_reason is not None else None,
                }
            ).model_dump(mode="json")
        except ValidationError:
            if attachment_ref is not None:
                await self._discard_artifact(attachment_ref)
            logger.warning(
                "invalid exploration landing evidence for %s step %s",
                self.lease.request_id,
                step_no,
            )
            return None
        self.evidence.append(entry)
        page_change = _page_change_summary(self._current_page, page)
        self._current_page = page
        target = _stable_target_description(path, None)
        self._append_timeline("action", "open", target, "自动登录后落地页", step_no)
        self._recent_actions.append(
            {
                "evidence_step": step_no,
                "action": "open",
                "target": target,
                "ok": True,
                "read_value": None,
                "failure": None,
                "page_change": page_change,
                "_progress": True,
            }
        )
        if len(self._recent_actions) > MAX_INTERNAL_ACTIONS:
            del self._recent_actions[: len(self._recent_actions) - MAX_INTERNAL_ACTIONS]
        return step_no

    def _record_action(
        self,
        *,
        action_name: str,
        target_display: str,
        locator: dict[str, Any] | None,
        attachment_ref: str | None,
        missing_reason: str | None,
        extra_facts: dict[str, Any],
        missing_target: Literal["fact", "attachment"] | None = None,
    ) -> int | None:
        step_no = len(self.evidence) + 1
        path = (self.current_path or "/")[:256]
        facts: dict[str, Any] = {"action": action_name, "path": self.current_path or "/"}
        if locator is not None:
            facts["target"] = _clip(target_display, 200) or target_display
            facts["locator"] = locator
        elif action_name in ("press", "wait"):
            facts["target"] = _clip(target_display, 200) or target_display
        else:
            facts["target"] = path
        for key, value in extra_facts.items():
            facts[key] = value
        try:
            entry = Evidence.model_validate(
                {
                    "source": "ui",
                    "step": step_no,
                    "object": path or "/",
                    "observed_at_ms": now_ms(),
                    "facts": facts,
                    "attachment_ref": attachment_ref,
                    "missing_reason": missing_reason,
                    "missing_target": missing_target,
                }
            ).model_dump(mode="json")
        except ValidationError:
            logger.warning(
                "invalid exploration evidence for %s step %s",
                self.lease.request_id,
                step_no,
            )
            return None
        self.evidence.append(entry)
        return step_no

    def _sensitive_stop(
        self,
        action_name: str | None,
        page: bool = False,
        *,
        login_required: bool = False,
    ) -> ExplorationOutcome:
        if login_required and self._login_supported():
            message = "检测到登录页面，已停止自动探索；需在工作台手动登录接管后继续"
        elif login_required:
            message = "检测到疑似登录页面，已停止自动探索；当前站点未配置登录接管策略"
        elif self._login_supported():
            message = (
                "疑似登录或敏感页面，已停止自动探索；"
                "站点配置了登录时需在工作台手动登录接管后继续，敏感页面不自动采集"
            )
        else:
            message = (
                "疑似登录或敏感页面，已停止自动探索；当前站点未配置登录接管策略，敏感页面不自动采集"
            )
        self._add_missing(message)
        self._record_policy(
            action_name,
            "LOGIN_REQUIRED",
            "SENSITIVE_PAGE",
            message,
            missing_reason=("疑似登录或敏感页面，未采集页面内容或截图" if page else None),
        )
        return self._outcome("LOGIN_REQUIRED", "SENSITIVE_PAGE")

    async def _execute_action(
        self,
        action: dict[str, Any],
        *,
        action_name: str,
        target_display: str,
        locator: dict[str, Any] | None,
        extra_facts: dict[str, Any] | None = None,
        fill_sensitive: bool = False,
        honor_pause: bool = True,
    ) -> ExplorationOutcome | None:
        self._action_feedback_override = None
        if isinstance(self._current_page, dict):
            action_key = _action_signature(action_name, action, locator, target_display)
            state_sig = _state_signature(self._current_page)
            if any(
                item.get("action_key") == action_key and item.get("state_key") == state_sig
                for item in self._no_progress_observations
            ):
                return self._block_repeat_action(
                    action_name,
                    action_key,
                    target_display,
                    locator,
                    state_sig,
                )
        login_retry_used = False
        before_page = self._current_page
        write_action = action_name in WRITE_ACTIONS
        while True:
            try:
                result = await self._execute_hosted(action, honor_pause=honor_pause)
            except _ExecutorFailure as exc:
                if (
                    exc.code == "LOGIN_REQUIRED"
                    and self._login_supported()
                    and not login_retry_used
                ):
                    login_retry_used = True
                    resumed, resumed_page = await self._resolve_login(action_name)
                    if resumed is not None:
                        return resumed
                    if not self._observed_target_matches(resumed_page, locator):
                        return self._target_changed_outcome(action_name, locator)
                    continue
                if write_action:
                    return self._uncertain_write_outcome(action_name, exc.code, exc.message)
                raise
            except _ExecutorLost:
                if write_action:
                    return self._uncertain_write_outcome(
                        action_name, "EXECUTOR_LOST", "执行器失联，无法确认写入结果"
                    )
                raise
            except _DeadlineReached:
                if write_action:
                    return self._uncertain_write_outcome(
                        action_name, "DURATION_EXCEEDED", "写动作执行期间超过时长上限"
                    )
                raise
            except _Cancelled:
                if write_action:
                    self._add_missing(
                        f"写动作 {action_name} 执行期间被取消，结果未知且不会自动重发"
                    )
                raise
            if result.get("ok") is not True:
                raw_code = result.get("code")
                code = raw_code if isinstance(raw_code, str) else "STEP_ERROR"
                if (
                    result.get("login_required") is True
                    and code == "LOGIN_REQUIRED"
                    and self._login_supported()
                    and not login_retry_used
                ):
                    login_retry_used = True
                    resumed, resumed_page = await self._resolve_login(action_name)
                    if resumed is not None:
                        return resumed
                    if not self._observed_target_matches(resumed_page, locator):
                        return self._target_changed_outcome(action_name, locator)
                    continue
                if action_name == "open" and code == "ACTION_FAILED":
                    code = "TARGET_UNREACHABLE"
                detail = _bounded_reason(result.get("detail"), code)
                if code in DENIED_CODES or result.get("stop_reason") == "AUTHORIZATION_DENIED":
                    stop_reason = "AUTHORIZATION_DENIED"
                    self._add_missing(f"停止原因: {detail}")
                    self._record_policy(action_name, stop_reason, code, detail)
                    return self._outcome(stop_reason, code)
                if action_name in PURE_OBSERVATION_ACTIONS and code in UNEXECUTED_OBSERVATION_CODES:
                    self._recover_observation_failure(
                        action,
                        action_name=action_name,
                        target_display=target_display,
                        locator=locator,
                        code=code,
                        detail=detail,
                    )
                    return None
                if action_name in WRITE_ACTIONS:
                    unknown = code not in PRE_EXECUTION_WRITE_CODES
                    if unknown:
                        code = "EFFECT_UNKNOWN"
                        detail = (
                            f"写动作 {action_name} 结果未知（{detail}），"
                            "缺少可确认写入结果的页面证据，已立即停止且不会重发"
                        )
                    self._add_missing(f"停止原因: {detail}")
                    self._record_policy(action_name, "EXECUTION_ERROR", code, detail)
                    return self._outcome("EXECUTION_ERROR", code)
                self._add_missing(f"停止原因: {detail}")
                self._record_policy(action_name, "EXECUTION_ERROR", code, detail)
                return self._outcome("EXECUTION_ERROR", code)
            break
        shot = result.get("screenshot")
        login_after_success = result.get("login_required") is True and self._login_supported()
        if login_after_success:
            shot = {
                "status": "MISSING",
                "code": "LOGIN_REQUIRED",
                "reason": (
                    "自动登录，未保存登录页面截图"
                    if self._auto_login_enabled()
                    else "登录等待，未保存登录页面截图"
                ),
            }
        if (
            isinstance(shot, dict)
            and shot.get("status") == "MISSING"
            and shot.get("code") == "SENSITIVE_PAGE"
        ):
            return self._sensitive_stop(action_name)
        if action_name == "open":
            url = result.get("url")
            if isinstance(url, str) and url:
                try:
                    parts = urlsplit(url)
                    if parts.path:
                        self.current_path = parts.path
                except ValueError:
                    pass
        elif isinstance(result.get("url"), str) and result["url"]:
            try:
                parts = urlsplit(result["url"])
                if parts.path:
                    self.current_path = parts.path
            except ValueError:
                pass
        step_no = len(self.evidence) + 1
        attachment_ref, missing_reason, screenshot_facts = await self._stage_screenshot(
            step_no, shot
        )
        action_facts = dict(extra_facts or {})
        action_facts.update(screenshot_facts)
        if action_name == "read":
            text = _clip(result.get("text"), 900, multiline=True)
            if text:
                action_facts["text"] = text
        if action_name == "fill":
            raw_value = action.get("value")
            result_value = result.get("value")
            if isinstance(result_value, str):
                value = result_value
            elif fill_sensitive:
                value = "[redacted]"
            else:
                value = _clip(raw_value if isinstance(raw_value, str) else "", 1000)
            action_facts["value"] = value
            if fill_sensitive or result.get("sensitive") is True:
                action_facts["value"] = "[redacted]"
                action_facts["sensitive"] = True
        if action_name == "press":
            key = action.get("key")
            if isinstance(key, str):
                action_facts["key"] = key
        if action_name == "select":
            if "value" in action:
                raw_value = action.get("value")
                result_value = result.get("value")
                if isinstance(result_value, str):
                    value = result_value
                elif fill_sensitive:
                    value = "[redacted]"
                else:
                    value = _clip(raw_value if isinstance(raw_value, str) else "", 200)
                action_facts["value"] = value
                if fill_sensitive or result.get("sensitive") is True:
                    action_facts["value"] = "[redacted]"
                    action_facts["sensitive"] = True
            else:
                raw_label = action.get("label")
                result_label = result.get("label")
                if isinstance(result_label, str):
                    label_text = result_label
                elif fill_sensitive:
                    label_text = "[redacted]"
                else:
                    label_text = _clip(raw_label if isinstance(raw_label, str) else "", 200)
                action_facts["label"] = label_text
                if fill_sensitive or result.get("sensitive") is True:
                    action_facts["label"] = "[redacted]"
                    action_facts["sensitive"] = True
        if action_name == "check":
            action_facts["checked"] = action.get("checked") is True
        if action_name == "wait":
            if isinstance(action.get("path"), str):
                action_facts["wait_path"] = _clip(action["path"], 1000)
        evidence_step = self._record_action(
            action_name=action_name,
            target_display=target_display,
            locator=locator,
            attachment_ref=attachment_ref,
            missing_reason=missing_reason,
            extra_facts=action_facts,
            missing_target="attachment" if missing_reason is not None else None,
        )
        read_value = None
        if action_name == "read":
            raw_text = result.get("text")
            if isinstance(raw_text, str):
                read_value = (
                    _sanitize_text(raw_text, RECENT_ACTION_TEXT_LIMIT, multiline=True) or None
                )
        result_detail = ""
        if action_name == "read":
            result_detail = read_value or ""
        elif action_name == "press" and isinstance(action.get("key"), str):
            result_detail = f"按键 {action['key']}"
        elif action_name == "check":
            result_detail = f"勾选状态 {'true' if action.get('checked') is True else 'false'}"
        elif action_name == "fill":
            result_detail = "已填写（不发送原始值）"
        elif action_name == "select":
            result_detail = "已选择"
        if evidence_step is not None:
            self._pending_action = {
                "evidence_step": evidence_step,
                "action": action_name,
                "target": _stable_target_description(target_display, locator),
                "ok": True,
                "read_value": read_value,
                "failure": None,
                "before_page": before_page,
                "_action_key": _action_signature(action_name, action, locator, target_display),
                "_result_detail": result_detail,
            }
        self.steps_executed += 1
        self.last_action = action_name
        await self._persist_progress()
        if action_name in (
            "open",
            "click",
            "fill",
            "press",
            "select",
            "check",
            "hover",
            "wait",
        ):
            # Give SPA state updates a brief settle before the next observation.
            await asyncio.sleep(0.15)
        if login_after_success:
            resumed_outcome, resumed_page = await self._resolve_login(action_name)
            if resumed_outcome is not None:
                return resumed_outcome
            if self._auto_login_enabled():
                await self._adopt_landing_evidence(evidence_step, resumed_page)
        return None

    def _action_feedback_text(self, entry: dict[str, Any]) -> str:
        action = entry.get("action") or "action"
        path = self.current_path or "/"
        read_value = entry.get("read_value")
        if isinstance(read_value, str) and read_value:
            return f"已执行 {action}，读取结果: {read_value}，当前页面 {path}"
        return f"已执行 {action}，当前页面 {path}"

    def _finalize_pending_action(
        self, page: dict[str, Any]
    ) -> tuple[ExplorationOutcome | None, str | None]:
        pending = self._pending_action
        self._pending_action = None
        if pending is None:
            return None, None
        before_page = pending.pop("before_page", None)
        page_change = _page_change_summary(before_page, page)
        pending["page_change"] = page_change
        before_sig = _state_signature(before_page) if isinstance(before_page, dict) else None
        after_sig = _state_signature(page)
        pending["_before_sig"] = before_sig
        pending["_after_sig"] = after_sig
        action_name = pending.get("action")
        progress = bool(page_change.get("changed"))
        if action_name == "read":
            action_key = pending.get("_action_key", "")
            read_value = pending.get("read_value")
            if isinstance(read_value, str) and read_value:
                if action_key not in self._last_reads or self._last_reads[action_key] != read_value:
                    progress = True
                self._last_reads[action_key] = read_value
        pending["_progress"] = progress
        result_detail = pending.pop("_result_detail", "")
        detail_parts: list[str] = []
        if isinstance(result_detail, str) and result_detail:
            detail_parts.append(result_detail)
        if page_change.get("changed"):
            parts = "/".join(str(part) for part in page_change.get("parts", [])) or "page"
            detail_parts.append(f"页面变化({parts}): {page_change.get('path')}")
        else:
            detail_parts.append("页面无明显变化")
        self._append_timeline(
            "action",
            action_name or "action",
            pending.get("target", ""),
            "；".join(detail_parts),
            pending.get("evidence_step") or len(self.evidence),
        )
        self._recent_actions.append(pending)
        if len(self._recent_actions) > MAX_INTERNAL_ACTIONS:
            del self._recent_actions[: len(self._recent_actions) - MAX_INTERNAL_ACTIONS]
        feedback = self._action_feedback_text(pending)
        if progress:
            self._no_progress_streak = 0
            return None, feedback
        action_key = pending.get("_action_key", "")
        repeat_kind = self._match_repeat(action_key, after_sig)
        pending["_repeat"] = repeat_kind
        self._record_no_progress_observation(action_key, after_sig)
        self._no_progress_streak += 1
        if self._no_progress_streak >= 3:
            return self._stop_no_progress(repeat_kind or "NO_PROGRESS"), None
        if self._no_progress_streak == 2:
            self._append_timeline("notice", "reroute", "", REROUTE_HINT)
            feedback = f"{feedback}。{REROUTE_HINT}"
        return None, feedback

    def _consume_action_feedback(self, default: str) -> str:
        override = self._action_feedback_override
        self._action_feedback_override = None
        return override if override is not None else default

    def _model_recent_actions(self) -> list[dict[str, Any]]:
        entries: list[dict[str, Any]] = []
        for item in self._recent_actions[-MAX_RECENT_ACTIONS:]:
            entry: dict[str, Any] = {
                "evidence_step": item.get("evidence_step"),
                "action": item.get("action"),
                "target": _sanitize_text(item.get("target"), RECENT_ACTION_TARGET_LIMIT),
                "ok": bool(item.get("ok", True)),
                "page_change": item.get("page_change"),
            }
            read_value = item.get("read_value")
            if isinstance(read_value, str) and read_value:
                entry["read_value"] = _sanitize_text(
                    read_value, RECENT_ACTION_TEXT_LIMIT, multiline=True
                )
            failure = item.get("failure")
            if isinstance(failure, str) and failure:
                entry["failure"] = _sanitize_text(failure, RECENT_ACTION_FAILURE_LIMIT)
            entries.append(entry)
        return entries

    def _prompt(self, page: dict[str, Any], previous_feedback: str | None) -> str:
        auto_remaining, hard_remaining, _ = self._remaining_time(now_ms())
        remaining = {
            "steps": max(0, self.max_steps - self.steps_executed),
            "model_calls": max(0, self.max_model_calls - self.model_calls),
            "duration_ms": max(0, min(auto_remaining, hard_remaining)),
        }
        elements = []
        for element in page.get("elements", [])[:80]:
            if not isinstance(element, dict):
                continue
            entry: dict[str, Any] = {
                "index": element.get("index"),
                "tag": element.get("tag"),
                "type": element.get("type"),
                "label": element.get("label"),
                "placeholder": element.get("placeholder"),
                "href_path": element.get("href_path"),
                "disabled": bool(element.get("disabled")),
                "readonly": bool(element.get("readonly")),
            }
            if isinstance(element.get("options"), list):
                entry["options"] = [
                    {
                        "value": option.get("value"),
                        "label": option.get("label"),
                    }
                    for option in element["options"][:20]
                    if isinstance(option, dict)
                ]
            if isinstance(element.get("checked"), bool):
                entry["checked"] = element["checked"]
            if isinstance(element.get("has_value"), bool):
                entry["has_value"] = element["has_value"]
            elements.append(entry)
        state = {
            "goal": self.request.goal,
            "authorized_origins": list(self.request.authorized_origins),
            "remaining_budget": remaining,
            "previous_action_result": previous_feedback,
            "recent_actions": self._model_recent_actions(),
            "answered_questions": list(self._clarifications),
            "page": {
                "url_path": page.get("path"),
                "title": page.get("title"),
                "text": page.get("text"),
                "elements": elements,
            },
        }
        return "请根据当前页面状态返回下一步动作 JSON。\n" + json.dumps(
            state, ensure_ascii=False, separators=(",", ":")
        )

    def _stop_budget(self, code: str, detail: str) -> ExplorationOutcome:
        self._add_missing(f"停止原因: {detail}")
        self._record_policy(self.last_action, "BUDGET_EXHAUSTED", code, detail)
        return self._outcome("BUDGET_EXHAUSTED", code)

    def _denied_outcome(self, exc: _AccessDenied) -> ExplorationOutcome:
        self._add_missing(f"停止原因: {exc.message}")
        self._record_policy(self.last_action, "AUTHORIZATION_DENIED", exc.code, exc.message)
        return self._outcome("AUTHORIZATION_DENIED", exc.code)

    def _executor_failure_outcome(self, exc: _ExecutorFailure) -> ExplorationOutcome:
        code = exc.code
        if code in (
            "EXECUTOR_UNAVAILABLE",
            "EXECUTOR_ERROR",
            "SESSION_NOT_FOUND",
            "SESSION_EXPIRED",
        ):
            code = "EXECUTOR_UNAVAILABLE"
        self._add_missing(f"执行器不可用: {exc.message}")
        self._record_policy(self.last_action, "EXECUTION_ERROR", code, exc.message)
        return self._outcome("EXECUTION_ERROR", code)

    def _model_failure_outcome(self, exc: ModelFailure) -> ExplorationOutcome:
        self._add_missing(f"模型调用未完成: {exc.message}")
        self._record_policy(self.last_action, exc.stop_reason, exc.code, exc.message)
        return self._outcome(exc.stop_reason, exc.code)

    def _cancelled_outcome(self) -> ExplorationOutcome:
        message = "探索已取消，保留部分证据及原因"
        self._add_missing(message)
        self._record_policy(self.last_action, "CANCELLED", "CANCELLED", message)
        return self._outcome("CANCELLED", "CANCELLED", state="CANCELLED")

    def _executor_lost_outcome(self) -> ExplorationOutcome:
        message = "执行器失联，结果未完全核实"
        self._add_missing(message)
        self._record_policy(self.last_action, "EXECUTION_ERROR", "EXECUTOR_LOST", message)
        return self._outcome("EXECUTION_ERROR", "EXECUTOR_LOST")

    def _initial_path(self) -> str:
        parts = urlsplit(self.request.url)
        path = parts.path or "/"
        if parts.query:
            path = f"{path}?{parts.query}"
        return path

    def _resolve_navigate_path(self, parsed: dict[str, Any]) -> str:
        raw = parsed.get("url") if isinstance(parsed.get("url"), str) else parsed.get("path")
        if not isinstance(raw, str) or not raw.strip():
            raise _ResultStopped("AUTHORIZATION_DENIED", "INVALID_URL", "导航地址无效")
        raw = raw.strip()
        target = self.target
        if target is None:
            raise _AccessDenied("TARGET_NOT_CONFIGURED", "站点未配置")
        entry_origin = urlsplit(target.entry_url)
        origin = f"{entry_origin.scheme}://{entry_origin.netloc}"
        if raw.startswith("http://") or raw.startswith("https://"):
            parts = urlsplit(raw)
            if f"{parts.scheme}://{parts.netloc}" != origin:
                raise _ResultStopped(
                    "AUTHORIZATION_DENIED",
                    "OUT_OF_SCOPE_ORIGIN",
                    "导航地址不在授权来源内",
                )
            path = parts.path or "/"
            if parts.query:
                path = f"{path}?{parts.query}"
        else:
            base = f"{origin}{self.current_path or '/'}"
            resolved = urlsplit(urljoin(base, raw))
            if f"{resolved.scheme}://{resolved.netloc}" != origin:
                raise _ResultStopped(
                    "AUTHORIZATION_DENIED",
                    "OUT_OF_SCOPE_ORIGIN",
                    "导航地址不在授权来源内",
                )
            path = resolved.path or "/"
            if resolved.query:
                path = f"{path}?{resolved.query}"
        if not path.startswith("/") or path.startswith("//") or len(path) > 2048:
            raise _ResultStopped("AUTHORIZATION_DENIED", "DENIED_PATH", "导航路径无效")
        return path

    async def _loop(self) -> ExplorationOutcome | None:
        previous_feedback: str | None = None
        try:
            await self._require_permission()
            if self.steps_executed >= self.max_steps:
                return self._stop_budget("STEPS_EXCEEDED", "超过动作步数预算")
            initial_path = self._initial_path()
            self.current_path = starting_path = urlsplit(initial_path).path or "/"
            while True:
                if not self.pause_event.is_set():
                    state = await fetch_execution_state(self.lease.request_id)
                    if state == "PAUSING":
                        self.pause_event.set()
                    elif state in ("CANCELLING", "CANCELLED"):
                        raise _Cancelled()
                if not self.pause_event.is_set():
                    break
                outcome, pause_feedback = await self._manual_pause_step()
                if outcome is not None:
                    return outcome
                if pause_feedback:
                    previous_feedback = pause_feedback
            outcome = await self._execute_action(
                {"type": "open", "path": initial_path},
                action_name="open",
                target_display=starting_path,
                locator=None,
                honor_pause=False,
            )
            if outcome is not None:
                return outcome
            self.current_path = starting_path
        except _Paused:
            outcome, previous_feedback = await self._manual_pause_step()
            if outcome is not None:
                return outcome
        except _Cancelled:
            return self._cancelled_outcome()
        except _LeaseLost:
            return self._deal_with_lease_lost()
        except _ExecutorLost:
            return self._executor_lost_outcome()
        except _DeadlineReached:
            return self._stop_budget("DURATION_EXCEEDED", "超过执行时长上限")
        except _AccessDenied as exc:
            return self._denied_outcome(exc)
        except _ExecutorFailure as exc:
            if exc.code in ("SESSION_LEASE_LOST", "SESSION_EXPIRED"):
                return self._executor_lost_outcome()
            return self._executor_failure_outcome(exc)
        except _ResultStopped as exc:
            self._add_missing(f"停止原因: {exc.detail}")
            self._record_policy(self.last_action, exc.stop_reason, exc.code, exc.detail)
            return self._outcome(exc.stop_reason, exc.code)

        while True:
            try:
                if self.cancel_event.is_set():
                    return self._cancelled_outcome()
                if self.lost_event.is_set():
                    raise _LeaseLost()
                if self.pause_event.is_set():
                    if self._pending_action is not None:
                        try:
                            settled_page = await self._observe_hosted()
                            await self._require_permission()
                        except _Paused:
                            raise
                        if (
                            settled_page.get("ok") is True
                            and settled_page.get("sensitive") is not True
                        ):
                            self._current_page = settled_page
                            progress_outcome, progress_feedback = self._finalize_pending_action(
                                settled_page
                            )
                            if progress_outcome is not None:
                                return progress_outcome
                            if progress_feedback is not None:
                                previous_feedback = progress_feedback
                        else:
                            self._pending_action = None
                    outcome, pause_feedback = await self._manual_pause_step()
                    if outcome is not None:
                        return outcome
                    if pause_feedback:
                        previous_feedback = pause_feedback
                    continue
                await self._require_permission()
                auto_remaining, hard_remaining, _ = self._remaining_time(now_ms())
                if hard_remaining <= 0 or auto_remaining <= 0:
                    return self._stop_budget("DURATION_EXCEEDED", "超过执行时长预算")
                if self.model_calls >= self.max_model_calls:
                    return self._stop_budget("MODEL_CALLS_EXCEEDED", "超过模型调用预算")
                page = await self._observe_hosted()
                await self._require_permission()
                if page.get("sensitive") is True:
                    if page.get("login_required") is True and self._login_supported():
                        resumed_outcome, resumed_page = await self._resolve_login(
                            self.last_action or "open"
                        )
                        if resumed_outcome is not None:
                            return resumed_outcome
                        if self._auto_login_enabled():
                            if self._pending_action is not None:
                                await self._adopt_landing_evidence(
                                    self._pending_action.get("evidence_step"), resumed_page
                                )
                            else:
                                landing_step = await self._record_landing_evidence(resumed_page)
                                if landing_step is not None:
                                    previous_feedback = (
                                        f"自动登录后已恢复页面 {self.current_path or '/'}"
                                    )
                        await self._require_permission()
                        continue
                    return self._sensitive_stop(
                        self.last_action,
                        page=True,
                        login_required=page.get("login_required") is True,
                    )
                if page.get("ok") is not True:
                    raw_code = page.get("code")
                    code = raw_code if isinstance(raw_code, str) else "STEP_ERROR"
                    detail = _bounded_reason(page.get("reason"), code)
                    self._add_missing(f"停止原因: {detail}")
                    stop_reason = (
                        "AUTHORIZATION_DENIED" if code in DENIED_CODES else "EXECUTION_ERROR"
                    )
                    self._record_policy(self.last_action, stop_reason, code, detail)
                    return self._outcome(stop_reason, code)
                self._current_page = page
                progress_outcome, progress_feedback = self._finalize_pending_action(page)
                if progress_outcome is not None:
                    return progress_outcome
                if progress_feedback is not None:
                    previous_feedback = progress_feedback
                if self.pause_event.is_set():
                    outcome, pause_feedback = await self._manual_pause_step()
                    if outcome is not None:
                        return outcome
                    if pause_feedback:
                        previous_feedback = pause_feedback
                    continue
                self.model_calls += 1
                await self._persist_progress()
                auto_remaining, hard_remaining, _ = self._remaining_time(now_ms())
                timeout_ms = max(
                    100,
                    min(
                        settings.exploration_model_timeout_ms,
                        max(0, min(auto_remaining, hard_remaining)),
                    ),
                )
                try:
                    reply: ModelReply = await self._wait(
                        model_client.call_model(
                            system_prompt=model_client.SYSTEM_PROMPT,
                            user_prompt=self._prompt(page, previous_feedback),
                            timeout_ms=timeout_ms,
                        ),
                        honor_pause=True,
                    )
                except _Paused:
                    self._append_timeline(
                        "notice", "suggestion_discarded", "", "暂停前未执行的模型建议已丢弃"
                    )
                    outcome, pause_feedback = await self._manual_pause_step()
                    if outcome is not None:
                        return outcome
                    if pause_feedback:
                        previous_feedback = pause_feedback
                    continue
                self.model_version = reply.model_version
                self.last_action = "model"
                await self._persist_progress()
                if self.pause_event.is_set():
                    self._append_timeline(
                        "notice", "suggestion_discarded", "", "暂停前未执行的模型建议已丢弃"
                    )
                    outcome, pause_feedback = await self._manual_pause_step()
                    if outcome is not None:
                        return outcome
                    if pause_feedback:
                        previous_feedback = pause_feedback
                    continue
                parsed = model_client.parse_action_text(reply.text)
                if parsed is None:
                    message = "模型输出无法解析为动作 JSON（格式错误）"
                    self._add_missing(message)
                    self._record_policy("model", "MODEL_ERROR", "MODEL_INVALID_FORMAT", message)
                    return self._outcome("MODEL_ERROR", "MODEL_INVALID_FORMAT")
                action_name = parsed.get("action") or parsed.get("type")
                if self.pause_event.is_set():
                    self._append_timeline(
                        "notice", "suggestion_discarded", "", "暂停前未执行的模型建议已丢弃"
                    )
                    outcome, pause_feedback = await self._manual_pause_step()
                    if outcome is not None:
                        return outcome
                    if pause_feedback:
                        previous_feedback = pause_feedback
                    continue
                if action_name == "finish":
                    await self._require_permission()
                    basis = _sanitize_text(parsed.get("basis"), 480)
                    conclusion_text = _sanitize_text(parsed.get("conclusion"), 480)
                    goal_reached = parsed.get("goal_reached") is True
                    raw_findings = parsed.get("findings")
                    findings: list[dict[str, Any]] = []
                    if isinstance(raw_findings, list):
                        for item in raw_findings[:20]:
                            if not isinstance(item, dict):
                                continue
                            text = _sanitize_text(item.get("text"), 480)
                            raw_refs = item.get("steps", item.get("step_refs", item.get("step")))
                            if isinstance(raw_refs, int) and not isinstance(raw_refs, bool):
                                raw_refs = [raw_refs]
                            if not isinstance(raw_refs, list):
                                raw_refs = []
                            refs: list[int] = []
                            for ref in raw_refs:
                                if (
                                    isinstance(ref, int)
                                    and not isinstance(ref, bool)
                                    and 1 <= ref <= 100_000
                                    and ref not in refs
                                ):
                                    refs.append(ref)
                            if text and refs:
                                findings.append({"text": text, "step_refs": refs[:20]})
                    for finding in findings:
                        finding_step = len(self.evidence) + 1
                        try:
                            finding_evidence = Evidence.model_validate(
                                {
                                    "source": "agent",
                                    "step": finding_step,
                                    "object": (self.current_path or "/")[:256],
                                    "observed_at_ms": now_ms(),
                                    "facts": {
                                        "action": "finding",
                                        "text": finding["text"],
                                        "step_refs": finding["step_refs"],
                                    },
                                    "attachment_ref": None,
                                    "missing_reason": None,
                                }
                            ).model_dump(mode="json")
                            self.evidence.append(finding_evidence)
                        except ValidationError:
                            pass
                    step_no = len(self.evidence) + 1
                    try:
                        finish_facts: dict[str, Any] = {
                            "action": "finish",
                            "goal_reached": goal_reached,
                            "goal_basis": basis,
                        }
                        if conclusion_text:
                            finish_facts["conclusion"] = conclusion_text
                        finish_evidence = Evidence.model_validate(
                            {
                                "source": "agent",
                                "step": step_no,
                                "object": (self.current_path or "/")[:256],
                                "observed_at_ms": now_ms(),
                                "facts": finish_facts,
                                "attachment_ref": None,
                                "missing_reason": None,
                            }
                        ).model_dump(mode="json")
                        self.evidence.append(finish_evidence)
                    except ValidationError:
                        pass
                    self.last_action = "finish"
                    if goal_reached and basis:
                        await self._persist_progress()
                        return self._outcome("GOAL_REACHED", None)
                    if goal_reached:
                        self._add_missing("模型未给出可复核的目标到达依据")
                    await self._persist_progress()
                    return self._outcome("GOAL_NOT_REACHED", None)
                if action_name == "ask_user":
                    try:
                        question = validate_ask_user_action(parsed)
                    except AskUserValidationError as exc:
                        previous_feedback = self._reject_suggestion(
                            "ask_user", f"提问无效：{exc}。请修正后重试。"
                        )
                        continue
                    if normalize_question(question.question) in self._answered_questions:
                        previous_feedback = self._reject_suggestion(
                            "ask_user",
                            "该问题已有答复，请不要重复提问，直接使用已回答的信息。",
                        )
                        continue
                    self.last_action = "ask_user"
                    interaction = await self._wait_for_clarification(question)
                    if interaction.state == "ENDED":
                        self._record_interaction(question, "end", interaction.reply_text)
                        self._append_timeline(
                            "notice", "clarification_ended", "", "用户结束补充信息"
                        )
                        raise _ResultStopped(
                            "USER_INPUT_REQUIRED", "USER_ENDED", "用户选择结束补充信息"
                        )
                    answer = interaction.reply_text or ""
                    sanitized_answer = _sanitize_text(answer, 300, multiline=True)
                    self._record_interaction(question, "answer", answer)
                    self._append_timeline("notice", "clarified", "", "已收到补充信息")
                    self._clarifications.append(
                        {
                            "question": _sanitize_text(question.question, 300),
                            "answer": sanitized_answer,
                        }
                    )
                    if len(self._clarifications) > 6:
                        del self._clarifications[:-6]
                    self._answered_questions.add(normalize_question(question.question))
                    previous_feedback = (
                        "已收到用户补充信息，请保留原始目标并遵守已答复约束继续执行。"
                    )
                    await self._persist_progress()
                    continue
                if action_name == "navigate":
                    path = self._resolve_navigate_path(parsed)
                    if self.steps_executed >= self.max_steps:
                        return self._stop_budget("STEPS_EXCEEDED", "超过动作步数预算")
                    await self._require_permission()
                    outcome = await self._execute_action(
                        {"type": "open", "path": path},
                        action_name="open",
                        target_display=path,
                        locator=None,
                    )
                    if outcome is not None:
                        return outcome
                    previous_feedback = self._consume_action_feedback(
                        f"已执行 open，当前页面 {self.current_path}"
                    )
                    continue
                if action_name == "press":
                    key = parsed.get("key")
                    if not isinstance(key, str) or not valid_key_sequence(key):
                        previous_feedback = self._reject_suggestion(
                            "press", "按键必须是受支持的固定键名或组合键，请重新选择。"
                        )
                        continue
                    if self.steps_executed >= self.max_steps:
                        return self._stop_budget("STEPS_EXCEEDED", "超过动作步数预算")
                    await self._require_permission()
                    outcome = await self._execute_action(
                        {"type": "press", "key": key},
                        action_name="press",
                        target_display=key,
                        locator=None,
                    )
                    if outcome is not None:
                        return outcome
                    previous_feedback = self._consume_action_feedback(
                        f"已执行 press，当前页面 {self.current_path}"
                    )
                    continue
                if action_name == "wait" and parsed.get("path") is not None:
                    if parsed.get("index") is not None or parsed.get("element") is not None:
                        previous_feedback = self._reject_suggestion(
                            "wait", "等待动作只能在控件索引与站内路径中选择其一。"
                        )
                        continue
                    raw_path = parsed.get("path")
                    if not isinstance(raw_path, str) or not raw_path.strip():
                        previous_feedback = self._reject_suggestion(
                            "wait", "等待路径必须是当前站内路径，请重新选择。"
                        )
                        continue
                    try:
                        wait_path = self._resolve_navigate_path({"path": raw_path})
                    except _ResultStopped:
                        previous_feedback = self._reject_suggestion(
                            "wait", "等待路径必须是当前站内路径，请重新选择。"
                        )
                        continue
                    if self.steps_executed >= self.max_steps:
                        return self._stop_budget("STEPS_EXCEEDED", "超过动作步数预算")
                    await self._require_permission()
                    outcome = await self._execute_action(
                        {"type": "wait", "path": wait_path},
                        action_name="wait",
                        target_display=wait_path,
                        locator=None,
                    )
                    if outcome is not None:
                        return outcome
                    previous_feedback = self._consume_action_feedback(
                        f"已执行 wait，当前页面 {self.current_path}"
                    )
                    continue
                if action_name in (
                    "click",
                    "read",
                    "fill",
                    "select",
                    "check",
                    "hover",
                    "wait",
                ):
                    action_kind: str = str(action_name)
                    raw_index = parsed.get("index", parsed.get("element"))
                    if type(raw_index) is not int:
                        previous_feedback = self._reject_suggestion(
                            action_kind,
                            "控件索引必须是整数且只对当次页面快照有效，请重新选择。",
                        )
                        continue
                    elements = page.get("elements", [])
                    if raw_index < 0 or raw_index >= len(elements):
                        previous_feedback = self._reject_suggestion(
                            action_kind,
                            "控件索引不在当次页面快照的可用控件列表中，请重新选择。",
                        )
                        continue
                    element = elements[raw_index]
                    raw_target = element.get("target") if isinstance(element, dict) else None
                    target = _valid_target(raw_target)
                    if target is None:
                        previous_feedback = self._reject_suggestion(
                            action_kind,
                            "所选控件缺少稳定的角色名称、标签、占位符或测试标识，请重新选择。",
                        )
                        continue
                    action_payload: dict[str, Any] = {"type": action_kind, "target": target}
                    fill_sensitive = isinstance(element, dict) and element.get("sensitive") is True
                    if action_kind == "fill":
                        value = parsed.get("value")
                        if (
                            not isinstance(value, str)
                            or len(value) > MAX_FILL_VALUE_LENGTH
                            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
                        ):
                            previous_feedback = self._reject_suggestion(
                                action_kind, "填写值必须是有效文本且不能超过长度上限。"
                            )
                            continue
                        action_payload["value"] = value
                    if action_kind == "select":
                        has_value = "value" in parsed
                        has_label = "label" in parsed
                        if has_value == has_label:
                            previous_feedback = self._reject_suggestion(
                                action_kind, "选择动作必须提供选项值或选项文本之一。"
                            )
                            continue
                        option_key = "value" if has_value else "label"
                        option_value = parsed.get(option_key)
                        if (
                            not isinstance(option_value, str)
                            or len(option_value) == 0
                            or len(option_value) > MAX_OPTION_TEXT_LENGTH
                            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in option_value)
                            or (option_key == "label" and not option_value.strip())
                        ):
                            previous_feedback = self._reject_suggestion(
                                action_kind, "选择项无效或超出长度上限，请重新选择。"
                            )
                            continue
                        action_payload[option_key] = option_value
                    if action_kind == "check":
                        checked_value = parsed.get("checked")
                        if type(checked_value) is not bool:
                            previous_feedback = self._reject_suggestion(
                                action_kind, "勾选状态必须是 true 或 false。"
                            )
                            continue
                        action_payload["checked"] = checked_value
                    if self.steps_executed >= self.max_steps:
                        return self._stop_budget("STEPS_EXCEEDED", "超过动作步数预算")
                    await self._require_permission()
                    raw_label = element.get("label") if isinstance(element, dict) else None
                    label = _clip(raw_label, 120)
                    display = label or str(
                        target.get("name")
                        or target.get("testid")
                        or target.get("label")
                        or target.get("placeholder")
                        or action_kind
                    )
                    outcome = await self._execute_action(
                        action_payload,
                        action_name=action_kind,
                        target_display=display,
                        locator=target,
                        fill_sensitive=fill_sensitive,
                    )
                    if outcome is not None:
                        return outcome
                    previous_feedback = self._consume_action_feedback(
                        f"已执行 {action_kind}，当前页面 {self.current_path}"
                    )
                    continue
                previous_feedback = self._reject_suggestion(
                    action_name,
                    f"未知动作 {str(action_name)}，只允许 navigate、click、read、fill、press、"
                    "select、check、hover、wait、ask_user、finish。",
                )
            except _Paused:
                self._append_timeline(
                    "notice", "suggestion_discarded", "", "暂停前未执行的模型建议已丢弃"
                )
                outcome, pause_feedback = await self._manual_pause_step()
                if outcome is not None:
                    return outcome
                if pause_feedback:
                    previous_feedback = pause_feedback
                continue
            except _Cancelled:
                return self._cancelled_outcome()
            except _DeadlineReached:
                return self._stop_budget("DURATION_EXCEEDED", "超过执行时长上限")
            except _LeaseLost:
                return self._deal_with_lease_lost()
            except _ExecutorLost:
                return self._executor_lost_outcome()
            except _AccessDenied as exc:
                return self._denied_outcome(exc)
            except ModelFailure as exc:
                return self._model_failure_outcome(exc)
            except _ExecutorFailure as exc:
                if exc.code in ("SESSION_LEASE_LOST", "SESSION_EXPIRED"):
                    return self._executor_lost_outcome()
                return self._executor_failure_outcome(exc)
            except _ResultStopped as exc:
                self._add_missing(f"停止原因: {exc.detail}")
                self._record_policy(self.last_action, exc.stop_reason, exc.code, exc.detail)
                return self._outcome(exc.stop_reason, exc.code)

    def _deal_with_lease_lost(self) -> ExplorationOutcome | None:
        if self.db_lease_lost and not self.cancel_event.is_set():
            return None
        if self.deadline_reached:
            return self._stop_budget("DURATION_EXCEEDED", "超过执行时长上限")
        if self.executor_lost:
            return self._executor_lost_outcome()
        if self.cancel_event.is_set():
            return self._cancelled_outcome()
        return None

    def _record_hook(self, kind: str, result: dict[str, Any]) -> None:
        step_no = len(self.evidence) + 1
        dataset_id = str(result.get("dataset_id") or "")
        facts: dict[str, Any] = {
            "action": kind,
            "target": dataset_id,
            "ok": result.get("ok") is True,
            "status": int(result.get("status") or 0),
            "duration_ms": int(result.get("duration_ms") or 0),
            "dataset_id": dataset_id,
        }
        detail = result.get("detail")
        if isinstance(detail, str) and detail:
            facts["detail"] = _clip(detail, 300)
        missing_reason = None
        if result.get("ok") is not True:
            missing_reason = _bounded_reason(detail, "环境钩子失败")
        try:
            entry = Evidence.model_validate(
                {
                    "source": "environment",
                    "step": step_no,
                    "object": (dataset_id or kind)[:256],
                    "observed_at_ms": now_ms(),
                    "facts": facts,
                    "attachment_ref": None,
                    "missing_reason": missing_reason,
                }
            ).model_dump(mode="json")
        except ValidationError:
            return
        self.evidence.append(entry)

    async def _finish_cleanup_hook(self) -> None:
        if not self.hooks or not self.dataset_id or self.cleanup_attempted:
            return
        if not (self.reset_ok or self.session_established):
            return
        self.cleanup_attempted = True
        _reset_url, cleanup_url = self.hooks
        try:
            result = await call_site_hook("cleanup", cleanup_url, self.dataset_id)
        except Exception:  # noqa: BLE001 - cleanup must not hide the exploration result
            result = {
                "ok": False,
                "status": 0,
                "duration_ms": 0,
                "dataset_id": self.dataset_id,
                "code": "CLEANUP_FAILED",
                "detail": "清理失败: 未知原因",
            }
        self._record_hook("cleanup", result)
        if result.get("ok") is not True:
            self._add_missing(_bounded_reason(result.get("detail"), "清理失败"))

    async def run(self) -> ExplorationOutcome | None:
        outcome: ExplorationOutcome | None = None
        try:
            outcome = await self._run()
        finally:
            await self._finish_cleanup_hook()
        if outcome is not None:
            outcome.steps = list(self.evidence)
            outcome.missing_evidence = list(self.missing_evidence)
        return outcome

    async def _run(self) -> ExplorationOutcome | None:
        try:
            await self._require_permission()
        except _AccessDenied as exc:
            return self._denied_outcome(exc)
        try:
            model_client.require_model_config()
        except ModelFailure as exc:
            self._add_missing(exc.message)
            return self._outcome(exc.stop_reason, exc.code)
        now_wall = now_ms()
        self.started_wall = now_wall
        self.deadline_ms = now_wall + min(
            self.max_duration_ms, settings.exploration_hard_deadline_ms
        )
        lease_until = min(now_wall + settings.lease_ms, self.deadline_ms)
        assert self.target is not None
        if self.target.reset_url and self.target.cleanup_url:
            self.hooks = (self.target.reset_url, self.target.cleanup_url)
            self.dataset_id = hook_dataset_id(self.lease.request_id)
        policy = self.target.hosted_policy()
        try:
            prepared = await self._wait(
                asyncio.to_thread(
                    self.client.prepare,
                    {
                        "task_id": self.task_id,
                        "epoch": self.lease.epoch,
                        "policy": policy,
                        "deadline_ms": self.deadline_ms,
                        "lease_until_ms": lease_until,
                        "login_wait_timeout_ms": settings.browser_login_wait_timeout_ms,
                    },
                )
            )
        except ExecutorClientError as exc:
            return self._executor_failure_outcome(_ExecutorFailure(exc.code, exc.message))
        session_id = prepared.get("session_id") if isinstance(prepared, dict) else None
        if (
            not isinstance(session_id, str)
            or not session_id
            or prepared.get("task_id") != self.task_id
            or prepared.get("epoch") != self.lease.epoch
            or prepared.get("seq") != 0
            or prepared.get("deadline_ms") != self.deadline_ms
            or prepared.get("lease_until_ms") != lease_until
        ):
            return self._executor_failure_outcome(
                _ExecutorFailure("PROTOCOL_ERROR", "浏览器执行器准备响应不匹配")
            )
        self.session_id = session_id
        self.session_established = True
        self.seq = 0
        self.lease_until_ms = lease_until
        executor = prepared.get("executor")
        if isinstance(executor, dict) and isinstance(executor.get("version"), str):
            self.executor_version = executor["version"]
        elif isinstance(prepared.get("browser_version"), str):
            self.executor_version = prepared["browser_version"]
        else:
            self.executor_version = "unknown"
        if not await mark_exploration_dispatched(self.lease, now_ms()):
            state = await fetch_execution_state(self.lease.request_id)
            await self._stop_session("cancelled")
            if state == "CANCELLING":
                return self._cancelled_outcome()
            return None
        self.dispatched = True
        await open_exploration_browser_session(
            session_id=self.session_id,
            task_id=self.task_id,
            request_id=self.lease.request_id,
            owner_user_id=self.lease.owner_user_id,
            epoch=self.lease.epoch,
            deadline_ms=self.deadline_ms,
            lease_until_ms=lease_until,
            created_ms=now_ms(),
        )
        self.session_row_opened = True
        self.start_monitor()
        current_state = await fetch_execution_state(self.lease.request_id)
        if current_state == "PAUSING":
            self.pause_event.set()
        try:
            if self.hooks and self.dataset_id is not None:
                reset_url, _cleanup_url = self.hooks
                reset_result = await call_site_hook("reset", reset_url, self.dataset_id)
                self._record_hook("reset", reset_result)
                if reset_result.get("ok") is not True:
                    self._add_missing(
                        _bounded_reason(reset_result.get("detail"), "测试数据重置失败")
                    )
                    return self._outcome("EXECUTION_ERROR", "ENVIRONMENT_PREPARE_FAILED")
                self.reset_ok = True
            outcome = await self._loop()
            return outcome
        finally:
            await self.stop_monitor()
            if self.executor_lost:
                reason = "lost"
            elif self.db_lease_lost:
                reason = "lease_lost"
            elif self.cancel_event.is_set():
                reason = "cancelled"
            else:
                reason = "completed"
            await self._stop_session(reason)


async def _cleanup_artifacts(keys: list[str]) -> None:
    for key in keys:
        try:
            await storage.delete_object(key)
        except Exception:  # noqa: BLE001
            logger.warning("failed to delete staged exploration artifact %s", key)


async def process_exploration_lease(lease: ExplorationLease) -> None:
    async with async_session_factory() as session:
        request = await session.get(ExplorationRequestModel, lease.request_id)
    if request is None:
        return
    runner = HostedExplorationRunner(lease, request)
    outcome: ExplorationOutcome | None = None
    try:
        outcome = await runner.run()
    except Exception:  # noqa: BLE001
        logger.exception("hosted exploration crashed for %s", lease.request_id)
        outcome = None
    if outcome is None:
        await runner._stop_session("cancelled")  # noqa: SLF001
        await _cleanup_artifacts(runner.staged_keys)
        return
    committed = await commit_exploration_result(lease, outcome, now_ms())
    if not committed and outcome.state != "CANCELLED":
        state = await fetch_execution_state(lease.request_id)
        if state == "CANCELLING":
            cancelled = runner._cancelled_outcome()  # noqa: SLF001
            if await commit_exploration_result(lease, cancelled, now_ms()):
                committed = True
                outcome = cancelled
    if committed:
        runner.staged_keys.clear()
    else:
        await _cleanup_artifacts(runner.staged_keys)


async def drain_exploration(
    request_id: str, worker_id: str | None = None, max_attempts: int = 4
) -> None:
    """Synchronously process one exploration request (used by task receiver/tests)."""
    worker = worker_id or f"worker-{os.getpid()}"
    for _ in range(max_attempts):
        lease = await claim_next_exploration(
            worker, now_ms(), accept=lambda item: item == request_id
        )
        if lease is None:
            break
        await process_exploration_lease(lease)
