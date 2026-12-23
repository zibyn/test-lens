"""Hosted exploration worker runner: model suggestions + isolated browser actions."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import time
from typing import Any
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
    ExplorationLease,
    ExplorationOutcome,
    PendingExplorationArtifact,
    claim_next_exploration,
    close_exploration_browser_session,
    commit_exploration_result,
    fetch_execution_state,
    mark_exploration_dispatched,
    open_exploration_browser_session,
    renew_exploration_lease,
    touch_exploration_browser_session,
    update_exploration_progress,
)
from test_lens.exploration.model import ModelFailure, ModelReply
from test_lens.exploration.models import ExplorationRequestModel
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
    {"button", "link", "summary", "checkbox", "radio", "tab", "menuitem", "textbox"}
)
TESTID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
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

    def _login_supported(self) -> bool:
        return self.target is not None and self.target.login is not None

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

    async def _after_login_resume(self, action_name: str) -> ExplorationOutcome | None:
        await self._require_permission()
        page = await self._observe_hosted()
        if page.get("sensitive") is True:
            return self._sensitive_stop(
                action_name,
                page=True,
                login_required=page.get("login_required") is True,
            )
        if page.get("ok") is not True:
            raw_code = page.get("code")
            code = raw_code if isinstance(raw_code, str) else "STEP_ERROR"
            detail = _bounded_reason(page.get("reason"), code)
            stop_reason = "AUTHORIZATION_DENIED" if code in DENIED_CODES else "EXECUTION_ERROR"
            self._add_missing(f"停止原因: {detail}")
            self._record_policy(self.last_action, stop_reason, code, detail)
            return self._outcome(stop_reason, code)
        return None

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

    async def _wait(self, coro: Any) -> Any:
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
                await asyncio.wait({task}, timeout=0.05)
            return task.result()
        finally:
            if not task.done():
                task.cancel()
                task.add_done_callback(
                    lambda item: item.exception() if not item.cancelled() else None
                )

    async def _execute_hosted(self, action: dict[str, Any]) -> dict[str, Any]:
        if self.session_id is None or self.deadline_ms is None:
            raise _ExecutorFailure("EXECUTOR_UNAVAILABLE", "浏览器会话尚未准备")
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

    async def _observe_hosted(self) -> dict[str, Any]:
        if self.session_id is None or self.deadline_ms is None:
            raise _ExecutorFailure("EXECUTOR_UNAVAILABLE", "浏览器会话尚未准备")
        async with self.io_lock:
            try:
                data = await self._wait(
                    asyncio.to_thread(
                        self.client.observe,
                        self.session_id,
                        {"task_id": self.task_id, "epoch": self.lease.epoch},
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

    def _record_action(
        self,
        *,
        action_name: str,
        target_display: str,
        locator: dict[str, Any] | None,
        attachment_ref: str | None,
        missing_reason: str | None,
        extra_facts: dict[str, Any],
    ) -> None:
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
                }
            ).model_dump(mode="json")
        except ValidationError:
            logger.warning(
                "invalid exploration evidence for %s step %s",
                self.lease.request_id,
                step_no,
            )
            return
        self.evidence.append(entry)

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
    ) -> ExplorationOutcome | None:
        login_retry_used = False
        while True:
            try:
                result = await self._execute_hosted(action)
            except _ExecutorFailure as exc:
                if (
                    exc.code == "LOGIN_REQUIRED"
                    and self._login_supported()
                    and not login_retry_used
                ):
                    login_retry_used = True
                    await self._enter_login_wait()
                    resumed = await self._after_login_resume(action_name)
                    if resumed is not None:
                        return resumed
                    continue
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
                    await self._enter_login_wait()
                    resumed = await self._after_login_resume(action_name)
                    if resumed is not None:
                        return resumed
                    continue
                if action_name == "open" and code == "ACTION_FAILED":
                    code = "TARGET_UNREACHABLE"
                detail = _bounded_reason(result.get("detail"), code)
                if code in DENIED_CODES or result.get("stop_reason") == "AUTHORIZATION_DENIED":
                    stop_reason = "AUTHORIZATION_DENIED"
                else:
                    stop_reason = "EXECUTION_ERROR"
                self._add_missing(f"停止原因: {detail}")
                self._record_policy(action_name, stop_reason, code, detail)
                return self._outcome(stop_reason, code)
            break
        shot = result.get("screenshot")
        if result.get("login_required") is True and self._login_supported():
            await self._enter_login_wait()
            resumed_outcome = await self._after_login_resume(action_name)
            if resumed_outcome is not None:
                return resumed_outcome
            shot = {
                "status": "MISSING",
                "code": "LOGIN_REQUIRED",
                "reason": "登录等待，未保存登录页面截图",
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
        self._record_action(
            action_name=action_name,
            target_display=target_display,
            locator=locator,
            attachment_ref=attachment_ref,
            missing_reason=missing_reason,
            extra_facts=action_facts,
        )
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
        return None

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
        try:
            await self._require_permission()
            if self.steps_executed >= self.max_steps:
                return self._stop_budget("STEPS_EXCEEDED", "超过动作步数预算")
            initial_path = self._initial_path()
            self.current_path = starting_path = urlsplit(initial_path).path or "/"
            outcome = await self._execute_action(
                {"type": "open", "path": initial_path},
                action_name="open",
                target_display=starting_path,
                locator=None,
            )
            if outcome is not None:
                return outcome
            self.current_path = starting_path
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

        previous_feedback: str | None = None
        while True:
            try:
                if self.cancel_event.is_set():
                    return self._cancelled_outcome()
                if self.lost_event.is_set():
                    raise _LeaseLost()
                await self._require_permission()
                auto_remaining, hard_remaining, _ = self._remaining_time(now_ms())
                if hard_remaining <= 0 or auto_remaining <= 0:
                    return self._stop_budget("DURATION_EXCEEDED", "超过执行时长预算")
                if self.model_calls >= self.max_model_calls:
                    return self._stop_budget("MODEL_CALLS_EXCEEDED", "超过模型调用预算")
                page = await self._observe_hosted()
                if page.get("sensitive") is True:
                    if page.get("login_required") is True and self._login_supported():
                        await self._enter_login_wait()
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
                reply: ModelReply = await self._wait(
                    model_client.call_model(
                        system_prompt=model_client.SYSTEM_PROMPT,
                        user_prompt=self._prompt(page, previous_feedback),
                        timeout_ms=timeout_ms,
                    )
                )
                self.model_version = reply.model_version
                self.last_action = "model"
                await self._persist_progress()
                parsed = model_client.parse_action_text(reply.text)
                if parsed is None:
                    message = "模型输出无法解析为动作 JSON（格式错误）"
                    self._add_missing(message)
                    self._record_policy("model", "MODEL_ERROR", "MODEL_INVALID_FORMAT", message)
                    return self._outcome("MODEL_ERROR", "MODEL_INVALID_FORMAT")
                action_name = parsed.get("action") or parsed.get("type")
                if action_name == "finish":
                    await self._require_permission()
                    basis = _clip(parsed.get("basis"), 480)
                    goal_reached = parsed.get("goal_reached") is True
                    step_no = len(self.evidence) + 1
                    try:
                        finish_evidence = Evidence.model_validate(
                            {
                                "source": "agent",
                                "step": step_no,
                                "object": (self.current_path or "/")[:256],
                                "observed_at_ms": now_ms(),
                                "facts": {
                                    "action": "finish",
                                    "goal_reached": goal_reached,
                                    "goal_basis": basis,
                                },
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
                    previous_feedback = f"已执行 open，当前页面 {self.current_path}"
                    continue
                if action_name == "press":
                    key = parsed.get("key")
                    if not isinstance(key, str) or not valid_key_sequence(key):
                        previous_feedback = "按键必须是受支持的固定键名或组合键，请重新选择。"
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
                    previous_feedback = f"已执行 press，当前页面 {self.current_path}"
                    continue
                if action_name == "wait" and parsed.get("path") is not None:
                    if parsed.get("index") is not None or parsed.get("element") is not None:
                        previous_feedback = "等待动作只能在控件索引与站内路径中选择其一。"
                        continue
                    raw_path = parsed.get("path")
                    if not isinstance(raw_path, str) or not raw_path.strip():
                        previous_feedback = "等待路径必须是当前站内路径，请重新选择。"
                        continue
                    try:
                        wait_path = self._resolve_navigate_path({"path": raw_path})
                    except _ResultStopped:
                        previous_feedback = "等待路径必须是当前站内路径，请重新选择。"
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
                    previous_feedback = f"已执行 wait，当前页面 {self.current_path}"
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
                        previous_feedback = (
                            f"控件索引 {raw_index!r} 不在当前可用控件列表中，请重新选择。"
                        )
                        continue
                    elements = page.get("elements", [])
                    if raw_index < 0 or raw_index >= len(elements):
                        previous_feedback = (
                            f"控件索引 {raw_index} 不在当前可用控件列表中，请重新选择。"
                        )
                        continue
                    element = elements[raw_index]
                    raw_target = element.get("target") if isinstance(element, dict) else None
                    target = _valid_target(raw_target)
                    if target is None:
                        previous_feedback = (
                            "所选控件缺少稳定的角色名称、标签、占位符或测试标识，请重新选择。"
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
                            previous_feedback = "填写值必须是有效文本且不能超过长度上限。"
                            continue
                        action_payload["value"] = value
                    if action_kind == "select":
                        has_value = "value" in parsed
                        has_label = "label" in parsed
                        if has_value == has_label:
                            previous_feedback = "选择动作必须提供选项值或选项文本之一。"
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
                            previous_feedback = "选择项无效或超出长度上限，请重新选择。"
                            continue
                        action_payload[option_key] = option_value
                    if action_kind == "check":
                        checked_value = parsed.get("checked")
                        if type(checked_value) is not bool:
                            previous_feedback = "勾选状态必须是 true 或 false。"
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
                    previous_feedback = f"已执行 {action_kind}，当前页面 {self.current_path}"
                    continue
                previous_feedback = (
                    f"未知动作 {str(action_name)}，只允许 navigate、click、read、fill、press、"
                    "select、check、hover、wait、finish。"
                )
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
