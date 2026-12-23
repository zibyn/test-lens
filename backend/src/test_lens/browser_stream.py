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
import secrets
from dataclasses import dataclass
from typing import Annotated, Any

from fastapi import APIRouter, Depends, WebSocket, WebSocketDisconnect
from sqlalchemy import select

from test_lens.browser_handoff import (
    LoginSnapshot,
    accept_login_input,
    begin_login_handoff,
    claim_login_control,
    end_login,
    fetch_login,
    finish_login_handoff,
    freeze_login_control,
    login_public,
    open_login_wait,
    reconnect_login_control,
    release_login_control,
    validate_login_input_message,
)
from test_lens.config import settings
from test_lens.execution.adapters.browser import ExecutorClientError, HostedExecutorClient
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
from test_lens.identity.auth import require_principal, websocket_origin_allowed
from test_lens.identity.principal import ISOLATED_USER_ID, Principal
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.errors import ApiError
from test_lens.shared.schemas import ID_PATTERN, StrictModel

router = APIRouter()

_SESSION_ID_RE = re.compile(ID_PATTERN)
_STREAM_STATES = frozenset(
    {"starting", "live", "waiting_login", "controlling", "unavailable", "ended"}
)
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


class BrowserLoginState(StrictModel):
    state: str
    mode: str | None = None
    generation: int
    wait_expires_ms: int
    total_deadline_ms: int
    control_expires_ms: int | None = None
    reconnect_until_ms: int | None = None
    remaining_ms: int
    can_take_over: bool
    reason: str | None = None


class BrowserSessionRef(StrictModel):
    """Temporary session reference bound to one task and execution epoch."""

    session_id: str
    task_id: str
    epoch: int
    deadline_ms: int
    lease_until_ms: int
    created_ms: int
    login_supported: bool = False
    login: BrowserLoginState | None = None
    manual: BrowserLoginState | None = None


class BrowserLoginStatus(StrictModel):
    session_id: str
    login_supported: bool
    login: BrowserLoginState | None = None


@dataclass(frozen=True)
class StreamTarget:
    session_id: str
    task_id: str
    epoch: int
    owner_user_id: str
    login_supported: bool


async def _run_target_allowed(frozen: dict[str, Any] | None, user_id: str) -> Any:
    if not isinstance(frozen, dict):
        return None
    policy = frozen.get("policy")
    if not isinstance(policy, dict):
        return None
    entry_url = policy.get("entry_url")
    raw_origins = policy.get("allowed_origins")
    if not isinstance(entry_url, str) or not isinstance(raw_origins, list):
        return None
    origins = [item for item in raw_origins if isinstance(item, str)]
    target_id = frozen.get("id")
    try:
        return await authorize_execution_target(
            user_id,
            url=entry_url,
            authorized_origins=origins,
            target_id=target_id if isinstance(target_id, str) else None,
        )
    except ExplorationAccessError:
        return None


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
                record.ended_ms is not None
                or record.lease_until_ms <= current
                or record.deadline_ms <= current
                or run.state not in ("QUEUED", "RUNNING")
                or trial.state != "RUNNING"
                or trial.epoch != record.epoch
                or record.task_id != f"{run.id}:{trial.id}"
            ):
                raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
            manifest = run.manifest if isinstance(run.manifest, dict) else {}
            target_config = await _run_target_allowed(manifest.get("target"), principal.user_id)
            if target_config is None:
                raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
            return StreamTarget(
                record.session_id,
                record.task_id,
                record.epoch,
                record.owner_user_id or principal.user_id,
                target_config.login is not None,
            )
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
            record.ended_ms is not None
            or record.lease_until_ms <= current
            or record.deadline_ms <= current
            or execution.state not in ("RUNNING", "PAUSING")
            or execution.epoch != record.epoch
            or record.task_id != f"{record.request_id}:explore"
        ):
            raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
        target_id = execution.target_id or request.target_id
        url = request.url
        origins = list(request.authorized_origins)
        owner_user_id = record.owner_user_id or principal.user_id
    try:
        target_config = await authorize_execution_target(
            owner_user_id,
            url=url,
            authorized_origins=origins,
            target_id=target_id,
        )
    except ExplorationAccessError as exc:
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束") from exc
    return StreamTarget(
        record.session_id,
        record.task_id,
        record.epoch,
        owner_user_id,
        target_config.login is not None,
    )


