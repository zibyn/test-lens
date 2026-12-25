"""Worker runtime: task processing, live subprocess runner and Supervisor."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import re
import shutil
import signal
import sys
import tempfile
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from sqlalchemy import text

from test_lens.browser_handoff import end_login, fetch_login, open_login_wait
from test_lens.catalog import target_service as catalog_target_service
from test_lens.config import settings
from test_lens.evaluation.results import evaluate, minimal_result
from test_lens.execution import service as execution_service
from test_lens.execution.adapters.browser import (
    ExecutorClientError,
    HostedExecutorClient,
    call_site_hook,
    hook_dataset_id,
    target_hook_urls,
)
from test_lens.execution.heartbeat import heartbeat
from test_lens.execution.mode import manifest_execution_mode
from test_lens.execution.models import RunModel, TrialModel
from test_lens.execution.plan import resolve_path
from test_lens.execution.scheduler import (
    ClaimCandidate,
    Lease,
    PendingArtifact,
    TrialOutcome,
    claim_next,
    commit_trial,
    finalize_pending,
    mark_dispatched,
    reap_expired,
    release_undispatched,
    renew_lease,
)
from test_lens.exploration.access import ExplorationAccessError, authorize_execution_target
from test_lens.exploration.execution import (
    ExplorationLease,
    claim_next_exploration,
    reap_expired_explorations,
)
from test_lens.exploration.runner import process_exploration_lease
from test_lens.identity import target_service
from test_lens.identity.credentials import LoginCredentialError
from test_lens.shared import storage
from test_lens.shared.canonical import canonical_json
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.errors import ProtocolError
from test_lens.shared.evidence import Evidence
from test_lens.shared.ids import new_id
from test_lens.suites.models import SuiteVersionModel
from test_lens.suites.registry import registry, validate_output
from test_lens.suites.suggestion_service import (
    SuiteSuggestionLease,
    claim_next_suite_suggestion,
    process_suite_suggestion_lease,
    reap_expired_suite_suggestions,
)

logger = logging.getLogger(__name__)

ALLOWED_MEDIA_TYPES = frozenset({"application/json", "text/plain", "image/png", "image/jpeg"})
MAX_STANDARD_MESSAGE_BYTES = 64 * 1024
MAX_EVIDENCE_MESSAGE_BYTES = 9 * 1024 * 1024
SECRET_KEYS = frozenset(
    {
        "password",
        "passwd",
        "secret",
        "token",
        "access_token",
        "refresh_token",
        "authorization",
        "cookie",
        "api_key",
        "apikey",
    }
)


def _redact_value(value: Any) -> Any:
    if isinstance(value, dict):
        redacted: dict[str, Any] = {}
        for key, item in value.items():
            if key.lower() in SECRET_KEYS:
                redacted[key] = "***"
            else:
                redacted[key] = _redact_value(item)
        return redacted
    if isinstance(value, list):
        return [_redact_value(item) for item in value]
    return value


def _sanitize_artifact_bytes(data: bytes, media_type: str) -> bytes:
    if media_type == "application/json":
        try:
            parsed = json.loads(data.decode("utf-8"))
        except UnicodeDecodeError, json.JSONDecodeError:
            return data
        return canonical_json(_redact_value(parsed)).encode("utf-8")
    return data


def _safe_diagnostics(value: Any) -> dict[str, Any] | None:
    if not isinstance(value, dict):
        return None
    safe = _redact_value(value)
    try:
        encoded = canonical_json(safe).encode("utf-8")
    except TypeError, ValueError:
        return None
    if len(encoded) > 32_768:
        return {"omitted": True, "bytes": len(encoded)}
    return safe


def _materialize_artifact(data: bytes, media_type: str) -> tuple[bytes, str, str, int]:
    if media_type not in ALLOWED_MEDIA_TYPES:
        raise ProtocolError("ARTIFACT_INVALID", f"不允许的附件类型: {media_type}")
    sanitized = _sanitize_artifact_bytes(data, media_type)
    if len(sanitized) > 10 * 1024 * 1024:
        raise ProtocolError("ARTIFACT_INVALID", "附件超过 10 MiB 上限")
    digest = hashlib.sha256(sanitized).hexdigest()
    artifact_id = new_id("art")
    return sanitized, digest, artifact_id, len(sanitized)


def _stage_child_file(
    work_dir: Path,
    file_entry: Any,
    *,
    run_id: str,
    trial_id: str,
    epoch: int,
    step_id: str,
) -> tuple[PendingArtifact, bytes, dict[str, Any]]:
    if not isinstance(file_entry, dict):
        raise ProtocolError("ARTIFACT_INVALID", "附件描述必须是对象")
    name = file_entry.get("name")
    media_type = file_entry.get("media_type")
    if not isinstance(name, str) or not name or "\\" in name or name.startswith("/"):
        raise ProtocolError("ARTIFACT_INVALID", "附件路径必须是相对路径")
    relative = Path(name)
    if relative.is_absolute() or any(part in ("..", "") for part in relative.parts):
        raise ProtocolError("ARTIFACT_INVALID", "附件路径越界")
    if not isinstance(media_type, str):
        raise ProtocolError("ARTIFACT_INVALID", "附件缺少 media_type")
    files_root = (work_dir / "files").resolve()
    unresolved = files_root
    for part in relative.parts:
        unresolved = unresolved / part
        if unresolved.is_symlink():
            raise ProtocolError("ARTIFACT_INVALID", "附件不能是符号链接")
    candidate = unresolved.resolve()
    if files_root not in candidate.parents:
        raise ProtocolError("ARTIFACT_INVALID", "附件路径越界")
    if not candidate.is_file():
        raise ProtocolError("ARTIFACT_INVALID", "附件不存在")
    if candidate.stat().st_size > 10 * 1024 * 1024:
        raise ProtocolError("ARTIFACT_INVALID", "附件超过 10 MiB 上限")
    raw = candidate.read_bytes()
    sanitized, digest, artifact_id, size = _materialize_artifact(raw, media_type)
    object_key = f"artifacts/{run_id}/{trial_id}/{epoch}/{artifact_id}"
    artifact = PendingArtifact(
        id=artifact_id,
        step_id=step_id,
        epoch=epoch,
        media_type=media_type,
        object_key=object_key,
        sha256=digest,
        bytes=size,
        created_ms=now_ms(),
    )
    return artifact, sanitized, {"name": name, "artifact_id": artifact_id, "sha256": digest}


async def _publish_artifact(artifact: PendingArtifact, body: bytes) -> None:
    await storage.put_bytes(artifact.object_key, body, artifact.media_type)


def _bounded_reason(value: Any, fallback: str) -> str:
    text = value if isinstance(value, str) else fallback
    text = "".join(ch for ch in text if ord(ch) >= 0x20 and ord(ch) != 0x7F).strip()
    return text[:300] or fallback


def _capture_code(value: Any) -> str:
    if isinstance(value, str) and re.fullmatch(r"[A-Z][A-Z0-9_]{0,63}", value):
        return value
    return "CAPTURE_MISSING"


def _validated_evidence(entry: dict[str, Any]) -> dict[str, Any]:
    return Evidence.model_validate(entry).model_dump(mode="json")


def _uncovered_errors(
    case: dict[str, Any], step_errors: list[tuple[str, str]], extra: list[str]
) -> tuple[str, ...]:
    referenced: set[str] = set()
    for check in case["checks"]:
        actual_parts = check["actual"].split(".")
        if actual_parts[0] == "facts" and len(actual_parts) >= 2:
            referenced.add(actual_parts[1])
        expected = check.get("expected")
        if isinstance(expected, dict):
            ref = expected.get("$", "")
            ref_parts = ref.split(".")
            if ref_parts[0] == "facts" and len(ref_parts) >= 2:
                referenced.add(ref_parts[1])
    errors = [code for step_id, code in step_errors if step_id not in referenced]
    errors.extend(extra)
    return tuple(errors)


class _StepTimeout(Exception):
    pass


class _TrialCancelled(Exception):
    pass


class _LeaseLost(Exception):
    pass


class _ProcessExited(Exception):
    pass


class _InitFailed(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.code = code


class _LiveRunner:
    def __init__(
        self,
        lease: Lease,
        run: RunModel,
        trial: Any,
        suite_spec: dict[str, Any],
        work_dir: Path,
    ) -> None:
        self.lease = lease
        self.run_record = run
        self.trial = trial
        self.suite_spec = suite_spec
        snapshot = run.manifest
        plan = snapshot["plan"]
        self.execution_mode = manifest_execution_mode(plan)
        self.build = plan["build"]
        self.system = plan["system"]
        self.allowed_connections = snapshot.get("allowed_connections", [])
        self.case = next(c for c in suite_spec["cases"] if c["id"] == trial.case_id)
        row = next(r for r in self.case["rows"] if r["id"] == trial.row_id)
        self.row = row
        self.work_dir = work_dir
        self.facts: dict[str, Any] = {}
        self.trace_steps: list[dict[str, Any]] = []
        self.browser_operations: list[dict[str, Any]] = []
        self.step_errors: list[tuple[str, str]] = []
        self.artifacts: list[PendingArtifact] = []
        self.evidence: list[dict[str, Any]] = []
        self.staged_keys: list[str] = []
        self.write_blocked = False
        self.out_seq = 0
        self.last_in_seq = 0
        self.proc: asyncio.subprocess.Process | None = None
        self.cancel_event = asyncio.Event()
        self.lost_event = asyncio.Event()
        self.done_event = asyncio.Event()
        self.monitor_task: asyncio.Task[None] | None = None
        self.trial_deadline = time.monotonic() + settings.trial_timeout_ms / 1000
        self.target_task_id = f"{lease.run_id}:{lease.trial_id}"
        self.target_deadline_ms: int | None = None
        self.target_lease_until_ms: int | None = None
        self.browser_session: dict[str, Any] | None = None
        self.browser_session_stopped = False
        self.session_deadline_ms: int | None = None
        self.session_lease_until_ms: int | None = None
        self.session_seq = 0
        self.executor_lost = False
        self.db_lease_lost = False
        self.dispatched = False
        self.trace_wanted = False
        self.hooks: tuple[str, str] | None = None
        self.dataset_id: str | None = None
        self.reset_operation: dict[str, Any] | None = None
        self.cleanup_operation: dict[str, Any] | None = None
        self.reset_ok = False
        self.cleanup_attempted = False
        self.session_established = False
        if self.execution_mode == "browser":
            frozen_target = run.manifest.get("target") if isinstance(run.manifest, dict) else None
            if isinstance(frozen_target, dict):
                self.hooks = target_hook_urls(frozen_target.get("policy"))
            if self.hooks:
                self.dataset_id = hook_dataset_id(self.lease.trial_id)

    def _send(self, msg_type: str, payload: dict[str, Any]) -> None:
        assert self.proc is not None and self.proc.stdin is not None
        self.out_seq += 1
        message = {
            "trial_id": self.lease.trial_id,
            "epoch": self.lease.epoch,
            "seq": self.out_seq,
            "type": msg_type,
            "payload": payload,
        }
        self.proc.stdin.write(
            json.dumps(message, ensure_ascii=False, separators=(",", ":")).encode("utf-8") + b"\n"
        )

    async def _send_and_drain(self, msg_type: str, payload: dict[str, Any]) -> None:
        self._send(msg_type, payload)
        assert self.proc is not None and self.proc.stdin is not None
        try:
            await self.proc.stdin.drain()
        except (BrokenPipeError, ConnectionResetError) as exc:
            raise _ProcessExited() from exc

    def _browser_client(self, timeout_ms: int = 5_000) -> HostedExecutorClient:
        return HostedExecutorClient(
            settings.browser_executor_url, settings.browser_executor_token, timeout_ms=timeout_ms
        )

    async def _mark_browser_session_ended(self, reason: str) -> None:
        session = self.browser_session
        if session is None:
            return
        await execution_service.close_browser_session(
            session["session_id"], session["epoch"], now_ms(), reason
        )

    async def _browser_target_denied_code(self) -> str | None:
        if self.execution_mode != "browser":
            return None
        frozen = self.run_record.manifest.get("target")
        if not isinstance(frozen, dict):
            return "TARGET_NOT_CONFIGURED"
        policy = frozen.get("policy")
        if not isinstance(policy, dict):
            return "TARGET_NOT_CONFIGURED"
        entry_url = policy.get("entry_url")
        if not isinstance(entry_url, str):
            return "TARGET_NOT_CONFIGURED"
        target_id = frozen.get("id")
        try:
            await authorize_execution_target(
                self.run_record.owner_user_id,
                url=entry_url,
                target_id=target_id if isinstance(target_id, str) else None,
            )
        except ExplorationAccessError as exc:
            return exc.code
        return None

    async def _stop_browser_session(self, reason: str) -> None:
        session = self.browser_session
        if session is None:
            return
        if self.browser_session_stopped:
            await self._mark_browser_session_ended(reason)
            return
        self.browser_session_stopped = True
        session_id = session["session_id"]

        def _do_stop() -> None:
            try:
                self._browser_client(5_000).stop(
                    session_id,
                    {"task_id": session["task_id"], "epoch": session["epoch"]},
                )
            except ExecutorClientError:
                pass

        with contextlib.suppress(Exception):
            await asyncio.to_thread(_do_stop)
        await self._mark_browser_session_ended(reason)

    async def _renew_browser_session(self) -> bool:
        session = self.browser_session
        deadline = self.session_deadline_ms
        if session is None or self.browser_session_stopped or deadline is None:
            return True
        now_wall = now_ms()
        if now_wall >= deadline:
            self.executor_lost = True
            self.browser_session_stopped = True
            await self._mark_browser_session_ended("lost")
            return False
        lease_until = min(now_wall + settings.lease_ms, deadline)
        session_id = session["session_id"]

        def _do_renew() -> dict[str, Any]:
            return self._browser_client(5_000).renew(
                session_id,
                {
                    "task_id": session["task_id"],
                    "epoch": session["epoch"],
                    "deadline_ms": deadline,
                    "lease_until_ms": lease_until,
                },
            )

        try:
            data = await asyncio.to_thread(_do_renew)
        except ExecutorClientError as exc:
            logger.warning("browser session renew failed for %s: %s", session_id, exc.code)
            self.executor_lost = True
            self.browser_session_stopped = True
            await self._mark_browser_session_ended("lost")
            return False
        if (
            not isinstance(data, dict)
            or data.get("session_id") != session_id
            or data.get("task_id") != session["task_id"]
            or data.get("epoch") != session["epoch"]
            or not isinstance(data.get("seq"), int)
            or data["seq"] < self.session_seq
            or data.get("deadline_ms") != deadline
            or data.get("lease_until_ms") != lease_until
        ):
            logger.warning("browser session renew reply mismatch for %s", session_id)
            self.executor_lost = True
            self.browser_session_stopped = True
            await self._mark_browser_session_ended("lost")
            return False
        self.session_seq = data["seq"]
        self.session_lease_until_ms = lease_until
        await execution_service.touch_browser_session(
            session_id, session["epoch"], deadline, lease_until, now_wall
        )
        return True

    async def _request_cancel(self) -> None:
        if self.cancel_event.is_set():
            return
        self.cancel_event.set()
        await self._stop_browser_session("cancelled")

    async def _refresh_cancel_intent(self) -> bool:
        if self.cancel_event.is_set():
            return True
        async with async_session_factory() as session:
            state = await session.scalar(
                text("SELECT state FROM runs WHERE id = :run_id"),
                {"run_id": self.lease.run_id},
            )
        if state in ("CANCELLING", "CANCELLED"):
            await self._request_cancel()
            return True
        return False

    def _login_supported(self) -> bool:
        target = self.run_record.manifest.get("target")
        if not isinstance(target, dict):
            return False
        policy = target.get("policy")
        return isinstance(policy, dict) and isinstance(policy.get("login"), dict)

    def _login_auto_policy(self) -> dict[str, Any] | None:
        target = self.run_record.manifest.get("target")
        if not isinstance(target, dict):
            return None
        policy = target.get("policy")
        if not isinstance(policy, dict):
            return None
        login = policy.get("login")
        if not isinstance(login, dict):
            return None
        auto = login.get("auto")
        return auto if isinstance(auto, dict) else None

    async def _handle_auto_login(self) -> tuple[str, str | None]:
        session = self.browser_session
        auto = self._login_auto_policy()
        if session is None or self.session_deadline_ms is None or auto is None:
            return ("login_error", "LOGIN_REQUIRED")
        if self.cancel_event.is_set():
            await self._stop_browser_session("cancelled")
            return ("cancelled", None)
        if self.lost_event.is_set():
            return ("executor_lost" if self.executor_lost else "lease_lost", None)
        ref = auto.get("credential_ref")
        try:
            credential = await target_service.resolve_login_credential(
                ref if isinstance(ref, str) else ""
            )
        except LoginCredentialError as exc:
            return ("login_error", exc.code)

        def _do_login() -> dict[str, Any]:
            return self._browser_client(65_000).login_auto(
                session["session_id"],
                {
                    "task_id": session["task_id"],
                    "epoch": session["epoch"],
                    "credentials": {
                        "username": credential.username,
                        "password": credential.password,
                    },
                },
            )

        try:
            data = await asyncio.to_thread(_do_login)
        except ExecutorClientError as exc:
            return ("login_error", exc.code if exc.code else "LOGIN_FAILED")
        if (
            not isinstance(data, dict)
            or data.get("session_id") != session["session_id"]
            or data.get("task_id") != session["task_id"]
            or data.get("epoch") != session["epoch"]
        ):
            return ("login_error", "PROTOCOL_ERROR")
        if self.cancel_event.is_set():
            await self._stop_browser_session("cancelled")
            return ("cancelled", None)
        if data.get("ok") is True and data.get("verified") is True:
            return ("verified", None)
        code = data.get("code")
        return (
            "login_error",
            code if isinstance(code, str) and code else "LOGIN_FAILED",
        )

    async def _handle_login_wait(self) -> tuple[str, str | None]:
        session = self.browser_session
        if session is None or self.session_deadline_ms is None:
            return ("login_error", "LOGIN_REQUIRED")
        session_id = session["session_id"]
        now_wall = now_ms()
        deadline = self.session_deadline_ms
        wait_expires = min(
            now_wall + settings.browser_login_wait_timeout_ms,
            max(now_wall + 1, deadline - 1),
        )
        await open_login_wait(
            session_id=session_id,
            task_id=session["task_id"],
            kind="run",
            owner_user_id=self.run_record.owner_user_id,
            epoch=self.lease.epoch,
            deadline_ms=deadline,
            wait_expires_ms=wait_expires,
            now=now_wall,
        )
        target = self.run_record.manifest.get("target")
        target = target if isinstance(target, dict) else {}
        raw_policy = target.get("policy")
        policy = raw_policy if isinstance(raw_policy, dict) else {}
        raw_entry = policy.get("entry_url")
        entry_url = raw_entry if isinstance(raw_entry, str) else ""
        entry_parts = urlsplit(entry_url)
        entry_origin = f"{entry_parts.scheme}://{entry_parts.netloc}" if entry_parts.netloc else ""
        target_id = target.get("id") if isinstance(target.get("id"), str) else None
        last_permission = 0.0
        while True:
            if self.cancel_event.is_set():
                await end_login(session_id, "cancelled", "CANCELLED", now_ms())
                return ("cancelled", None)
            if self.lost_event.is_set():
                reason = "EXECUTOR_LOST" if self.executor_lost else "LEASE_LOST"
                await end_login(session_id, "cancelled", reason, now_ms())
                return ("executor_lost" if self.executor_lost else "lease_lost", None)
            row = await fetch_login(session_id)
            if row is None:
                return ("login_error", "LOGIN_STATE_LOST")
            if row.state == "verified":
                return ("verified", None)
            if row.state == "cancelled":
                if row.reason == "AUTHORIZATION_DENIED":
                    return ("login_error", "TARGET_NOT_AUTHORIZED")
                return ("cancelled", None)
            if row.state == "expired":
                return ("login_error", row.reason or "LOGIN_REQUIRED")
            current = now_ms()
            if current >= row.wait_expires_ms:
                await end_login(session_id, "expired", "LOGIN_TIMEOUT", current)
                await self._stop_browser_session("login_timeout")
                return ("login_error", "LOGIN_TIMEOUT")
            if time.monotonic() - last_permission >= 0.5:
                last_permission = time.monotonic()
                try:
                    await authorize_execution_target(
                        self.run_record.owner_user_id,
                        url=entry_url or f"{entry_origin}/",
                        target_id=target_id,
                    )
                except ExplorationAccessError as exc:
                    await end_login(session_id, "cancelled", exc.code, current)
                    await self._stop_browser_session("authorization_denied")
                    return ("login_error", exc.code)
            await asyncio.sleep(0.08)

    async def _monitor(self) -> None:
        next_heartbeat = time.monotonic() + settings.heartbeat_ms / 1000
        while not self.done_event.is_set():
            await asyncio.sleep(0.2)
            now_wall = now_ms()
            now_mono = time.monotonic()
            if now_mono >= next_heartbeat:
                if not await renew_lease(self.lease, now_wall):
                    self.db_lease_lost = True
                    self.lost_event.set()
                    await self._stop_browser_session("lease_lost")
                    return
                if (
                    self.browser_session is not None
                    and not self.cancel_event.is_set()
                    and not self.browser_session_stopped
                ):
                    if not await self._renew_browser_session():
                        self.lost_event.set()
                        return
                next_heartbeat = now_mono + settings.heartbeat_ms / 1000
            if not self.cancel_event.is_set():
                async with async_session_factory() as session:
                    state = await session.scalar(
                        text("SELECT state FROM runs WHERE id = :run_id"),
                        {"run_id": self.lease.run_id},
                    )
                if state in ("CANCELLING", "CANCELLED"):
                    await self._request_cancel()

    def start_monitor(self) -> None:
        self.monitor_task = asyncio.create_task(self._monitor())

    async def stop_monitor(self) -> None:
        self.done_event.set()
        if self.monitor_task is not None:
            self.monitor_task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.monitor_task

    async def _read_line(self, timeout_s: float, *, allow_cancel_grace: bool) -> bytes:
        assert self.proc is not None and self.proc.stdout is not None
        read_task = asyncio.create_task(self.proc.stdout.readline())
        loop = asyncio.get_running_loop()
        overall_deadline = loop.time() + timeout_s
        cancel_deadline: float | None = None
        try:
            while True:
                if read_task.done():
                    return read_task.result()
                if self.lost_event.is_set():
                    raise _LeaseLost()
                if self.cancel_event.is_set():
                    if not allow_cancel_grace:
                        raise _TrialCancelled()
                    if cancel_deadline is None:
                        cancel_deadline = loop.time() + settings.cancel_grace_ms / 1000
                    if loop.time() >= cancel_deadline:
                        raise _TrialCancelled()
                deadline = overall_deadline
                if cancel_deadline is not None:
                    deadline = min(deadline, cancel_deadline)
                remaining = deadline - loop.time()
                if remaining <= 0:
                    if cancel_deadline is not None and loop.time() >= cancel_deadline:
                        raise _TrialCancelled()
                    raise _StepTimeout()
                done, _ = await asyncio.wait({read_task}, timeout=min(remaining, 0.05))
                if read_task in done:
                    return read_task.result()
        finally:
            if not read_task.done():
                read_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await read_task

    async def _read_message(
        self, expected_type: str, timeout_s: float, *, cancel_grace: bool
    ) -> dict[str, Any]:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout_s
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise _StepTimeout()
            try:
                raw = await self._read_line(remaining, allow_cancel_grace=cancel_grace)
            except ValueError as exc:
                raise ProtocolError("PROTOCOL_ERROR", "JSON Lines 消息超出读取上限") from exc
            if raw == b"":
                raise _ProcessExited()
            try:
                message = json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ProtocolError("PROTOCOL_ERROR", "无效的 JSON Lines 消息") from exc
            if not isinstance(message, dict):
                raise ProtocolError("PROTOCOL_ERROR", "消息必须是对象")
            if (
                message.get("trial_id") != self.lease.trial_id
                or message.get("epoch") != self.lease.epoch
            ):
                raise ProtocolError("PROTOCOL_ERROR", "消息的试验或尝试号不匹配")
            seq = message.get("seq")
            msg_type = message.get("type")
            payload = message.get("payload")
            if (
                not isinstance(seq, int)
                or not isinstance(msg_type, str)
                or not isinstance(payload, dict)
            ):
                raise ProtocolError("PROTOCOL_ERROR", "消息结构无效")
            if len(raw) > MAX_STANDARD_MESSAGE_BYTES:
                media = payload.get("media")
                if media is None and isinstance(payload.get("step_result"), dict):
                    media = payload["step_result"].get("media")
                has_media = (
                    isinstance(media, list)
                    and len(media) == 1
                    and isinstance(media[0], dict)
                    and media[0].get("status") == "AVAILABLE"
                )
                if not has_media or len(raw) > MAX_EVIDENCE_MESSAGE_BYTES:
                    raise ProtocolError("PROTOCOL_ERROR", "JSON Lines 消息超出读取上限")
            if seq == self.last_in_seq:
                continue
            if seq != self.last_in_seq + 1:
                raise ProtocolError("PROTOCOL_ERROR", f"消息序号跳号: {seq}")
            self.last_in_seq = seq
            if msg_type == "INIT_ERROR":
                raise _InitFailed(str(payload.get("error_code") or "START_FAILED"))
            if msg_type != expected_type:
                raise ProtocolError("PROTOCOL_ERROR", f"期望 {expected_type} 收到 {msg_type}")
            return payload

    async def _terminate(self) -> None:
        proc = self.proc
        if proc is None or proc.returncode is not None:
            return
        with contextlib.suppress(Exception):
            if proc.stdin is not None:
                proc.stdin.close()
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGTERM)
        try:
            await asyncio.wait_for(proc.wait(), timeout=1.0)
            return
        except TimeoutError:
            pass
        with contextlib.suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        with contextlib.suppress(Exception):
            await asyncio.wait_for(proc.wait(), timeout=1.0)

    async def _stop_gracefully(self) -> None:
        proc = self.proc
        if proc is None or proc.returncode is not None:
            return
        with contextlib.suppress(Exception):
            await self._send_and_drain("STOP", {})
        try:
            await asyncio.wait_for(proc.wait(), timeout=5.0)
        except TimeoutError:
            await self._terminate()

    async def _spawn(self, context_path: Path) -> asyncio.subprocess.Process:
        env = {
            "PATH": os.environ.get("PATH", ""),
            "LANG": "C.UTF-8",
            "LC_ALL": "C.UTF-8",
        }
        if settings.browser_executor_url:
            env["BROWSER_EXECUTOR_URL"] = settings.browser_executor_url
        if settings.browser_executor_token:
            env["BROWSER_EXECUTOR_TOKEN"] = settings.browser_executor_token
        return await asyncio.create_subprocess_exec(
            sys.executable,
            "-I",
            "-m",
            "test_lens.execution.runners.live",
            str(context_path),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            cwd=str(self.work_dir),
            env=env,
            start_new_session=True,
            limit=MAX_EVIDENCE_MESSAGE_BYTES,
        )

    def _missing_step_evidence(
        self,
        step: dict[str, Any],
        step_index: int,
        ended_wall: int,
        reason: str,
        capture_code: str | None = None,
    ) -> dict[str, Any]:
        facts: dict[str, Any] = {"uses": step["uses"], "status": "MISSING"}
        if capture_code is not None:
            facts["capture_code"] = capture_code
        return _validated_evidence(
            {
                "source": "browser",
                "step": step_index,
                "object": step["id"],
                "observed_at_ms": ended_wall,
                "facts": facts,
                "attachment_ref": None,
                "missing_reason": _bounded_reason(reason, "未保存截图"),
                "missing_target": "attachment",
            }
        )

    async def _stage_step_evidence(
        self,
        step: dict[str, Any],
        step_index: int,
        media_items: Any,
        ended_wall: int,
        default_missing_reason: str = "未收到截图证据，未保存",
    ) -> dict[str, Any]:
        if not isinstance(media_items, list) or len(media_items) > 1:
            return self._missing_step_evidence(
                step,
                step_index,
                ended_wall,
                "截图证据格式无效，未保存",
                "CAPTURE_INVALID",
            )
        if not media_items:
            return self._missing_step_evidence(
                step,
                step_index,
                ended_wall,
                default_missing_reason,
                "CAPTURE_MISSING",
            )
        shot = media_items[0]
        if isinstance(shot, dict) and shot.get("status") == "MISSING":
            return self._missing_step_evidence(
                step,
                step_index,
                ended_wall,
                _bounded_reason(shot.get("reason"), "未保存截图"),
                _capture_code(shot.get("code")),
            )
        try:
            media_type, data, digest, description = storage.decode_evidence_media(shot)
        except ValueError:
            return self._missing_step_evidence(
                step,
                step_index,
                ended_wall,
                "截图证据校验失败，未保存",
                "CAPTURE_INVALID",
            )
        artifact_id = new_id("art")
        artifact = PendingArtifact(
            id=artifact_id,
            step_id=step["id"],
            epoch=self.lease.epoch,
            media_type=media_type,
            object_key=(
                f"artifacts/{self.lease.run_id}/{self.lease.trial_id}/"
                f"{self.lease.epoch}/{artifact_id}"
            ),
            sha256=digest,
            bytes=len(data),
            created_ms=now_ms(),
        )
        try:
            await _publish_artifact(artifact, data)
        except Exception:  # noqa: BLE001 - evidence upload failure keeps the step fact
            logger.warning(
                "evidence media upload failed for %s/%s",
                self.lease.trial_id,
                step["id"],
            )
            return self._missing_step_evidence(
                step,
                step_index,
                ended_wall,
                "截图证据上传失败，未保存",
                "CAPTURE_UPLOAD_FAILED",
            )
        self.artifacts.append(artifact)
        self.staged_keys.append(artifact.object_key)
        return _validated_evidence(
            {
                "source": "browser",
                "step": step_index,
                "object": step["id"],
                "observed_at_ms": ended_wall,
                "facts": {
                    "uses": step["uses"],
                    "status": "AVAILABLE",
                    "media_note": description,
                    "redacted": True,
                },
                "attachment_ref": artifact.id,
                "missing_reason": None,
            }
        )

    def _session_handshake_error(self, session: Any) -> str | None:
        if not isinstance(session, dict):
            return "PROTOCOL_ERROR"
        session_id = session.get("session_id")
        if not isinstance(session_id, str) or not session_id:
            return "PROTOCOL_ERROR"
        if (
            session.get("task_id") != self.target_task_id
            or session.get("epoch") != self.lease.epoch
            or session.get("seq") != 0
            or session.get("deadline_ms") != self.target_deadline_ms
            or session.get("lease_until_ms") != self.target_lease_until_ms
        ):
            return "PROTOCOL_ERROR"
        return None

    def _cancelled_outcome(self, *, killed_in_write: bool, extra_errors: list[str]) -> TrialOutcome:
        required = _uncovered_errors(self.case, self.step_errors, extra_errors)
        verdict, _, result = evaluate(
            self.case, self.row, self.facts, source_id=None, required_errors=required
        )
        if verdict == "FAIL":
            return TrialOutcome(
                state="DONE",
                verdict="FAIL",
                reason="ASSERTION_FAILED",
                result=result,
                attempt_state="CANCELLED",
                error_code="CANCELLED",
                artifacts=self.artifacts,
                evidence=list(self.evidence),
            )
        reason = "EFFECT_UNKNOWN" if killed_in_write else "CANCELLED"
        return TrialOutcome(
            state="CANCELLED",
            verdict="UNKNOWN",
            reason=reason,
            result=minimal_result(self.facts),
            attempt_state="CANCELLED",
            error_code=reason,
            artifacts=self.artifacts,
            evidence=list(self.evidence),
        )

    def _executor_lost_outcome(self) -> TrialOutcome:
        verdict, _, result = evaluate(
            self.case, self.row, self.facts, source_id=None, required_errors=("EFFECT_UNKNOWN",)
        )
        if verdict == "FAIL":
            return TrialOutcome(
                state="DONE",
                verdict="FAIL",
                reason="ASSERTION_FAILED",
                result=result,
                attempt_state="EXPIRED",
                error_code="EFFECT_UNKNOWN",
                artifacts=self.artifacts,
                evidence=list(self.evidence),
            )
        return TrialOutcome(
            state="DONE",
            verdict="UNKNOWN",
            reason="EFFECT_UNKNOWN",
            result=result,
            attempt_state="EXPIRED",
            error_code="EFFECT_UNKNOWN",
            artifacts=self.artifacts,
            evidence=list(self.evidence),
        )

    def _hook_failed_outcome(self) -> TrialOutcome:
        return TrialOutcome(
            state="DONE",
            verdict="UNKNOWN",
            reason="ENVIRONMENT_PREPARE_FAILED",
            result=minimal_result(),
            attempt_state="COMPLETED",
            error_code="ENVIRONMENT_PREPARE_FAILED",
            evidence=list(self.evidence),
        )

    async def _finish_cleanup_hook(self) -> None:
        if not self.hooks or not self.dataset_id or self.cleanup_attempted:
            return
        if not (self.reset_ok or self.session_established):
            return
        self.cleanup_attempted = True
        _reset_url, cleanup_url = self.hooks
        try:
            result = await call_site_hook("cleanup", cleanup_url, self.dataset_id)
        except Exception:  # noqa: BLE001 - cleanup must never hide the trial outcome
            result = {
                "ok": False,
                "status": 0,
                "duration_ms": 0,
                "dataset_id": self.dataset_id,
                "code": "CLEANUP_FAILED",
                "detail": "清理失败: 未知原因",
            }
        self.cleanup_operation = {"kind": "cleanup", "at": now_ms(), **result}

    def _should_upload_trace(self) -> bool:
        if self.execution_mode == "browser":
            return self.dispatched
        return self.trace_wanted

    async def run(self) -> tuple[TrialOutcome | None, bool]:
        """Run one live trial. Returns (outcome, dispatched)."""
        outcome: TrialOutcome | None = None
        dispatched = False
        try:
            outcome, dispatched = await self._run()
        finally:
            await self._finish_cleanup_hook()
        if outcome is not None and self._should_upload_trace():
            trace_artifact = await self._upload_trace()
            if trace_artifact is not None:
                outcome.artifacts.append(trace_artifact)
                self.staged_keys.append(trace_artifact.object_key)
        return outcome, dispatched

    async def _run(self) -> tuple[TrialOutcome | None, bool]:
        target: dict[str, Any] | None = None
        if self.execution_mode == "catalog":
            try:
                resolved = await catalog_target_service.resolve_catalog_target(self.build["id"])
            except ValueError:
                return _outcome_before_dispatch("TARGET_CONFIG_INVALID"), False
            if resolved is None:
                return _outcome_before_dispatch("TARGET_NOT_CONFIGURED"), False
            target = resolved.wire()
        elif self.execution_mode == "browser":
            frozen = self.run_record.manifest.get("target")
            if not isinstance(frozen, dict) or not isinstance(frozen.get("policy"), dict):
                return _outcome_before_dispatch("TARGET_NOT_CONFIGURED"), False
            denied_code = await self._browser_target_denied_code()
            if denied_code is not None:
                return _outcome_before_dispatch(denied_code), False
            now_wall = now_ms()
            budget_ms = min(settings.trial_timeout_ms, 290_000)
            self.target_deadline_ms = now_wall + budget_ms
            self.target_lease_until_ms = min(now_wall + settings.lease_ms, self.target_deadline_ms)
            self.trial_deadline = time.monotonic() + budget_ms / 1000
            target = {
                **frozen,
                "task_id": self.target_task_id,
                "epoch": self.lease.epoch,
                "deadline_ms": self.target_deadline_ms,
                "lease_until_ms": self.target_lease_until_ms,
            }
        context_path = self.work_dir / "context.json"
        context = {
            "run_id": self.lease.run_id,
            "trial_id": self.lease.trial_id,
            "epoch": self.lease.epoch,
            "execution_mode": self.execution_mode,
            "build": self.build,
            "system": self.system,
            "row": {"id": self.row["id"], "values": self.row["values"]},
            "logical_identity": {
                "case_id": self.trial.case_id,
                "row_id": self.trial.row_id,
                "rep": self.trial.rep,
            },
            "work_dir": str(self.work_dir),
            "deadline_ms": (
                self.target_deadline_ms
                if self.target_deadline_ms is not None
                else now_ms() + settings.trial_timeout_ms
            ),
            "allowed_connections": self.allowed_connections,
        }
        if target is not None:
            context["target"] = target
        context_path.write_text(canonical_json(context), encoding="utf-8")
        os.chmod(context_path, 0o600)

        self.proc = await self._spawn(context_path)
        self.start_monitor()
        try:
            # Initialisation phase: local preparation only, no external calls yet.
            init_timeout = min(10.0, settings.trial_timeout_ms / 1000)
            try:
                ready_payload = await self._read_message("READY", init_timeout, cancel_grace=False)
            except _StepTimeout:
                await self._terminate()
                return _outcome_before_dispatch("START_FAILED"), False
            except (_ProcessExited, ProtocolError, _InitFailed) as exc:
                await self._terminate()
                code = exc.code if isinstance(exc, _InitFailed) else "START_FAILED"
                return _outcome_before_dispatch(code), False
            except _TrialCancelled:
                await self._terminate()
                return None, False

            if self.execution_mode == "browser":
                session = ready_payload.get("session")
                handshake_error = self._session_handshake_error(session)
                if handshake_error is not None:
                    if isinstance(session, dict) and isinstance(session.get("session_id"), str):
                        self.session_established = True
                        self.browser_session = {
                            "session_id": session["session_id"],
                            "task_id": self.target_task_id,
                            "epoch": self.lease.epoch,
                        }
                        await self._stop_browser_session("protocol_error")
                    await self._terminate()
                    return _outcome_before_dispatch(handshake_error), False
                assert isinstance(session, dict)
                self.session_established = True
                self.browser_session = session
                self.session_deadline_ms = session["deadline_ms"]
                self.session_lease_until_ms = session["lease_until_ms"]
                self.session_seq = 0

            if not await mark_dispatched(self.lease, now_ms()):
                await self._stop_browser_session("cancelled")
                await self._terminate()
                return None, False
            self.dispatched = True
            if (
                self.browser_session is not None
                and self.session_deadline_ms is not None
                and self.session_lease_until_ms is not None
            ):
                await execution_service.open_browser_session(
                    session_id=self.browser_session["session_id"],
                    task_id=self.browser_session["task_id"],
                    run_id=self.lease.run_id,
                    trial_id=self.lease.trial_id,
                    owner_user_id=self.run_record.owner_user_id,
                    epoch=self.lease.epoch,
                    deadline_ms=self.session_deadline_ms,
                    lease_until_ms=self.session_lease_until_ms,
                    created_ms=now_ms(),
                )
            if self.hooks and self.dataset_id is not None:
                reset_url, _cleanup_url = self.hooks
                reset_result = await call_site_hook("reset", reset_url, self.dataset_id)
                self.reset_operation = {
                    "kind": "reset",
                    "at": now_ms(),
                    **reset_result,
                }
                if not reset_result["ok"]:
                    return self._hook_failed_outcome(), True
                self.reset_ok = True
            try:
                await self._send_and_drain("START", {})
            except _ProcessExited:
                return _outcome_after_dispatch_unknown(self.case, self.row), True

            cancelled_mid = False
            protocol_failed = False
            killed_in_write = False
            extra_errors: list[str] = []
            is_browser = self.execution_mode == "browser"
            for step_index, step in enumerate(self.case["steps"], start=1):
                if await self._refresh_cancel_intent() or self.cancel_event.is_set():
                    cancelled_mid = True
                    break
                if self.lost_event.is_set():
                    await self._terminate()
                    if self.executor_lost:
                        return self._executor_lost_outcome(), True
                    return None, True
                started_wall = now_ms()
                if is_browser:
                    denied_code = await self._browser_target_denied_code()
                    if denied_code is not None:
                        self._trace_step(step, "ERROR", started_wall, denied_code)
                        self.step_errors.append((step["id"], denied_code))
                        extra_errors.append(denied_code)
                        self.write_blocked = True
                        break
                op = registry.get(step["uses"])
                if op is None:
                    # A frozen run may predate removal of an operation.
                    self._trace_step(step, "ERROR", started_wall, "UNKNOWN_OPERATOR")
                    extra_errors.append("UNKNOWN_OPERATOR")
                    break
                if "when" in step and step["when"] is not None:
                    when = step["when"]
                    found, value = resolve_path(
                        {"row": self.row["values"], "facts": self.facts}, when["path"]
                    )
                    if not found:
                        self._trace_step(step, "MISSING_INPUT", started_wall, "MISSING_INPUT")
                        self.step_errors.append((step["id"], "MISSING_INPUT"))
                        self.write_blocked = True
                        continue
                    if type(value) is not type(when["equals"]) or value != when["equals"]:
                        self._trace_step(step, "SKIPPED", started_wall, None)
                        continue
                args: dict[str, Any] = {}
                missing_ref: str | None = None
                for key, value in step["args"].items():
                    if isinstance(value, dict) and set(value.keys()) == {"$"}:
                        found, resolved = resolve_path(
                            {"row": self.row["values"], "facts": self.facts}, value["$"]
                        )
                        if not found:
                            missing_ref = value["$"]
                            break
                        args[key] = resolved
                    else:
                        args[key] = value
                if missing_ref is not None:
                    self._trace_step(step, "MISSING_INPUT", started_wall, "MISSING_INPUT")
                    self.step_errors.append((step["id"], "MISSING_INPUT"))
                    self.write_blocked = True
                    continue
                if self.write_blocked and not op.read_only:
                    self._trace_step(step, "SKIPPED", started_wall, "BLOCKED_BY_PREVIOUS_ERROR")
                    self.step_errors.append((step["id"], "BLOCKED_BY_PREVIOUS_ERROR"))
                    continue
                payload = {
                    "step_id": step["id"],
                    "uses": step["uses"],
                    "role": step["role"],
                    "args": args,
                    "timeout_ms": step["timeout_ms"],
                    "business_key": f"{self.lease.run_id}/{self.lease.trial_id}/{step['id']}",
                }
                remaining = self.trial_deadline - time.monotonic()
                timeout_ms = max(1, min(step["timeout_ms"], int(remaining * 1000)))
                try:
                    await self._send_and_drain("STEP", payload)
                    result_payload = await self._read_message(
                        "STEP_RESULT", timeout_ms / 1000, cancel_grace=True
                    )
                except _StepTimeout:
                    if self.cancel_event.is_set():
                        cancelled_mid = True
                        killed_in_write = not op.read_only
                        self.write_blocked = True
                        await self._terminate()
                        break
                    self._trace_step(step, "ERROR", started_wall, "TIMEOUT")
                    self.step_errors.append((step["id"], "TIMEOUT"))
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                except _TrialCancelled:
                    cancelled_mid = True
                    killed_in_write = not op.read_only
                    self.write_blocked = True
                    await self._terminate()
                    break
                except _LeaseLost:
                    if self.cancel_event.is_set():
                        cancelled_mid = True
                        killed_in_write = not op.read_only
                        self.write_blocked = True
                        await self._terminate()
                        break
                    await self._terminate()
                    if self.executor_lost:
                        return self._executor_lost_outcome(), True
                    return None, True
                except ProtocolError as exc:
                    if self.cancel_event.is_set():
                        cancelled_mid = True
                        killed_in_write = not op.read_only
                        self.write_blocked = True
                        await self._terminate()
                        break
                    self._trace_step(step, "ERROR", started_wall, exc.code)
                    self.step_errors.append((step["id"], exc.code))
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                except _ProcessExited:
                    if self.cancel_event.is_set():
                        cancelled_mid = True
                        killed_in_write = not op.read_only
                        self.write_blocked = True
                        await self._terminate()
                        break
                    self._trace_step(step, "ERROR", started_wall, "EFFECT_UNKNOWN")
                    extra_errors.append("EFFECT_UNKNOWN")
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                if await self._refresh_cancel_intent() or self.cancel_event.is_set():
                    cancelled_mid = True
                    killed_in_write = not op.read_only
                    self.write_blocked = True
                    await self._terminate()
                    break
                ended_wall = now_ms()
                if result_payload.get("step_id") != step["id"]:
                    self._trace_step(step, "ERROR", started_wall, "PROTOCOL_ERROR")
                    self.step_errors.append((step["id"], "PROTOCOL_ERROR"))
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                status = result_payload.get("status")
                if status not in ("OK", "ERROR"):
                    self._trace_step(step, "ERROR", started_wall, "PROTOCOL_ERROR")
                    self.step_errors.append((step["id"], "PROTOCOL_ERROR"))
                    self.write_blocked = True
                    protocol_failed = True
                    await self._terminate()
                    break
                self._update_browser_operations(result_payload)
                if (
                    is_browser
                    and self._login_supported()
                    and (
                        result_payload.get("login_required") is True
                        or (
                            status == "ERROR"
                            and result_payload.get("error_code") == "LOGIN_REQUIRED"
                        )
                    )
                ):
                    if self._login_auto_policy() is not None:
                        wait_kind, wait_code = await self._handle_auto_login()
                    else:
                        wait_kind, wait_code = await self._handle_login_wait()
                    if wait_kind == "cancelled":
                        cancelled_mid = True
                        killed_in_write = not op.read_only
                        self.write_blocked = True
                        await self._terminate()
                        break
                    if wait_kind in ("lease_lost", "executor_lost"):
                        await self._terminate()
                        if self.executor_lost or wait_kind == "executor_lost":
                            return self._executor_lost_outcome(), True
                        return None, True
                    if wait_kind == "login_error":
                        code = wait_code or "LOGIN_REQUIRED"
                        self._trace_step(step, "ERROR", started_wall, code)
                        self.step_errors.append((step["id"], code))
                        extra_errors.append(code)
                        self.write_blocked = True
                        await self._terminate()
                        break
                    try:
                        await self._send_and_drain("RESUME", {})
                        remaining_wait = max(1.0, self.trial_deadline - time.monotonic())
                        resume_timeout = max(1.0, min(step["timeout_ms"] / 1000, remaining_wait))
                        resumed = await self._read_message(
                            "RESUMED", resume_timeout, cancel_grace=True
                        )
                    except _StepTimeout:
                        if self.cancel_event.is_set():
                            cancelled_mid = True
                            killed_in_write = not op.read_only
                            self.write_blocked = True
                            await self._terminate()
                            break
                        self._trace_step(step, "ERROR", started_wall, "TIMEOUT")
                        self.step_errors.append((step["id"], "TIMEOUT"))
                        self.write_blocked = True
                        protocol_failed = True
                        await self._terminate()
                        break
                    except _TrialCancelled:
                        cancelled_mid = True
                        killed_in_write = not op.read_only
                        self.write_blocked = True
                        await self._terminate()
                        break
                    except _LeaseLost:
                        if self.cancel_event.is_set():
                            cancelled_mid = True
                            killed_in_write = not op.read_only
                            self.write_blocked = True
                            await self._terminate()
                            break
                        await self._terminate()
                        if self.executor_lost:
                            return self._executor_lost_outcome(), True
                        return None, True
                    except (ProtocolError, _ProcessExited) as exc:
                        if self.cancel_event.is_set():
                            cancelled_mid = True
                            killed_in_write = not op.read_only
                            self.write_blocked = True
                            await self._terminate()
                            break
                        code = exc.code if isinstance(exc, ProtocolError) else "EFFECT_UNKNOWN"
                        self._trace_step(step, "ERROR", started_wall, code)
                        self.step_errors.append((step["id"], code))
                        extra_errors.append(code)
                        self.write_blocked = True
                        protocol_failed = True
                        await self._terminate()
                        break
                    if resumed.get("ok") is not True:
                        code = str(resumed.get("error_code") or "LOGIN_REQUIRED")
                        self._trace_step(step, "ERROR", started_wall, code)
                        self.step_errors.append((step["id"], code))
                        extra_errors.append(code)
                        self.write_blocked = True
                        await self._terminate()
                        break
                    retried = resumed.get("step_result")
                    if isinstance(retried, dict):
                        if retried.get("step_id") != step["id"] or retried.get("status") not in (
                            "OK",
                            "ERROR",
                        ):
                            self._trace_step(step, "ERROR", started_wall, "PROTOCOL_ERROR")
                            self.step_errors.append((step["id"], "PROTOCOL_ERROR"))
                            self.write_blocked = True
                            protocol_failed = True
                            await self._terminate()
                            break
                        result_payload = retried
                        status = result_payload.get("status")
                        ended_wall = now_ms()
                        self._update_browser_operations(result_payload)
                        if result_payload.get("login_required") is True or (
                            status == "ERROR"
                            and result_payload.get("error_code") == "LOGIN_REQUIRED"
                        ):
                            code = "LOGIN_REQUIRED"
                            self._trace_step(step, "ERROR", started_wall, code)
                            self.step_errors.append((step["id"], code))
                            extra_errors.append(code)
                            self.write_blocked = True
                            await self._terminate()
                            break
                diagnostics = _safe_diagnostics(result_payload.get("diagnostics"))
                if status == "OK":
                    valid, out_facts = validate_output(op, result_payload.get("facts"))
                    if not valid:
                        self._trace_step(step, "ERROR", started_wall, "OUTPUT_INVALID")
                        self.step_errors.append((step["id"], "OUTPUT_INVALID"))
                        self.write_blocked = True
                        protocol_failed = True
                        await self._terminate()
                        break
                    files = result_payload.get("files") or []
                    file_traces: list[dict[str, Any]] = []
                    try:
                        for file_entry in files:
                            artifact, body, file_trace = _stage_child_file(
                                self.work_dir,
                                file_entry,
                                run_id=self.lease.run_id,
                                trial_id=self.lease.trial_id,
                                epoch=self.lease.epoch,
                                step_id=step["id"],
                            )
                            await _publish_artifact(artifact, body)
                            self.artifacts.append(artifact)
                            self.staged_keys.append(artifact.object_key)
                            file_traces.append(file_trace)
                    except (ProtocolError, OSError) as exc:
                        code = exc.code if isinstance(exc, ProtocolError) else "ARTIFACT_INVALID"
                        self._trace_step(step, "ERROR", started_wall, code)
                        self.step_errors.append((step["id"], code))
                        self.write_blocked = True
                        if is_browser:
                            self.evidence.append(
                                self._missing_step_evidence(
                                    step,
                                    step_index,
                                    ended_wall,
                                    "步骤产物校验失败，未保存截图",
                                    _capture_code(code),
                                )
                            )
                        continue
                    self.facts[step["id"]] = out_facts
                    if is_browser:
                        self.evidence.append(
                            await self._stage_step_evidence(
                                step,
                                step_index,
                                result_payload.get("media"),
                                ended_wall,
                            )
                        )
                    self._trace_step(
                        step,
                        "OK",
                        started_wall,
                        None,
                        files=file_traces,
                        ended=ended_wall,
                        diagnostics=diagnostics,
                    )
                else:
                    code = str(result_payload.get("error_code") or "STEP_ERROR")
                    self._trace_step(step, "ERROR", started_wall, code, diagnostics=diagnostics)
                    self.step_errors.append((step["id"], code))
                    self.write_blocked = True
                    if is_browser:
                        self.evidence.append(
                            await self._stage_step_evidence(
                                step,
                                step_index,
                                result_payload.get("media"),
                                ended_wall,
                                f"步骤未成功完成（{code}），未保存截图",
                            )
                        )

            if (
                not protocol_failed
                and not cancelled_mid
                and not self.lost_event.is_set()
                and await self._refresh_cancel_intent()
            ):
                cancelled_mid = True

            if cancelled_mid:
                await self._stop_browser_session("cancelled")

            if not protocol_failed and not cancelled_mid and not self.lost_event.is_set():
                await self._stop_gracefully()
            else:
                await self._terminate()

            if self.lost_event.is_set():
                if self.executor_lost and not self.cancel_event.is_set():
                    return self._executor_lost_outcome(), True
                return None, True

            self.trace_wanted = True
            if cancelled_mid:
                return (
                    self._cancelled_outcome(
                        killed_in_write=killed_in_write, extra_errors=extra_errors
                    ),
                    True,
                )
            required = _uncovered_errors(self.case, self.step_errors, extra_errors)
            if protocol_failed and not required:
                required = ("PROTOCOL_ERROR",)
            verdict, reason, result = evaluate(
                self.case, self.row, self.facts, source_id=None, required_errors=required
            )
            if verdict == "UNKNOWN" and reason == "MISSING_FACT" and self.step_errors:
                reason = self.step_errors[0][1]
            # Preserve an observed failure. Otherwise explain why later facts are missing.
            if verdict == "UNKNOWN" and (protocol_failed or extra_errors):
                reason = extra_errors[0] if extra_errors else required[0]
            return (
                TrialOutcome(
                    state="DONE",
                    verdict=verdict,
                    reason=reason,
                    result=result,
                    artifacts=self.artifacts,
                    evidence=list(self.evidence),
                ),
                True,
            )
        finally:
            await self.stop_monitor()
            await self._terminate()
            if self.browser_session is not None:
                if self.executor_lost:
                    reason = "lost"
                elif self.db_lease_lost:
                    reason = "lease_lost"
                elif self.cancel_event.is_set():
                    reason = "cancelled"
                elif self.dispatched:
                    reason = "completed"
                else:
                    reason = "cancelled"
                await self._stop_browser_session(reason)

    def _update_browser_operations(self, payload: dict[str, Any]) -> None:
        operations = payload.get("operations")
        if isinstance(operations, list):
            self.browser_operations = [item for item in operations if isinstance(item, dict)]

    def _trace_step(
        self,
        step: dict[str, Any],
        status: str,
        started_ms: int,
        error_code: str | None,
        *,
        files: list[dict[str, Any]] | None = None,
        ended: int | None = None,
        diagnostics: dict[str, Any] | None = None,
    ) -> None:
        trace: dict[str, Any] = {
            "step_id": step["id"],
            "uses": step["uses"],
            "role": step["role"],
            "status": status,
            "started_ms": started_ms,
            "ended_ms": ended if ended is not None else now_ms(),
            "error_code": error_code,
            "files": files or [],
        }
        if diagnostics is not None:
            trace["diagnostics"] = diagnostics
        self.trace_steps.append(trace)

    async def _upload_trace(self) -> PendingArtifact | None:
        operations: list[dict[str, Any]] = []
        if self.reset_operation is not None:
            operations.append(self.reset_operation)
        operations.extend(self.browser_operations)
        if self.cleanup_operation is not None:
            operations.append(self.cleanup_operation)
        ordered_operations = [
            {**entry, "seq": index}
            for index, entry in enumerate(operations, start=1)
            if isinstance(entry, dict)
        ]
        trace = {
            "trial_id": self.lease.trial_id,
            "epoch": self.lease.epoch,
            "run_id": self.lease.run_id,
            "steps": self.trace_steps,
            "operations": ordered_operations,
        }
        body = canonical_json(trace).encode("utf-8")
        digest = hashlib.sha256(body).hexdigest()
        artifact_id = new_id("art")
        artifact = PendingArtifact(
            id=artifact_id,
            step_id="trace",
            epoch=self.lease.epoch,
            media_type="application/json",
            object_key=(
                f"artifacts/{self.lease.run_id}/{self.lease.trial_id}/"
                f"{self.lease.epoch}/{artifact_id}"
            ),
            sha256=digest,
            bytes=len(body),
            created_ms=now_ms(),
        )
        try:
            await _publish_artifact(artifact, body)
            return artifact
        except Exception as exc:  # noqa: BLE001
            logger.warning("trace upload failed for %s: %s", self.lease.trial_id, exc)
            return None


def _outcome_before_dispatch(error_code: str) -> TrialOutcome:
    return TrialOutcome(
        state="DONE",
        verdict="UNKNOWN",
        reason=error_code,
        result=minimal_result(),
        attempt_state="EXPIRED",
        error_code=error_code,
    )


def _outcome_after_dispatch_unknown(case: dict[str, Any], row: dict[str, Any]) -> TrialOutcome:
    verdict, reason, result = evaluate(
        case, row, {}, source_id=None, required_errors=("EFFECT_UNKNOWN",)
    )
    if verdict == "FAIL":
        return TrialOutcome(
            state="DONE",
            verdict="FAIL",
            reason="ASSERTION_FAILED",
            result=result,
            attempt_state="EXPIRED",
            error_code="EFFECT_UNKNOWN",
        )
    return TrialOutcome(
        state="DONE",
        verdict="UNKNOWN",
        reason="EFFECT_UNKNOWN",
        result=result,
        attempt_state="EXPIRED",
        error_code="EFFECT_UNKNOWN",
    )


async def _cleanup_artifacts(keys: list[str]) -> None:
    for key in keys:
        try:
            await storage.delete_object(key)
        except Exception:  # noqa: BLE001
            logger.warning("failed to delete staged artifact %s", key)


async def _execute_live_trial(lease: Lease) -> None:
    async with async_session_factory() as session:
        run = await session.get(RunModel, lease.run_id)
        if run is None or run.source_kind != "live":
            return
        trial = await session.get(TrialModel, lease.trial_id)
        if trial is None:
            return
        suite = await session.get(SuiteVersionModel, (run.suite_id, run.suite_version))
        if suite is None:
            await release_undispatched(lease, now_ms(), "START_FAILED")
            await execution_service.seal_run(lease.run_id, now_ms())
            return
        if run.state in ("CANCELLING", "CANCELLED"):
            await release_undispatched(lease, now_ms(), "CANCELLED")
            await execution_service.seal_run(lease.run_id, now_ms())
            return
    base_tmp = Path(settings.data_dir)
    tmp_root = base_tmp if base_tmp.is_dir() and os.access(base_tmp, os.W_OK) else None
    work_dir = Path(
        tempfile.mkdtemp(
            prefix=f"tl-{lease.run_id[-8:]}-{lease.trial_id[-8:]}-{lease.epoch}-",
            dir=tmp_root,
        )
    )
    (work_dir / "files").mkdir(parents=True, exist_ok=True)
    runner = _LiveRunner(lease, run, trial, suite.spec, work_dir)
    outcome: TrialOutcome | None = None
    dispatched = False
    try:
        outcome, dispatched = await runner.run()
        if not dispatched:
            code = outcome.reason if outcome is not None else "CANCELLED"
            await release_undispatched(lease, now_ms(), code or "START_FAILED")
            await execution_service.seal_run(lease.run_id, now_ms())
            outcome = None
        if outcome is not None:
            committed = await commit_trial(lease, outcome, now_ms())
            if not committed and outcome.attempt_state != "CANCELLED":
                cancelled = runner._cancelled_outcome(  # noqa: SLF001
                    killed_in_write=False, extra_errors=[]
                )
                if await commit_trial(lease, cancelled, now_ms()):
                    committed = True
                    outcome = cancelled
            if committed:
                runner.staged_keys.clear()
                await execution_service.seal_run(lease.run_id, now_ms())
            else:
                await _cleanup_artifacts(runner.staged_keys)
        elif dispatched:
            await _cleanup_artifacts(runner.staged_keys)
    except Exception:  # noqa: BLE001
        logger.exception("live trial execution crashed for %s", lease.trial_id)
        await _cleanup_artifacts(runner.staged_keys)
        await runner._terminate()  # noqa: SLF001
    finally:
        with contextlib.suppress(Exception):
            shutil.rmtree(work_dir, ignore_errors=True)


async def process_lease(lease: Lease) -> None:
    async with async_session_factory() as session:
        run = await session.get(RunModel, lease.run_id)
    if run is None or run.source_kind != "live":
        return
    await _execute_live_trial(lease)


async def drain_run(run_id: str, worker_id: str | None = None, max_trials: int = 1000) -> None:
    """Synchronously execute READY trials for one run (used by task receiver/tests)."""
    worker_id = worker_id or f"worker-{os.getpid()}"
    processed = 0
    while processed < max_trials:
        lease = await claim_next(
            worker_id,
            now_ms(),
            accept=lambda candidate: candidate.run_id == run_id,
        )
        if lease is None:
            break
        await process_lease(lease)
        processed += 1
    await execution_service.seal_run(run_id, now_ms())


class Supervisor:
    """Single-host worker loop: claims trials, renews leases, recovers, finalizes."""

    def __init__(self, worker_id: str | None = None) -> None:
        self.worker_id = worker_id or f"worker-{os.getpid()}"
        self.inflight: dict[str, asyncio.Task[None]] = {}
        self.exploration_inflight: dict[str, asyncio.Task[None]] = {}
        self.suggestion_inflight: dict[str, asyncio.Task[None]] = {}
        self.browser_inflight = 0
        self.browser_runs: set[str] = set()
        self.stop_event = asyncio.Event()
        self.wake_event = asyncio.Event()
        self.task: asyncio.Task[None] | None = None
        self._last_recovery = 0.0
        self._last_heartbeat = 0.0

    def start(self) -> None:
        if settings.lease_ms < settings.heartbeat_ms * 3:
            raise RuntimeError("LEASE_MS 必须至少为 HEARTBEAT_MS 的三倍")
        if settings.browser_max_sessions > settings.worker_slots:
            logger.warning(
                "BROWSER_MAX_SESSIONS=%s 大于 WORKER_SLOTS=%s；"
                "实际浏览器并发将受 WORKER_SLOTS 限制",
                settings.browser_max_sessions,
                settings.worker_slots,
            )
        self.task = asyncio.create_task(self._run(), name="test-lens-supervisor")

    async def stop(self) -> None:
        self.stop_event.set()
        self.wake_event.set()
        if self.task is not None:
            self.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self.task
        tasks = (
            list(self.inflight.values())
            + list(self.exploration_inflight.values())
            + list(self.suggestion_inflight.values())
        )
        for task in tasks:
            task.cancel()
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task

    def wake(self) -> None:
        self.wake_event.set()

    def _accept(self, candidate: ClaimCandidate) -> bool:
        if "browser" in candidate.pools:
            if self.browser_inflight >= settings.browser_max_sessions:
                return False
            if candidate.run_id in self.browser_runs:
                return False
        return True

    def _finish(self, trial_id: str, browser: bool, run_id: str) -> None:
        self.inflight.pop(trial_id, None)
        if browser:
            self.browser_inflight -= 1
            self.browser_runs.discard(run_id)

    def _finish_exploration(self, request_id: str) -> None:
        self.exploration_inflight.pop(f"exp:{request_id}", None)
        self.browser_inflight -= 1

    def _finish_suggestion(self, request_id: str) -> None:
        self.suggestion_inflight.pop(f"sug:{request_id}", None)

    async def _run_trial(self, lease: Lease, browser: bool) -> None:
        try:
            await process_lease(lease)
        finally:
            self._finish(lease.trial_id, browser, lease.run_id)

    async def _run_exploration(self, lease: ExplorationLease) -> None:
        try:
            await process_exploration_lease(lease)
        finally:
            self._finish_exploration(lease.request_id)

    async def _run_suggestion(self, lease: SuiteSuggestionLease) -> None:
        try:
            await process_suite_suggestion_lease(lease)
        finally:
            self._finish_suggestion(lease.request_id)

    async def tick(self) -> None:
        now_wall = now_ms()
        mono = time.monotonic()
        if mono - self._last_heartbeat >= settings.heartbeat_ms / 1000:
            try:
                await heartbeat()
            except Exception:  # noqa: BLE001 - Redis liveness must not stop DB recovery
                logger.warning("worker heartbeat failed; continuing database recovery")
            self._last_heartbeat = mono
        if mono - self._last_recovery >= 5.0:
            try:
                await reap_expired(now_wall)
                await reap_expired_explorations(now_wall)
                await reap_expired_suite_suggestions(now_wall)
                await finalize_pending(now_wall)
            except Exception:  # noqa: BLE001
                logger.exception("recovery tick failed")
            self._last_recovery = mono
        while (
            len(self.inflight) + len(self.exploration_inflight) + len(self.suggestion_inflight)
            < settings.worker_slots
        ):
            browser_allowed = self.browser_inflight < settings.browser_max_sessions
            lease = await claim_next(
                self.worker_id,
                now_ms(),
                accept=self._accept,
                browser_allowed=browser_allowed,
                blocked_browser_runs=frozenset(self.browser_runs),
            )
            if lease is not None:
                # Determine browser pool from the trial's case pools for accounting.
                browser = await self._needs_browser(lease)
                try:
                    task = asyncio.create_task(self._run_trial(lease, browser))
                    self.inflight[lease.trial_id] = task
                    if browser:
                        self.browser_inflight += 1
                        self.browser_runs.add(lease.run_id)
                except Exception:  # noqa: BLE001
                    logger.exception("failed to schedule trial %s", lease.trial_id)
                    break
                continue
            # Suggestions use ordinary worker slots and never a browser slot.
            suggestion_lease = await claim_next_suite_suggestion(self.worker_id, now_ms())
            if suggestion_lease is not None:
                key = f"sug:{suggestion_lease.request_id}"
                try:
                    task = asyncio.create_task(self._run_suggestion(suggestion_lease))
                    self.suggestion_inflight[key] = task
                except Exception:  # noqa: BLE001
                    logger.exception(
                        "failed to schedule suite suggestion %s", suggestion_lease.request_id
                    )
                    break
                continue
            # Exploration shares browser capacity with browser trials.
            if self.browser_inflight < settings.browser_max_sessions:
                exploration_lease = await claim_next_exploration(self.worker_id, now_ms())
                if exploration_lease is not None:
                    key = f"exp:{exploration_lease.request_id}"
                    try:
                        task = asyncio.create_task(self._run_exploration(exploration_lease))
                        self.exploration_inflight[key] = task
                        self.browser_inflight += 1
                    except Exception:  # noqa: BLE001
                        logger.exception(
                            "failed to schedule exploration %s", exploration_lease.request_id
                        )
                        break
                    continue
            break

    async def _needs_browser(self, lease: Lease) -> bool:
        async with async_session_factory() as session:
            row = (
                await session.execute(
                    text(
                        """
                        SELECT r.manifest, t.case_id FROM trials t
                        JOIN runs r ON r.id = t.run_id WHERE t.id = :trial_id
                        """
                    ),
                    {"trial_id": lease.trial_id},
                )
            ).first()
        if row is None:
            return False
        manifest = row.manifest if isinstance(row.manifest, dict) else {}
        return "browser" in manifest.get("case_pools", {}).get(row.case_id, [])

    async def _run(self) -> None:
        while not self.stop_event.is_set():
            self.wake_event.clear()
            try:
                await self.tick()
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.exception("supervisor tick crashed")
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self.wake_event.wait(), timeout=settings.poll_ms / 1000)


_supervisor: Supervisor | None = None


def start_supervisor() -> Supervisor:
    global _supervisor
    if _supervisor is None:
        _supervisor = Supervisor()
        _supervisor.start()
    return _supervisor


async def stop_supervisor() -> None:
    global _supervisor
    if _supervisor is not None:
        await _supervisor.stop()
        _supervisor = None


def supervisor_running() -> bool:
    return _supervisor is not None


def wake_supervisor() -> None:
    if _supervisor is not None:
        _supervisor.wake()
