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
    mode: str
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
        mode=row.mode,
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


def _expire_wait_login(row: BrowserLoginSessionModel, now: int) -> None:
    row.state = "expired"
    row.ended_ms = now
    row.reason = "LOGIN_TIMEOUT"
    row.controller_connection = None
    row.control_expires_ms = None
    row.reconnect_until_ms = None
    _set_times(row, now)


async def open_login_wait(
    *,
    session_id: str,
    task_id: str,
    kind: str,
    owner_user_id: str | None,
    epoch: int,
    deadline_ms: int,
    wait_expires_ms: int,
    mode: str = "login",
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    wait_expires = min(wait_expires_ms, deadline_ms)
    async with async_session_factory() as session:
        async with session.begin():
            await set_lock_timeout(session)
            existing = await session.get(BrowserLoginSessionModel, session_id)
            if existing is not None:
                active = (
                    existing.ended_ms is None
                    and existing.mode == mode
                    and existing.state in ("waiting", "controlling", "frozen", "verifying")
                    and current < existing.wait_expires_ms
                    and current < existing.total_deadline_ms
                )
                if active:
                    return _snapshot(existing)
                # 同一浏览器会话再次进入登录页：重置为新的等待批次，保留代次单调递增。
                existing.task_id = task_id
                existing.kind = kind
                existing.mode = mode
                existing.owner_user_id = owner_user_id
                existing.epoch = epoch
                existing.state = "waiting"
                existing.controller_connection = None
                existing.input_seq = 0
                existing.wait_started_ms = current
                existing.wait_expires_ms = wait_expires
                existing.total_deadline_ms = deadline_ms
                existing.control_expires_ms = None
                existing.reconnect_until_ms = None
                existing.reason = None
                existing.created_ms = current
                existing.updated_ms = current
                existing.ended_ms = None
                await session.flush()
                return _snapshot(existing)
            row = BrowserLoginSessionModel(
                session_id=session_id,
                task_id=task_id,
                kind=kind,
                mode=mode,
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
        error: ApiError | None = None
        snapshot: LoginSnapshot | None = None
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
                    _expire_wait_login(row, current)
                    error = _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
                else:
                    _effective(row, current)
                    if row.state == "verified":
                        error = _conflict("LOGIN_ALREADY_VERIFIED", "登录已核验")
                    elif row.state == "verifying":
                        error = _conflict("LOGIN_VERIFYING", "正在核验登录身份，请稍后")
                    elif row.state == "controlling":
                        error = _conflict("CONTROLLER_BUSY", "已有连接持有输入控制")
                    elif row.state == "frozen":
                        error = _conflict("RECONNECT_PENDING", "原控制连接断线，等待本人限时重连")
                    elif row.state != "waiting":
                        error = _conflict("LOGIN_NOT_ACTIVE", "当前不可接管登录")
                    else:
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
                        snapshot = _snapshot(row)
        if error is not None:
            raise error
        assert snapshot is not None
        return snapshot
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
    error: ApiError | None = None
    snapshot: LoginSnapshot | None = None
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
                _expire_wait_login(row, current)
                error = _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
            else:
                _effective(row, current)
                if row.state == "controlling":
                    error = _conflict("CONTROLLER_BUSY", "已有连接持有输入控制")
                elif row.state != "frozen" or row.reconnect_until_ms is None:
                    error = _conflict("RECONNECT_EXPIRED", "重连宽限已过，请重新接管", 410)
                elif current >= row.reconnect_until_ms:
                    row.state = "waiting"
                    row.reconnect_until_ms = None
                    row.reason = "RECONNECT_EXPIRED"
                    _set_times(row, current)
                    error = _conflict("RECONNECT_EXPIRED", "重连宽限已过，请重新接管", 410)
                else:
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
                    snapshot = _snapshot(row)
    if error is not None:
        raise error
    assert snapshot is not None
    return snapshot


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
    error: ApiError | None = None
    snapshot: LoginSnapshot | None = None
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
                _expire_wait_login(row, current)
                error = _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
            else:
                _effective(row, current)
                if (
                    row.state != "controlling"
                    or row.controller_connection != connection_id
                    or row.generation != generation
                ):
                    error = _conflict("CONTROLLER_NOT_ACTIVE", "当前连接不持有输入控制")
                else:
                    row.state = "waiting"
                    row.controller_connection = None
                    row.control_expires_ms = None
                    row.reconnect_until_ms = None
                    row.reason = "CONTROL_RELEASED"
                    _set_times(row, current)
                    await session.flush()
                    snapshot = _snapshot(row)
    if error is not None:
        raise error
    assert snapshot is not None
    return snapshot


async def accept_login_input(
    session_id: str,
    *,
    connection_id: str,
    generation: int,
    seq: int,
    control_timeout_ms: int | None = None,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    timeout = control_timeout_ms or settings.browser_login_control_timeout_ms
    error: ApiError | None = None
    snapshot: LoginSnapshot | None = None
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
                _expire_wait_login(row, current)
                error = _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
            elif row.state == "controlling":
                if row.controller_connection != connection_id or row.generation != generation:
                    error = _conflict("CONTROL_GENERATION_CONFLICT", "控制代次冲突")
                elif row.control_expires_ms is None or current >= row.control_expires_ms:
                    row.state = "waiting"
                    row.controller_connection = None
                    row.control_expires_ms = None
                    row.reason = "CONTROL_EXPIRED"
                    _set_times(row, current)
                    error = _conflict("CONTROL_EXPIRED", "控制有效期已过", 410)
                elif type(seq) is not int or seq != row.input_seq + 1:
                    error = _conflict("INPUT_SEQ_MISMATCH", "输入序号不匹配")
                else:
                    row.input_seq = seq
                    # 打字过程中顺延控制有效期，避免输入中途被固定超时打断。
                    row.control_expires_ms = min(
                        current + timeout, row.wait_expires_ms, row.total_deadline_ms
                    )
                    _set_times(row, current)
                    await session.flush()
                    snapshot = _snapshot(row)
            else:
                _effective(row, current)
                error = _conflict("LOGIN_NOT_CONTROLLING", "当前连接不持有输入控制")
    if error is not None:
        raise error
    assert snapshot is not None
    return snapshot


async def begin_login_handoff(
    session_id: str,
    *,
    connection_id: str,
    generation: int,
    now: int | None = None,
) -> LoginSnapshot:
    current = now if now is not None else now_ms()
    error: ApiError | None = None
    snapshot: LoginSnapshot | None = None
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
                _expire_wait_login(row, current)
                error = _conflict("LOGIN_EXPIRED", "登录等待已超时", 410)
            else:
                _effective(row, current)
                if (
                    row.state != "controlling"
                    or row.controller_connection != connection_id
                    or row.generation != generation
                ):
                    error = _conflict("CONTROLLER_NOT_ACTIVE", "当前连接不持有输入控制")
                else:
                    row.state = "verifying"
                    row.controller_connection = None
                    row.control_expires_ms = None
                    row.reconnect_until_ms = None
                    _set_times(row, current)
                    await session.flush()
                    snapshot = _snapshot(row)
    if error is not None:
        raise error
    assert snapshot is not None
    return snapshot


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
        snapshot.ended_ms is None and snapshot.state in ("waiting", "frozen") and remaining > 0
    )
    return {
        "state": snapshot.state,
        "mode": snapshot.mode,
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