async def _control_refs(
    session_id: str, user_id: str, supported: bool, now: int, *, allow_manual: bool = False
) -> tuple[BrowserLoginState | None, BrowserLoginState | None]:
    snapshot = await fetch_login(session_id)
    data = login_public(snapshot, now=now, user_id=user_id)
    if data is None or snapshot is None:
        return None, None
    state = BrowserLoginState.model_validate(data)
    if snapshot.mode == "manual":
        if allow_manual:
            return None, state
        return None, None
    if not supported:
        return state, None
    return state, None


async def _login_ref(
    session_id: str, user_id: str, supported: bool, now: int
) -> BrowserLoginState | None:
    login, _manual = await _control_refs(session_id, user_id, supported, now)
    return login


async def resolve_run_browser_session(run_id: str, principal: Principal) -> BrowserSessionRef:
    from test_lens.execution import service as execution_service

    active = await execution_service.get_active_browser_session_for_run(run_id, principal)
    target = await resolve_stream_target(active.session_id, principal)
    login = await _login_ref(active.session_id, principal.user_id, target.login_supported, now_ms())
    return BrowserSessionRef(
        session_id=active.session_id,
        task_id=active.task_id,
        epoch=active.epoch,
        deadline_ms=active.deadline_ms,
        lease_until_ms=active.lease_until_ms,
        created_ms=active.created_ms,
        login_supported=target.login_supported,
        login=login,
    )


