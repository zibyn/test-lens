"""Same-origin read-only live view WebSocket for hosted browser sessions.

Public protocol (server -> client JSON text messages):
  hello : {type, session_id, task_id, epoch, seq, state, viewport, role:"viewer", can_input:false}
  state : {type, seq, state, viewport}
  frame : {type, seq, media_type:"image/jpeg", data_base64, bytes, viewport}
  error : {type, code, message}

Client -> server messages are inputs for ticket 08's takeover flow. In the
current read-only mode every client message is rejected with READ_ONLY and is
never forwarded to the executor. Frames are transient and never persisted.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import json
import re
from dataclasses import dataclass
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from sqlalchemy import select

from test_lens.config import settings
from test_lens.execution.adapters.browser import HostedExecutorClient
from test_lens.execution.models import BrowserSessionModel, RunModel, TrialModel
from test_lens.exploration.access import ExplorationAccessError, authorize_execution_target
from test_lens.exploration.execution import (
    ActiveExplorationSession,
    get_active_exploration_session_for_request,
)
from test_lens.exploration.models import (
    ExplorationBrowserSessionModel,
    ExplorationExecutionModel,
    ExplorationRequestModel,
)
from test_lens.identity import service as identity_service
from test_lens.identity.auth import websocket_origin_allowed
from test_lens.identity.principal import ISOLATED_USER_ID, Principal
from test_lens.identity.targets import TargetConfigError, parse_targets
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.errors import ApiError
from test_lens.shared.schemas import ID_PATTERN, StrictModel

router = APIRouter()

_SESSION_ID_RE = re.compile(ID_PATTERN)
_STREAM_STATES = frozenset({"starting", "live", "waiting_login", "unavailable", "ended"})
_REVALIDATE_INTERVAL_S = 0.5
_SEND_TIMEOUT_S = 3.0
_MAX_FRAME_BASE64_CHARS = 800_000
_END_CODES = frozenset(
    {
        "SESSION_NOT_FOUND",
        "SESSION_EXPIRED",
        "SESSION_LEASE_LOST",
        "SESSION_STOPPING",
        "CONFLICTING_EPOCH",
    }
)


class BrowserSessionRef(StrictModel):
    """Temporary session reference bound to one task and execution epoch."""

    session_id: str
    task_id: str
    epoch: int
    deadline_ms: int
    lease_until_ms: int
    created_ms: int


@dataclass(frozen=True)
class StreamTarget:
    session_id: str
    task_id: str
    epoch: int


def _run_target_allowed(frozen: dict[str, Any] | None, user_id: str) -> bool:
    if not isinstance(frozen, dict):
        return False
    target_id = frozen.get("id")
    expected_version = frozen.get("policy_version")
    if not isinstance(target_id, str) or not target_id:
        return False
    try:
        targets = parse_targets(settings.browser_targets)
    except TargetConfigError:
        return False
    for target in targets:
        if target.id != target_id:
            continue
        if user_id not in target.allowed_users:
            return False
        if expected_version is not None and target.policy_version() != expected_version:
            return False
        return True
    return False


async def resolve_stream_target(session_id: str, principal: Principal) -> StreamTarget:
    """Resolve an active, owner-bound run/exploration session for streaming."""
    if not _SESSION_ID_RE.fullmatch(session_id):
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    current = now_ms()
    async with async_session_factory() as session:
        run_row = (
            await session.execute(
                select(BrowserSessionModel, RunModel, TrialModel)
                .join(RunModel, RunModel.id == BrowserSessionModel.run_id)
                .join(TrialModel, TrialModel.id == BrowserSessionModel.trial_id)
                .where(BrowserSessionModel.session_id == session_id)
            )
        ).first()
        if run_row is not None:
            record, run, trial = run_row
            if (
                record.owner_user_id != principal.user_id
                or record.ended_ms is not None
                or record.lease_until_ms <= current
                or record.deadline_ms <= current
                or run.state not in ("QUEUED", "RUNNING")
                or trial.state != "RUNNING"
                or trial.epoch != record.epoch
                or record.task_id != f"{run.id}:{trial.id}"
            ):
                raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
            manifest = run.manifest if isinstance(run.manifest, dict) else {}
            if not _run_target_allowed(manifest.get("target"), principal.user_id):
                raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
            return StreamTarget(record.session_id, record.task_id, record.epoch)
        exp_row = (
            await session.execute(
                select(
                    ExplorationBrowserSessionModel,
                    ExplorationExecutionModel,
                    ExplorationRequestModel,
                )
                .join(
                    ExplorationExecutionModel,
                    ExplorationExecutionModel.request_id
                    == ExplorationBrowserSessionModel.request_id,
                )
                .join(
                    ExplorationRequestModel,
                    ExplorationRequestModel.id == ExplorationBrowserSessionModel.request_id,
                )
                .where(ExplorationBrowserSessionModel.session_id == session_id)
            )
        ).first()
        if exp_row is None:
            raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
        record, execution, request = exp_row
        if (
            record.owner_user_id != principal.user_id
            or record.ended_ms is not None
            or record.lease_until_ms <= current
            or record.deadline_ms <= current
            or execution.state != "RUNNING"
            or execution.epoch != record.epoch
            or record.task_id != f"{record.request_id}:explore"
        ):
            raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
        target_id = execution.target_id or request.target_id
        url = request.url
        origins = list(request.authorized_origins)
        owner_user_id = record.owner_user_id
    try:
        await authorize_execution_target(
            owner_user_id,
            url=url,
            authorized_origins=origins,
            target_id=target_id,
        )
    except ExplorationAccessError as exc:
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束") from exc
    return StreamTarget(record.session_id, record.task_id, record.epoch)


async def resolve_run_browser_session(run_id: str, principal: Principal) -> BrowserSessionRef:
    from test_lens.execution import service as execution_service

    active = await execution_service.get_active_browser_session_for_run(run_id, principal)
    return BrowserSessionRef(
        session_id=active.session_id,
        task_id=active.task_id,
        epoch=active.epoch,
        deadline_ms=active.deadline_ms,
        lease_until_ms=active.lease_until_ms,
        created_ms=active.created_ms,
    )


async def resolve_exploration_browser_session(
    request_id: str, principal: Principal
) -> BrowserSessionRef:
    active: ActiveExplorationSession = await get_active_exploration_session_for_request(
        request_id, principal
    )
    return BrowserSessionRef(
        session_id=active.session_id,
        task_id=active.task_id,
        epoch=active.epoch,
        deadline_ms=active.deadline_ms,
        lease_until_ms=active.lease_until_ms,
        created_ms=active.created_ms,
    )


async def _websocket_principal(websocket: WebSocket) -> tuple[Principal | None, str | None]:
    if settings.test_lens_isolated_test_mode:
        return Principal(user_id=ISOLATED_USER_ID, username="isolated", kind="isolated"), None
    raw = websocket.cookies.get(settings.session_cookie_name)
    if not raw:
        return None, None
    principal = await identity_service.authenticate_token(raw, kind="web")
    return principal, raw


def _viewport(raw: Any) -> dict[str, int]:
    if isinstance(raw, dict):
        width = raw.get("width")
        height = raw.get("height")
        if type(width) is int and type(height) is int and 0 < width <= 4096 and 0 < height <= 4096:
            return {"width": width, "height": height}
    return {"width": 1280, "height": 720}


def _seq(raw: Any, fallback: int) -> int:
    return raw if type(raw) is int and raw >= 0 else fallback


def _public_message(
    raw: dict[str, Any], target: StreamTarget, last_frame_seq: int
) -> dict[str, Any] | None:
    kind = raw.get("type")
    if kind == "hello":
        state = raw.get("state")
        if state not in _STREAM_STATES:
            state = "starting"
        return {
            "type": "hello",
            "session_id": target.session_id,
            "task_id": target.task_id,
            "epoch": target.epoch,
            "seq": _seq(raw.get("seq"), 0),
            "state": state,
            "viewport": _viewport(raw.get("viewport")),
            "role": "viewer",
            "can_input": False,
        }
    if kind == "state":
        state = raw.get("state")
        if state not in _STREAM_STATES:
            state = "unavailable"
        return {
            "type": "state",
            "seq": _seq(raw.get("seq"), last_frame_seq if last_frame_seq >= 0 else 0),
            "state": state,
            "viewport": _viewport(raw.get("viewport")),
        }
    if kind == "frame":
        seq = raw.get("seq")
        if type(seq) is not int or seq <= last_frame_seq or seq < 1:
            return None
        if raw.get("media_type") != "image/jpeg":
            return None
        data = raw.get("data_base64")
        size = raw.get("bytes")
        if (
            not isinstance(data, str)
            or len(data) > _MAX_FRAME_BASE64_CHARS
            or type(size) is not int
            or size <= 0
        ):
            return None
        try:
            decoded = base64.b64decode(data, validate=True)
        except Exception:  # noqa: BLE001 - malformed frame is dropped
            return None
        if len(decoded) != size or not decoded.startswith(b"\xff\xd8"):
            return None
        return {
            "type": "frame",
            "seq": seq,
            "media_type": "image/jpeg",
            "data_base64": data,
            "bytes": size,
            "viewport": _viewport(raw.get("viewport")),
        }
    if kind == "error":
        code = raw.get("code")
        detail = raw.get("message")
        return {
            "type": "error",
            "code": code if isinstance(code, str) and code else "STREAM_ERROR",
            "message": detail[:300] if isinstance(detail, str) and detail else "画面流不可用",
        }
    return None


async def _send_json(
    websocket: WebSocket,
    lock: asyncio.Lock,
    payload: dict[str, Any],
    *,
    timeout: float = _SEND_TIMEOUT_S,
) -> None:
    text = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    async with lock:
        await asyncio.wait_for(websocket.send_text(text), timeout=timeout)


async def _close_quiet(websocket: WebSocket, code: int, reason: str) -> None:
    with contextlib.suppress(Exception):
        await websocket.close(code=code, reason=reason)


async def _send_stream(
    websocket: WebSocket,
    lock: asyncio.Lock,
    stream: Any,
    target: StreamTarget,
) -> tuple[str, Any]:
    last_frame_seq = -1
    while True:
        raw = await stream.next_message()
        if raw is None:
            return ("ended", None)
        if raw.get("type") == "error":
            code = raw.get("code") if isinstance(raw.get("code"), str) else "STREAM_ERROR"
            message = (
                raw.get("message")
                if isinstance(raw.get("message"), str) and raw.get("message")
                else "画面流不可用"
            )
            with contextlib.suppress(Exception):
                await _send_json(
                    websocket,
                    lock,
                    {"type": "error", "code": code, "message": message[:300]},
                )
            if code in _END_CODES:
                return ("close", (4404, "浏览器会话已结束"))
            return ("close", (1011, "画面流不可用"))
        message = _public_message(raw, target, last_frame_seq)
        if message is None:
            continue
        if message["type"] == "frame":
            last_frame_seq = message["seq"]
        try:
            await _send_json(websocket, lock, message)
        except TimeoutError:
            return ("close", (4408, "观看连接过慢"))
        except Exception:  # noqa: BLE001 - client disconnected mid-send
            return ("disconnected", None)


async def _receive_inputs(websocket: WebSocket, lock: asyncio.Lock) -> tuple[str, Any]:
    while True:
        try:
            message = await websocket.receive()
        except WebSocketDisconnect:
            return ("disconnected", None)
        if message.get("type") == "websocket.disconnect":
            return ("disconnected", None)
        # Read-only viewer mode rejects every client input without forwarding it.
        try:
            await _send_json(
                websocket,
                lock,
                {
                    "type": "error",
                    "code": "READ_ONLY",
                    "message": "只读观看模式不接受输入",
                },
            )
        except Exception:  # noqa: BLE001 - client disconnected mid-send
            return ("disconnected", None)


async def _revalidate_stream(
    session_id: str,
    initial_principal: Principal,
    raw_token: str | None,
    initial_target: StreamTarget,
) -> tuple[str, Any]:
    while True:
        await asyncio.sleep(_REVALIDATE_INTERVAL_S)
        if raw_token is not None:
            principal = await identity_service.authenticate_token(raw_token, kind="web")
            if principal is None:
                return ("close", (4401, "会话已失效"))
        else:
            principal = initial_principal
        try:
            target = await resolve_stream_target(session_id, principal)
        except ApiError:
            return ("close", (4404, "浏览器会话已结束"))
        if target != initial_target:
            return ("close", (4404, "浏览器会话已变更"))


@router.websocket("/browser-sessions/{session_id}/stream")
async def browser_session_stream(websocket: WebSocket, session_id: str) -> None:
    if not websocket_origin_allowed(websocket):
        await _close_quiet(websocket, 1008, "请求来源校验失败")
        return
    principal, raw_token = await _websocket_principal(websocket)
    if principal is None:
        await _close_quiet(websocket, 1008, "请先登录")
        return
    try:
        target = await resolve_stream_target(session_id, principal)
    except ApiError:
        await _close_quiet(websocket, 1008, "浏览器会话不存在或已结束")
        return
    await websocket.accept()
    lock = asyncio.Lock()
    tasks: list[asyncio.Task[Any]] = []
    stream: Any = None
    try:
        client = HostedExecutorClient(
            settings.browser_executor_url,
            settings.browser_executor_token,
            timeout_ms=30_000,
        )
        stream = client.open_frame_stream(
            target.session_id, {"task_id": target.task_id, "epoch": target.epoch}
        )
        await stream.start()
        tasks = [
            asyncio.create_task(_send_stream(websocket, lock, stream, target)),
            asyncio.create_task(_receive_inputs(websocket, lock)),
            asyncio.create_task(_revalidate_stream(session_id, principal, raw_token, target)),
        ]
        done, pending = await asyncio.wait(set(tasks), return_when=asyncio.FIRST_COMPLETED)
        for task in pending:
            task.cancel()
        for task in pending:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        finished = next(iter(done))
        if finished.cancelled():
            kind, detail = "disconnected", None
        else:
            try:
                kind, detail = finished.result()
            except Exception:  # noqa: BLE001 - unexpected stream task failure
                kind, detail = "error", None
        if kind == "close" and isinstance(detail, tuple):
            await _close_quiet(websocket, detail[0], detail[1])
        elif kind == "ended":
            await _close_quiet(websocket, 4404, "浏览器会话已结束")
        elif kind == "error":
            await _close_quiet(websocket, 1011, "画面流转失败")
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        for task in tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
        if stream is not None:
            await stream.close()
        with contextlib.suppress(Exception):
            await websocket.close()
