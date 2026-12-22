"""Manual login handoff state machine for hosted browser sessions.

Only the session owner may take control; a single connection holds one
generation and strictly increasing input sequence until it hands off, freezes,
expires or is revoked. Login input is transient and never persisted here.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from sqlalchemy import select

from test_lens.config import settings
from test_lens.execution.models import BrowserLoginSessionModel
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, set_lock_timeout
from test_lens.shared.errors import ApiError

_LOGIN_KEY_NAMES = frozenset(
    {
        "Enter",
        "Tab",
        "Backspace",
        "Delete",
        "Escape",
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
        "Space",
    }
)


@dataclass(frozen=True)
class LoginSnapshot:
    session_id: str
    task_id: str
    kind: str
    owner_user_id: str | None
    epoch: int
    state: str
    generation: int
    controller_connection: str | None
    input_seq: int
    wait_started_ms: int
    wait_expires_ms: int
    total_deadline_ms: int
    control_expires_ms: int | None
    reconnect_until_ms: int | None
    reason: str | None
    created_ms: int
    updated_ms: int
    ended_ms: int | None


def _snapshot(row: BrowserLoginSessionModel) -> LoginSnapshot:
    return LoginSnapshot(
        session_id=row.session_id,
        task_id=row.task_id,
        kind=row.kind,
        owner_user_id=row.owner_user_id,
        epoch=row.epoch,
        state=row.state,
        generation=row.generation,
        controller_connection=row.controller_connection,
        input_seq=row.input_seq,
        wait_started_ms=row.wait_started_ms,
        wait_expires_ms=row.wait_expires_ms,
        total_deadline_ms=row.total_deadline_ms,
        control_expires_ms=row.control_expires_ms,
        reconnect_until_ms=row.reconnect_until_ms,
        reason=row.reason,
        created_ms=row.created_ms,
        updated_ms=row.updated_ms,
        ended_ms=row.ended_ms,
    )


def _conflict(code: str, message: str, status: int = 409) -> ApiError:
    return ApiError(status, code, message)


def _check_owner(row: BrowserLoginSessionModel, user_id: str) -> None:
    if row.owner_user_id != user_id:
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")


def _effective(row: BrowserLoginSessionModel, now: int) -> None:
    if row.ended_ms is not None:
        return
    if row.state == "controlling":
        if now >= row.wait_expires_ms or now >= row.total_deadline_ms:
            row.state = "waiting"
            row.controller_connection = None
            row.control_expires_ms = None
        elif row.control_expires_ms is not None and now >= row.control_expires_ms:
            row.state = "waiting"
            row.controller_connection = None
            row.control_expires_ms = None
            row.reason = "CONTROL_EXPIRED"
    if row.state == "frozen":
        if now >= row.wait_expires_ms or now >= row.total_deadline_ms:
            row.state = "waiting"
            row.reconnect_until_ms = None
        elif row.reconnect_until_ms is not None and now >= row.reconnect_until_ms:
            row.state = "waiting"
            row.reconnect_until_ms = None
            row.reason = "RECONNECT_EXPIRED"


def _set_times(row: BrowserLoginSessionModel, now: int) -> None:
    row.updated_ms = now


async def open_login_wait(
    *,
    session_id: str,
    task_id: str,
    kind: str,
    owner_user_id: str | None,
    epoch: int,
    deadline_ms: int,
    wait_expires_ms: int,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    wait_expires = min(wait_expires_ms, deadline_ms)
    async with async_session_factory() as session:
        async with session.begin():
            await set_lock_timeout(session)
            existing = await session.get(BrowserLoginSessionModel, session_id)
            if existing is not None:
                return _snapshot(existing)
            row = BrowserLoginSessionModel(
                session_id=session_id,
                task_id=task_id,
                kind=kind,
                owner_user_id=owner_user_id,
                epoch=epoch,
                state="waiting",
                generation=0,
                controller_connection=None,
                input_seq=0,
                wait_started_ms=current,
                wait_expires_ms=wait_expires,
                total_deadline_ms=deadline_ms,
                control_expires_ms=None,
                reconnect_until_ms=None,
                reason=None,
                created_ms=current,
                updated_ms=current,
                ended_ms=None,
            )
            session.add(row)
            await session.flush()
            return _snapshot(row)


async def fetch_login(session_id: str) -> LoginSnapshot | None:
    async with async_session_factory() as session:
        row = await session.get(BrowserLoginSessionModel, session_id)
        return _snapshot(row) if row is not None else None


async def claim_login_control(
    session_id: str,
    *,
    user_id: str,
    connection_id: str,
    control_timeout_ms: int | None = None,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    timeout = control_timeout_ms or settings.browser_login_control_timeout_ms
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(BrowserLoginSessionModel)
                        .where(BrowserLoginSessionModel.session_id == session_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None or row.ended_ms is not None:
                    raise ApiError(404, "NOT_FOUND", "登录会话不存在或已结束")
                _check_owner(row, user_id)
                if current >= row.wait_expires_ms or current >= row.total_deadline_ms:
                    row.state = "expired"
                    row.ended_ms = current
                    row.reason = "LOGIN_TIMEOUT"
                    row.controller_connection = None
                    row.control_expires_ms = None
                    _set_times(row, current)
                    raise _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
                _effective(row, current)
                if row.state == "verified":
                    raise _conflict("LOGIN_ALREADY_VERIFIED", "登录已核验")
                if row.state == "verifying":
                    raise _conflict("LOGIN_VERIFYING", "正在核验登录身份，请稍后")
                if row.state == "controlling":
                    raise _conflict("CONTROLLER_BUSY", "已有连接持有输入控制")
                if row.state == "frozen":
                    raise _conflict("RECONNECT_PENDING", "原控制连接断线，等待本人限时重连")
                if row.state != "waiting":
                    raise _conflict("LOGIN_NOT_ACTIVE", "当前不可接管登录")
                row.generation += 1
                row.state = "controlling"
                row.controller_connection = connection_id
                row.control_expires_ms = min(
                    current + timeout, row.wait_expires_ms, row.total_deadline_ms
                )
                row.reconnect_until_ms = None
                row.input_seq = 0
                row.reason = None
                _set_times(row, current)
                await session.flush()
                return _snapshot(row)
    except ApiError:
        raise
    except Exception as exc:  # noqa: BLE001 - lock contention surfaces as retryable
        raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc


async def reconnect_login_control(
    session_id: str,
    *,
    user_id: str,
    connection_id: str,
    control_timeout_ms: int | None = None,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    timeout = control_timeout_ms or settings.browser_login_control_timeout_ms
    async with async_session_factory() as session:
        async with session.begin():
            await set_lock_timeout(session)
            row = (
                await session.execute(
                    select(BrowserLoginSessionModel)
                    .where(BrowserLoginSessionModel.session_id == session_id)
                    .with_for_update()
                )
            ).scalar_one_or_none()
            if row is None or row.ended_ms is not None:
                raise ApiError(404, "NOT_FOUND", "登录会话不存在或已结束")
            _check_owner(row, user_id)
            if current >= row.wait_expires_ms or current >= row.total_deadline_ms:
                row.state = "expired"
                row.ended_ms = current
                row.reason = "LOGIN_TIMEOUT"
                row.controller_connection = None
                row.control_expires_ms = None
                row.reconnect_until_ms = None
                _set_times(row, current)
                raise _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
            _effective(row, current)
            if row.state == "controlling":
                raise _conflict("CONTROLLER_BUSY", "已有连接持有输入控制")
            if row.state != "frozen" or row.reconnect_until_ms is None:
                raise _conflict("RECONNECT_EXPIRED", "重连宽限已过，请重新接管", 410)
            if current >= row.reconnect_until_ms:
                row.state = "waiting"
                row.reconnect_until_ms = None
                row.reason = "RECONNECT_EXPIRED"
                _set_times(row, current)
                raise _conflict("RECONNECT_EXPIRED", "重连宽限已过，请重新接管", 410)
            row.generation += 1
            row.state = "controlling"
            row.controller_connection = connection_id
            row.control_expires_ms = min(
                current + timeout, row.wait_expires_ms, row.total_deadline_ms
            )
            row.reconnect_until_ms = None
            row.input_seq = 0
            row.reason = None
            _set_times(row, current)
            await session.flush()
            return _snapshot(row)


async def freeze_login_control(
    session_id: str,
    *,
    connection_id: str | None = None,
    generation: int | None = None,
    reason: str = "CONTROL_FROZEN",
    grace_ms: int | None = None,
    now: int | None = None,
) -> LoginSnapshot | None:
    current = now if now is not None else now_ms()
    grace = grace_ms if grace_ms is not None else settings.browser_login_reconnect_grace_ms
    async with async_session_factory() as session:
        async with session.begin():
            await set_lock_timeout(session)
            row = (
                await session.execute(
                    select(BrowserLoginSessionModel)
                    .where(BrowserLoginSessionModel.session_id == session_id)
                    .with_for_update()
                )
            ).scalar_one_or_none()
            if row is None or row.ended_ms is not None:
                return _snapshot(row) if row is not None else None
            _effective(row, current)
            if row.state != "controlling":
                return _snapshot(row)
            if connection_id is not None and row.controller_connection != connection_id:
                return _snapshot(row)
            if generation is not None and row.generation != generation:
                return _snapshot(row)
            row.state = "frozen"
            row.controller_connection = None
            row.control_expires_ms = None
            row.reconnect_until_ms = (
                min(current + grace, row.wait_expires_ms, row.total_deadline_ms)
                if grace > 0
                else None
            )
            if row.reconnect_until_ms is None:
                row.state = "waiting"
            row.reason = reason
            _set_times(row, current)
            await session.flush()
            return _snapshot(row)


async def release_login_control(
    session_id: str,
    *,
    connection_id: str,
    generation: int,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    async with async_session_factory() as session:
        async with session.begin():
            await set_lock_timeout(session)
            row = (
                await session.execute(
                    select(BrowserLoginSessionModel)
                    .where(BrowserLoginSessionModel.session_id == session_id)
                    .with_for_update()
                )
            ).scalar_one_or_none()
            if row is None or row.ended_ms is not None:
                raise ApiError(404, "NOT_FOUND", "登录会话不存在或已结束")
            _effective(row, current)
            if (
                row.state != "controlling"
                or row.controller_connection != connection_id
                or row.generation != generation
            ):
                raise _conflict("CONTROLLER_NOT_ACTIVE", "当前连接不持有输入控制")
            row.state = "waiting"
            row.controller_connection = None
            row.control_expires_ms = None
            row.reconnect_until_ms = None
            row.reason = "CONTROL_RELEASED"
            _set_times(row, current)
            await session.flush()
            return _snapshot(row)


async def accept_login_input(
    session_id: str,
    *,
    connection_id: str,
    generation: int,
    seq: int,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    async with async_session_factory() as session:
        async with session.begin():
            await set_lock_timeout(session)
            row = (
                await session.execute(
                    select(BrowserLoginSessionModel)
                    .where(BrowserLoginSessionModel.session_id == session_id)
                    .with_for_update()
                )
            ).scalar_one_or_none()
            if row is None or row.ended_ms is not None:
                raise ApiError(404, "NOT_FOUND", "登录会话不存在或已结束")
            if current >= row.wait_expires_ms or current >= row.total_deadline_ms:
                raise _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
            _effective(row, current)
            if row.state != "controlling":
                raise _conflict("LOGIN_NOT_CONTROLLING", "当前连接不持有输入控制")
            if row.controller_connection != connection_id or row.generation != generation:
                raise _conflict("CONTROL_GENERATION_CONFLICT", "控制代次冲突")
            if row.control_expires_ms is None or current >= row.control_expires_ms:
                row.state = "waiting"
                row.controller_connection = None
                row.control_expires_ms = None
                row.reason = "CONTROL_EXPIRED"
                _set_times(row, current)
                raise _conflict("CONTROL_EXPIRED", "控制有效期已过", 410)
            if type(seq) is not int or seq != row.input_seq + 1:
                raise _conflict("INPUT_SEQ_MISMATCH", "输入序号不匹配")
            row.input_seq = seq
            _set_times(row, current)
            await session.flush()
            return _snapshot(row)


async def begin_login_handoff(
    session_id: str,
    *,
    connection_id: str,
    generation: int,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    async with async_session_factory() as session:
        async with session.begin():
            await set_lock_timeout(session)
            row = (
                await session.execute(
                    select(BrowserLoginSessionModel)
                    .where(BrowserLoginSessionModel.session_id == session_id)
                    .with_for_update()
                )
            ).scalar_one_or_none()
            if row is None or row.ended_ms is not None:
                raise ApiError(404, "NOT_FOUND", "登录会话不存在或已结束")
            if current >= row.wait_expires_ms or current >= row.total_deadline_ms:
                raise _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
            _effective(row, current)
            if (
                row.state != "controlling"
                or row.controller_connection != connection_id
                or row.generation != generation
            ):
                raise _conflict("CONTROLLER_NOT_ACTIVE", "当前连接不持有输入控制")
            row.state = "verifying"
            row.controller_connection = None
            row.control_expires_ms = None
            row.reconnect_until_ms = None
            _set_times(row, current)
            await session.flush()
            return _snapshot(row)


async def finish_login_handoff(
    session_id: str,
    *,
    verified: bool,
    code: str | None = None,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    async with async_session_factory() as session:
        async with session.begin():
            await set_lock_timeout(session)
            row = (
                await session.execute(
                    select(BrowserLoginSessionModel)
                    .where(BrowserLoginSessionModel.session_id == session_id)
                    .with_for_update()
                )
            ).scalar_one_or_none()
            if row is None:
                raise ApiError(404, "NOT_FOUND", "登录会话不存在或已结束")
            if row.state == "verified":
                return _snapshot(row)
            if verified:
                row.state = "verified"
                row.reason = None
                row.controller_connection = None
                row.control_expires_ms = None
                row.reconnect_until_ms = None
                row.ended_ms = current
            else:
                row.controller_connection = None
                row.control_expires_ms = None
                row.reconnect_until_ms = None
                row.reason = code or "IDENTITY_UNVERIFIABLE"
                if current >= row.wait_expires_ms:
                    row.state = "expired"
                    row.ended_ms = current
                else:
                    row.state = "waiting"
            _set_times(row, current)
            await session.flush()
            return _snapshot(row)


async def end_login(session_id: str, state: str, reason: str, now: int | None = None) -> None:
    current = now if now is not None else now_ms()
    if state not in ("expired", "cancelled"):
        return
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(BrowserLoginSessionModel)
                        .where(BrowserLoginSessionModel.session_id == session_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None or row.ended_ms is not None or row.state == "verified":
                    return
                row.state = state
                row.reason = reason
                row.controller_connection = None
                row.control_expires_ms = None
                row.reconnect_until_ms = None
                row.ended_ms = current
                _set_times(row, current)
    except Exception:  # noqa: BLE001 - cleanup state must not mask main outcome
        return


def login_public(
    snapshot: LoginSnapshot | None,
    *,
    now: int | None = None,
    user_id: str | None = None,
) -> dict[str, Any] | None:
    if snapshot is None:
        return None
    current = now if now is not None else now_ms()
    remaining = max(0, min(snapshot.wait_expires_ms, snapshot.total_deadline_ms) - current)
    can_take_over = (
        snapshot.owner_user_id == user_id
        and snapshot.ended_ms is None
        and snapshot.state in ("waiting", "frozen")
        and remaining > 0
    )
    return {
        "state": snapshot.state,
        "generation": snapshot.generation,
        "wait_expires_ms": snapshot.wait_expires_ms,
        "total_deadline_ms": snapshot.total_deadline_ms,
        "control_expires_ms": snapshot.control_expires_ms,
        "reconnect_until_ms": snapshot.reconnect_until_ms,
        "remaining_ms": remaining,
        "can_take_over": can_take_over,
        "reason": snapshot.reason,
    }


def validate_login_input_message(
    message: dict[str, Any], viewport: dict[str, int]
) -> tuple[dict[str, Any] | None, str | None]:
    kind = message.get("kind")
    width = viewport.get("width")
    height = viewport.get("height")
    if not isinstance(width, int) or not isinstance(height, int) or width <= 0 or height <= 0:
        return None, "INVALID_INPUT"

    def valid_point(x: Any, y: Any) -> bool:
        return type(x) is int and type(y) is int and 0 <= x < width and 0 <= y < height

    if kind == "click":
        if set(message) != {"type", "kind", "x", "y", "seq"}:
            return None, "INVALID_INPUT"
        if not valid_point(message.get("x"), message.get("y")):
            return None, "INVALID_INPUT"
        return {"kind": "click", "x": message["x"], "y": message["y"]}, None
    if kind == "scroll":
        if set(message) != {"type", "kind", "x", "y", "delta_y", "seq"}:
            return None, "INVALID_INPUT"
        delta = message.get("delta_y")
        if not valid_point(message.get("x"), message.get("y")):
            return None, "INVALID_INPUT"
        if type(delta) is not int or abs(delta) > 4000:
            return None, "INVALID_INPUT"
        return {
            "kind": "scroll",
            "x": message["x"],
            "y": message["y"],
            "delta_y": delta,
        }, None
    if kind == "key":
        if set(message) != {"type", "kind", "key", "seq"}:
            return None, "INVALID_INPUT"
        key = message.get("key")
        if not isinstance(key, str):
            return None, "INVALID_INPUT"
        if key not in _LOGIN_KEY_NAMES and not (
            len(key) == 1 and ord(key) >= 0x20 and ord(key) != 0x7F
        ):
            return None, "INVALID_INPUT"
        return {"kind": "key", "key": key}, None
    if kind == "text":
        if set(message) != {"type", "kind", "text", "seq"}:
            return None, "INVALID_INPUT"
        text = message.get("text")
        if (
            not isinstance(text, str)
            or not 1 <= len(text) <= 256
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in text)
        ):
            return None, "INVALID_INPUT"
        return {"kind": "text", "text": text}, None
    return None, "INVALID_INPUT"