async def resolve_exploration_browser_session(
    request_id: str, principal: Principal
) -> BrowserSessionRef:
    active: ActiveExplorationSession = await get_active_exploration_session_for_request(
        request_id, principal
    )
    target = await resolve_stream_target(active.session_id, principal)
    login, manual = await _control_refs(
        active.session_id,
        principal.user_id,
        target.login_supported,
        now_ms(),
        allow_manual=True,
    )
    return BrowserSessionRef(
        session_id=active.session_id,
        task_id=active.task_id,
        epoch=active.epoch,
        deadline_ms=active.deadline_ms,
        lease_until_ms=active.lease_until_ms,
        created_ms=active.created_ms,
        login_supported=target.login_supported,
        login=login,
        manual=manual,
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


def _public_login(raw: Any) -> dict[str, Any] | None:
    value = raw.get("login") if isinstance(raw, dict) else None
    if not isinstance(value, dict):
        return None
    result: dict[str, Any] = {}
    for key in (
        "state",
        "generation",
        "wait_expires_ms",
        "control_expires_ms",
        "input_seq",
        "viewport",
    ):
        if key in value:
            result[key] = value[key]
    return result


def _public_message(
    raw: dict[str, Any], target: StreamTarget, last_frame_seq: int
) -> dict[str, Any] | None:
    kind = raw.get("type")
    if kind == "hello":
        state = raw.get("state")
        if state not in _STREAM_STATES:
            state = "starting"
        message = {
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
        login = _public_login(raw)
        if login is not None:
            message["login"] = login
        return message
    if kind == "state":
        state = raw.get("state")
        if state not in _STREAM_STATES:
            state = "unavailable"
        message = {
            "type": "state",
            "seq": _seq(raw.get("seq"), last_frame_seq if last_frame_seq >= 0 else 0),
            "state": state,
            "viewport": _viewport(raw.get("viewport")),
        }
        login = _public_login(raw)
        if login is not None:
            message["login"] = login
        return message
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


def _valid_viewport(raw: Any) -> dict[str, int] | None:
    if not isinstance(raw, dict):
        return None
    width = raw.get("width")
    height = raw.get("height")
    if type(width) is int and type(height) is int and 0 < width <= 4096 and 0 < height <= 4096:
        return {"width": width, "height": height}
    return None


async def _send_stream(
    websocket: WebSocket,
    lock: asyncio.Lock,
    stream: Any,
    target: StreamTarget,
    control_state: dict[str, Any],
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
        viewport = _valid_viewport(raw.get("viewport"))
        if viewport is not None:
            control_state["viewport"] = viewport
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


def _error_message(code: str, message: str) -> dict[str, Any]:
    return {"type": "error", "code": code, "message": message[:300]}


async def _with_input_state(payload: dict[str, Any], session_id: str) -> dict[str, Any]:
    """Attach the authoritative login input sequence so clients can resync."""
    try:
        snapshot = await fetch_login(session_id)
    except Exception:  # noqa: BLE001 - error response must still be delivered
        snapshot = None
    if snapshot is not None:
        payload["input_seq"] = snapshot.input_seq
        if snapshot.control_expires_ms is not None:
            payload["control_expires_ms"] = snapshot.control_expires_ms
    return payload


_EXECUTOR_ERROR_MESSAGES = {
    "CONTROL_GENERATION_CONFLICT": "控制代次冲突",
    "LOGIN_NOT_CONTROLLING": "当前连接不持有输入控制",
    "MANUAL_NOT_CONTROLLING": "当前连接不持有页面输入控制",
    "MANUAL_CONTROL_ACTIVE": "页面由人工控制，自动操作已暂停",
    "CONTROL_EXPIRED": "控制有效期已过",
    "CONTROL_REVOKE_FAILED": "无法撤销人工输入，已保持暂停",
    "LOGIN_SWITCH_FAILED": "无法转入登录等待，已停止人工接管",
    "LOGIN_EXPIRED": "登录等待已超时",
    "INPUT_SEQ_MISMATCH": "输入序号不匹配",
    "INVALID_INPUT": "输入内容不符合限制",
    "LOGIN_NOT_ACTIVE": "当前没有等待人工登录",
    "LOGIN_STATE_CONFLICT": "登录状态不允许该操作",
    "LOGIN_REQUIRED": "已进入登录页，请使用受保护的登录接管完成核验",
    "SENSITIVE_PAGE": "疑似登录或敏感页面，已安全停止",
    "OUT_OF_SCOPE_ORIGIN": "页面跳转到未授权来源，已停止",
    "DENIED_PATH": "页面路径不在授权范围，已停止",
    "NETWORK_OUT_OF_SCOPE": "页面请求超出授权范围，已停止",
    "PAGE_NOT_ALLOWED": "当前页面不在授权站点范围内，已停止",
    "SITE_NOT_ALLOWED": "当前页面不在授权站点范围内，已停止",
    "EXECUTOR_UNAVAILABLE": "浏览器执行器不可用",
}
_SAFETY_CODES = frozenset(
    {
        "SENSITIVE_PAGE",
        "OUT_OF_SCOPE_ORIGIN",
        "DENIED_PATH",
        "NETWORK_OUT_OF_SCOPE",
        "PAGE_NOT_ALLOWED",
        "SITE_NOT_ALLOWED",
    }
)


async def _executor_login_call(
    client: HostedExecutorClient,
    method: str,
    session_id: str,
    payload: dict[str, Any],
) -> tuple[dict[str, Any] | None, str | None]:
    try:
        result = await asyncio.to_thread(getattr(client, method), session_id, payload)
        return result, None
    except ExecutorClientError as exc:
        return None, exc.code
    except Exception:  # noqa: BLE001 - never surface input or secrets
        return None, "EXECUTOR_UNAVAILABLE"


def _executor_error(code: str) -> dict[str, Any]:
    message = _EXECUTOR_ERROR_MESSAGES.get(code, "登录接管操作失败")
    return _error_message(code, message)


async def _switch_manual_to_login_wait(
    session_id: str, target: StreamTarget, snapshot: LoginSnapshot | None, now: int
) -> bool:
    deadline = (
        snapshot.total_deadline_ms
        if snapshot is not None
        else now + settings.browser_login_wait_timeout_ms
    )
    wait_cap = (
        snapshot.wait_expires_ms if snapshot is not None and snapshot.mode == "manual" else deadline
    )
    wait_expires = min(
        now + settings.browser_login_wait_timeout_ms,
        deadline,
        max(now + 1, wait_cap),
    )
    kind = (
        snapshot.kind
        if snapshot is not None
        else ("exploration" if target.task_id.endswith(":explore") else "run")
    )
    owner = snapshot.owner_user_id if snapshot is not None else target.owner_user_id
    try:
        await open_login_wait(
            session_id=session_id,
            task_id=target.task_id,
            kind=kind,
            owner_user_id=owner,
            epoch=target.epoch,
            deadline_ms=max(now + 1, deadline),
            wait_expires_ms=max(now + 1, wait_expires),
            mode="login",
            now=now,
        )
    except Exception:  # noqa: BLE001 - failed switch must not leave a stuck manual row
        await end_login(session_id, "cancelled", "LOGIN_SWITCH_FAILED", now)
        return False
    return True


def _reset_control(control_state: dict[str, Any]) -> None:
    control_state["generation"] = None
    control_state["input_seq"] = 0
    control_state["mode"] = None


async def _handle_client_message(
    message: dict[str, Any],
    *,
    send: Any,
    target: StreamTarget,
    principal: Principal,
    client: HostedExecutorClient,
    control_state: dict[str, Any],
) -> None:
    kind = message.get("type")
    session_id = target.session_id
    task_payload = {"task_id": target.task_id, "epoch": target.epoch}
    connection_id = control_state["connection_id"]

    if kind in ("control_request", "control_apply", "takeover"):
        snapshot = await fetch_login(session_id)
        mode = snapshot.mode if snapshot is not None else "login"
        if mode == "login" and not target.login_supported:
            await send(_error_message("LOGIN_POLICY_MISSING", "当前站点未授权登录接管"))
            return
        try:
            fresh = await resolve_stream_target(session_id, principal)
        except ApiError:
            await send(_error_message("SESSION_NOT_FOUND", "浏览器会话不存在或已结束"))
            return
        if (
            fresh.task_id != target.task_id
            or fresh.epoch != target.epoch
            or (mode == "login" and not fresh.login_supported)
        ):
            await send(_error_message("SESSION_NOT_FOUND", "浏览器会话不存在或已结束"))
            return
        try:
            snapshot = await claim_login_control(
                session_id,
                user_id=principal.user_id,
                connection_id=connection_id,
                now=now_ms(),
            )
        except ApiError as exc:
            await send(_error_message(exc.code, exc.message))
            return
        if snapshot.control_expires_ms is None:
            await send(_error_message("LOGIN_STATE_CONFLICT", "当前状态不允许接管"))
            return
        executor_method = "manual_grant" if snapshot.mode == "manual" else "login_grant"
        result, error_code = await _executor_login_call(
            client,
            executor_method,
            session_id,
            {
                **task_payload,
                "viewer_id": connection_id,
                "generation": snapshot.generation,
                "control_expires_ms": snapshot.control_expires_ms,
            },
        )
        if error_code is not None or result is None:
            await freeze_login_control(
                session_id,
                connection_id=connection_id,
                generation=snapshot.generation,
                reason="GRANT_FAILED",
                grace_ms=0,
                now=now_ms(),
            )
            await send(_executor_error(error_code or "EXECUTOR_UNAVAILABLE"))
            return
        control_state["generation"] = snapshot.generation
        control_state["mode"] = snapshot.mode
        control_state["input_seq"] = 0
        await send(
            {
                "type": "control_granted",
                "session_id": session_id,
                "task_id": target.task_id,
                "epoch": target.epoch,
                "generation": snapshot.generation,
                "input_seq": 0,
                "control_expires_ms": snapshot.control_expires_ms,
                "wait_expires_ms": snapshot.wait_expires_ms,
                "total_deadline_ms": snapshot.total_deadline_ms,
                "viewport": control_state["viewport"],
                "role": "controller",
                "can_input": True,
                "reconnected": False,
                "mode": snapshot.mode,
            }
        )
        return

    if kind == "control_reconnect":
        snapshot = await fetch_login(session_id)
        mode = snapshot.mode if snapshot is not None else "login"
        if mode == "login" and not target.login_supported:
            await send(_error_message("LOGIN_POLICY_MISSING", "当前站点未授权登录接管"))
            return
        try:
            snapshot = await reconnect_login_control(
                session_id,
                user_id=principal.user_id,
                connection_id=connection_id,
                now=now_ms(),
            )
        except ApiError as exc:
            await send(_error_message(exc.code, exc.message))
            return
        if snapshot.control_expires_ms is None:
            await send(_error_message("LOGIN_STATE_CONFLICT", "当前状态不允许重连"))
            return
        executor_method = "manual_grant" if snapshot.mode == "manual" else "login_grant"
        result, error_code = await _executor_login_call(
            client,
            executor_method,
            session_id,
            {
                **task_payload,
                "viewer_id": connection_id,
                "generation": snapshot.generation,
                "control_expires_ms": snapshot.control_expires_ms,
            },
        )
        if error_code is not None or result is None:
            await freeze_login_control(
                session_id,
                connection_id=connection_id,
                generation=snapshot.generation,
                reason="GRANT_FAILED",
                grace_ms=0,
                now=now_ms(),
            )
            await send(_executor_error(error_code or "EXECUTOR_UNAVAILABLE"))
            return
        control_state["generation"] = snapshot.generation
        control_state["mode"] = snapshot.mode
        control_state["input_seq"] = 0
        await send(
            {
                "type": "control_granted",
                "session_id": session_id,
                "task_id": target.task_id,
                "epoch": target.epoch,
                "generation": snapshot.generation,
                "input_seq": 0,
                "control_expires_ms": snapshot.control_expires_ms,
                "wait_expires_ms": snapshot.wait_expires_ms,
                "total_deadline_ms": snapshot.total_deadline_ms,
                "viewport": control_state["viewport"],
                "role": "controller",
                "can_input": True,
                "reconnected": True,
                "mode": snapshot.mode,
            }
        )
        return

    if kind == "control_handoff":
        generation = control_state.get("generation")
        if generation is None:
            await send(_error_message("CONTROLLER_NOT_ACTIVE", "当前连接不持有输入控制"))
            return
        snapshot = await fetch_login(session_id)
        mode = snapshot.mode if snapshot is not None else control_state.get("mode", "login")
        try:
            await begin_login_handoff(
                session_id,
                connection_id=connection_id,
                generation=generation,
                now=now_ms(),
            )
        except ApiError as exc:
            await send(_error_message(exc.code, exc.message))
            return
        if mode == "manual":
            _, revoke_code = await _executor_login_call(
                client,
                "manual_revoke",
                session_id,
                {**task_payload, "generation": generation},
            )
            if revoke_code is not None:
                await finish_login_handoff(
                    session_id, verified=False, code="CONTROL_REVOKE_FAILED", now=now_ms()
                )
                _reset_control(control_state)
                await send(_executor_error("CONTROL_REVOKE_FAILED"))
                return
            verified, verify_code = await _executor_login_call(
                client,
                "manual_verify",
                session_id,
                task_payload,
            )
            if (
                verify_code is None
                and verified is not None
                and verified.get("ok") is True
                and verified.get("verified") is True
            ):
                await finish_login_handoff(session_id, verified=True, now=now_ms())
                _reset_control(control_state)
                await send(
                    {
                        "type": "control_handed_off",
                        "session_id": session_id,
                        "task_id": target.task_id,
                        "epoch": target.epoch,
                        "state": "verified",
                        "role": "viewer",
                        "can_input": False,
                        "mode": "manual",
                        "message": "已交还并复核页面，继续执行",
                    }
                )
                return
            code = verify_code
            if code is None and verified is not None:
                raw_code = verified.get("code")
                if isinstance(raw_code, str) and raw_code:
                    code = raw_code
            if not isinstance(code, str) or not code:
                code = "IDENTITY_UNVERIFIABLE"
            if code == "LOGIN_REQUIRED" and target.login_supported:
                switched = await _switch_manual_to_login_wait(
                    session_id, target, snapshot, now_ms()
                )
                _reset_control(control_state)
                await send(_executor_error("LOGIN_REQUIRED" if switched else "LOGIN_SWITCH_FAILED"))
                return
            if code in _SAFETY_CODES:
                await end_login(session_id, "cancelled", code, now_ms())
                _reset_control(control_state)
                await send(_executor_error(code))
                return
            await finish_login_handoff(session_id, verified=False, code=code, now=now_ms())
            _reset_control(control_state)
            await send(_error_message(code, "页面复核未通过，已撤销输入并保持暂停"))
            return
        # Revoke input on the executor before verifying identity.
        _, revoke_code = await _executor_login_call(
            client,
            "login_freeze",
            session_id,
            {**task_payload, "generation": generation},
        )
        if revoke_code is not None:
            await finish_login_handoff(
                session_id, verified=False, code="CONTROL_REVOKE_FAILED", now=now_ms()
            )
            _reset_control(control_state)
            await send(_executor_error("CONTROL_REVOKE_FAILED"))
            return
        verified, error_code = await _executor_login_call(
            client,
            "login_verify",
            session_id,
            task_payload,
        )
        if error_code is not None or verified is None:
            await finish_login_handoff(
                session_id, verified=False, code=error_code or "IDENTITY_UNVERIFIABLE", now=now_ms()
            )
            _reset_control(control_state)
            await send(
                _error_message(
                    error_code or "IDENTITY_UNVERIFIABLE",
                    "身份核验未完成，已撤销输入并保持暂停",
                )
            )
            return
        if verified.get("ok") is True and verified.get("verified") is True:
            await finish_login_handoff(session_id, verified=True, now=now_ms())
            _reset_control(control_state)
            await send(
                {
                    "type": "control_handed_off",
                    "session_id": session_id,
                    "task_id": target.task_id,
                    "epoch": target.epoch,
                    "state": "verified",
                    "role": "viewer",
                    "can_input": False,
                    "mode": "login",
                    "message": "已交还并核验身份，继续执行",
                }
            )
            return
        code = verified.get("code")
        if not isinstance(code, str) or not code:
            code = "IDENTITY_UNVERIFIABLE"
        await finish_login_handoff(session_id, verified=False, code=code, now=now_ms())
        _reset_control(control_state)
        await send(_error_message(code, "身份核验未通过，已撤销输入并保持暂停"))
        return

    if kind in ("control_release", "control_freeze"):
        generation = control_state.get("generation")
        if generation is None:
            await send(_error_message("CONTROLLER_NOT_ACTIVE", "当前连接不持有输入控制"))
            return
        snapshot = await fetch_login(session_id)
        mode = snapshot.mode if snapshot is not None else control_state.get("mode", "login")
        try:
            await release_login_control(
                session_id,
                connection_id=connection_id,
                generation=generation,
                now=now_ms(),
            )
        except ApiError as exc:
            await send(_error_message(exc.code, exc.message))
            return
        executor_method = "manual_revoke" if mode == "manual" else "login_revoke"
        await _executor_login_call(
            client,
            executor_method,
            session_id,
            {**task_payload, "generation": generation},
        )
        _reset_control(control_state)
        await send(
            {
                "type": "control_released",
                "session_id": session_id,
                "task_id": target.task_id,
                "epoch": target.epoch,
                "mode": mode,
            }
        )
        return

    if kind == "input":
        generation = control_state.get("generation")
        if generation is None:
            await send(_error_message("READ_ONLY", "只读观看模式不接受输入"))
            return
        mode = control_state.get("mode", "login")
        seq = message.get("seq")
        if type(seq) is not int or seq < 1:
            await send(
                await _with_input_state(
                    _error_message("INPUT_SEQ_MISMATCH", "输入序号不匹配"), session_id
                )
            )
            return
        checked, invalid = validate_login_input_message(message, control_state["viewport"])
        if invalid is not None or checked is None:
            await send(
                await _with_input_state(
                    _error_message("INVALID_INPUT", "输入内容不符合限制"), session_id
                )
            )
            return
        try:
            snapshot = await accept_login_input(
                session_id,
                connection_id=connection_id,
                generation=generation,
                seq=seq,
                now=now_ms(),
            )
        except ApiError as exc:
            if exc.code in ("CONTROL_EXPIRED", "LOGIN_EXPIRED", "LOGIN_NOT_CONTROLLING"):
                _reset_control(control_state)
            await send(await _with_input_state(_error_message(exc.code, exc.message), session_id))
            return
        executor_payload: dict[str, Any] = {
            **task_payload,
            "generation": generation,
            "seq": seq,
            "input": checked,
        }
        if snapshot.control_expires_ms is not None:
            executor_payload["control_expires_ms"] = snapshot.control_expires_ms
        executor_method = "manual_input" if mode == "manual" else "login_input"
        response, error_code = await _executor_login_call(
            client,
            executor_method,
            session_id,
            executor_payload,
        )
        if (
            mode == "manual"
            and error_code is None
            and isinstance(response, dict)
            and response.get("ok") is False
        ):
            raw_code = response.get("code")
            code = raw_code if isinstance(raw_code, str) and raw_code else "INPUT_FAILED"
            if code == "LOGIN_REQUIRED" and target.login_supported:
                row = await fetch_login(session_id)
                switched = await _switch_manual_to_login_wait(session_id, target, row, now_ms())
                _reset_control(control_state)
                await send(_executor_error("LOGIN_REQUIRED" if switched else "LOGIN_SWITCH_FAILED"))
                return
            if code in _SAFETY_CODES:
                await end_login(session_id, "cancelled", code, now_ms())
                _reset_control(control_state)
                await send(_executor_error(code))
                return
            _reset_control(control_state)
            with contextlib.suppress(Exception):
                await freeze_login_control(
                    session_id,
                    connection_id=connection_id,
                    generation=generation,
                    reason=code,
                    grace_ms=0,
                    now=now_ms(),
                )
            detail = response.get("detail")
            await send(
                _error_message(
                    code,
                    detail if isinstance(detail, str) and detail else "页面输入未完成",
                )
            )
            return
        if error_code is not None or response is None:
            if error_code == "INPUT_SEQ_MISMATCH":
                with contextlib.suppress(Exception):
                    await freeze_login_control(
                        session_id,
                        connection_id=connection_id,
                        generation=generation,
                        reason="CONTROL_DESYNC",
                        grace_ms=0,
                        now=now_ms(),
                    )
                _reset_control(control_state)
                await send(
                    await _with_input_state(
                        _error_message("CONTROL_GENERATION_CONFLICT", "控制已重置，请重新接管"),
                        session_id,
                    )
                )
                return
            if error_code in (
                "CONTROL_GENERATION_CONFLICT",
                "CONTROL_EXPIRED",
                "LOGIN_EXPIRED",
                "LOGIN_NOT_CONTROLLING",
                "MANUAL_NOT_CONTROLLING",
                "MANUAL_CONTROL_ACTIVE",
            ):
                _reset_control(control_state)
            await send(
                await _with_input_state(
                    _executor_error(error_code or "EXECUTOR_UNAVAILABLE"), session_id
                )
            )
            return
        control_state["input_seq"] = seq
        ack: dict[str, Any] = {"type": "input_ack", "seq": seq, "input_seq": seq}
        if snapshot.control_expires_ms is not None:
            ack["control_expires_ms"] = snapshot.control_expires_ms
        await send(ack)
        return

    await send(_error_message("READ_ONLY", "只读观看模式不接受输入"))


async def _receive_inputs(
    websocket: WebSocket,
    lock: asyncio.Lock,
    *,
    target: StreamTarget,
    principal: Principal,
    client: HostedExecutorClient,
    control_state: dict[str, Any],
) -> tuple[str, Any]:
    async def send(payload: dict[str, Any]) -> None:
        await _send_json(websocket, lock, payload)

    while True:
        try:
            raw_message = await websocket.receive()
        except WebSocketDisconnect:
            return ("disconnected", None)
        if raw_message.get("type") == "websocket.disconnect":
            return ("disconnected", None)
        text = raw_message.get("text")
        if not isinstance(text, str):
            continue
        try:
            parsed = json.loads(text)
        except json.JSONDecodeError:
            try:
                await send(_error_message("INVALID_MESSAGE", "消息不是合法 JSON"))
            except Exception:  # noqa: BLE001 - client disconnected mid-send
                return ("disconnected", None)
            continue
        if not isinstance(parsed, dict):
            try:
                await send(_error_message("INVALID_MESSAGE", "消息必须是对象"))
            except Exception:  # noqa: BLE001 - client disconnected mid-send
                return ("disconnected", None)
            continue
        try:
            await _handle_client_message(
                parsed,
                send=send,
                target=target,
                principal=principal,
                client=client,
                control_state=control_state,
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


@router.get("/browser-sessions/{session_id}/login", response_model=BrowserLoginStatus)
async def get_browser_login_status(
    session_id: str,
    principal: Annotated[Principal, Depends(require_principal)],
) -> BrowserLoginStatus:
    target = await resolve_stream_target(session_id, principal)
    login = await _login_ref(session_id, principal.user_id, target.login_supported, now_ms())
    return BrowserLoginStatus(
        session_id=session_id,
        login_supported=target.login_supported,
        login=login,
    )


@router.post("/browser-sessions/{session_id}/login/revoke", response_model=BrowserLoginStatus)
async def revoke_browser_login_control(
    session_id: str,
    principal: Annotated[Principal, Depends(require_principal)],
) -> BrowserLoginStatus:
    target = await resolve_stream_target(session_id, principal)
    snapshot = await fetch_login(session_id)
    if snapshot is None:
        raise ApiError(404, "NOT_FOUND", "登录会话不存在或已结束")
    await freeze_login_control(
        session_id,
        reason="REVOKED",
        grace_ms=0,
        now=now_ms(),
    )
    client = HostedExecutorClient(
        settings.browser_executor_url,
        settings.browser_executor_token,
        timeout_ms=10_000,
    )
    executor_method = client.manual_revoke if snapshot.mode == "manual" else client.login_revoke
    with contextlib.suppress(Exception):
        await asyncio.to_thread(
            executor_method,
            session_id,
            {"task_id": target.task_id, "epoch": target.epoch},
        )
    login, manual = await _control_refs(
        session_id,
        principal.user_id,
        target.login_supported,
        now_ms(),
        allow_manual=True,
    )
    return BrowserLoginStatus(
        session_id=session_id,
        login_supported=target.login_supported,
        login=manual if snapshot.mode == "manual" else login,
    )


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
    client: HostedExecutorClient | None = None
    connection_id = f"v_{secrets.token_hex(12)}"
    control_state: dict[str, Any] = {
        "connection_id": connection_id,
        "generation": None,
        "input_seq": 0,
        "viewport": {"width": 1280, "height": 720},
    }
    try:
        client = HostedExecutorClient(
            settings.browser_executor_url,
            settings.browser_executor_token,
            timeout_ms=30_000,
        )
        stream = client.open_frame_stream(
            target.session_id,
            {
                "task_id": target.task_id,
                "epoch": target.epoch,
                "viewer_id": connection_id,
            },
        )
        await stream.start()
        tasks = [
            asyncio.create_task(_send_stream(websocket, lock, stream, target, control_state)),
            asyncio.create_task(
                _receive_inputs(
                    websocket,
                    lock,
                    target=target,
                    principal=principal,
                    client=client,
                    control_state=control_state,
                )
            ),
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
        generation = control_state.get("generation")
        if generation is not None:
            with contextlib.suppress(Exception):
                await freeze_login_control(
                    target.session_id,
                    connection_id=connection_id,
                    generation=generation,
                    reason="CONTROL_DISCONNECTED",
                    now=now_ms(),
                )
            if client is not None:
                with contextlib.suppress(Exception):
                    method = (
                        client.manual_freeze
                        if control_state.get("mode") == "manual"
                        else client.login_freeze
                    )
                    await asyncio.to_thread(
                        method,
                        target.session_id,
                        {
                            "task_id": target.task_id,
                            "epoch": target.epoch,
                            "generation": generation,
                        },
                    )
        if stream is not None:
            await stream.close()
        with contextlib.suppress(Exception):
            await websocket.close()
