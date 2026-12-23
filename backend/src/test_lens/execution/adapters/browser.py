"""Hosted browser environment: structured browser steps through the private executor."""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
import threading
import time
import urllib.error
import urllib.request
from collections import deque
from typing import Any

import httpx

from test_lens.config import settings
from test_lens.execution.adapters.base import (
    EnvironmentAdapter,
    StepFailure,
    StepOutcome,
    TrialEnvironment,
)
from test_lens.suites.registry import AdapterCapabilities, args_match, registry

ID_PATTERN = r"^[A-Za-z][A-Za-z0-9_-]{0,63}$"
BROWSER_OPERATIONS = frozenset(
    {
        "browser.open@1",
        "browser.click@1",
        "browser.read@1",
        "browser.fill@1",
        "browser.press@1",
        "browser.select@1",
        "browser.check@1",
        "browser.hover@1",
        "browser.wait@1",
    }
)
_DEFAULT_TIMEOUT_MS = 20_000
_SITE_HOOK_TIMEOUT_S = 15.0


def hook_dataset_id(owner_id: str) -> str:
    """Stable dataset identifier shared by a reset and its cleanup."""
    return f"ds-{owner_id}"[:40]


def target_hook_urls(policy: Any) -> tuple[str, str] | None:
    if not isinstance(policy, dict):
        return None
    reset_url = policy.get("reset_url")
    cleanup_url = policy.get("cleanup_url")
    if isinstance(reset_url, str) and reset_url and isinstance(cleanup_url, str) and cleanup_url:
        return reset_url, cleanup_url
    return None


async def call_site_hook(kind: str, url: str, dataset_id: str) -> dict[str, Any]:
    """POST one reset/cleanup hook and return a bounded, credential-free record."""
    started = time.monotonic()
    status = 0
    ok = False
    failure: str | None = None
    try:
        async with httpx.AsyncClient(
            timeout=_SITE_HOOK_TIMEOUT_S, follow_redirects=False
        ) as client:
            response = await client.post(url, json={"dataset_id": dataset_id})
            status = response.status_code
            body_ok = True
            if response.content:
                try:
                    payload = response.json()
                except ValueError:
                    payload = None
                if isinstance(payload, dict) and payload.get("ok") is False:
                    body_ok = False
            ok = 200 <= status < 300 and body_ok
            if not ok:
                suffix = "" if body_ok else " 服务端返回失败"
                failure = f"HTTP {status}{suffix}"
    except httpx.TimeoutException:
        failure = "请求超时"
    except httpx.HTTPError:
        failure = "无法连接钩子地址"
    duration_ms = round((time.monotonic() - started) * 1000)
    record: dict[str, Any] = {
        "ok": ok,
        "status": status,
        "duration_ms": duration_ms,
        "dataset_id": dataset_id,
    }
    if not ok:
        label = "测试数据重置失败" if kind == "reset" else "清理失败"
        record["code"] = "RESET_FAILED" if kind == "reset" else "CLEANUP_FAILED"
        record["detail"] = f"{label}: {failure or '未知原因'}"
    return record


class ExecutorClientError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class ExecutorFrameStream:
    """Bridges the executor's NDJSON frame stream into asyncio messages.

    Pending control messages stay ordered while frames are coalesced to the
    latest one so slow consumers miss stale frames instead of buffering them.
    """

    def __init__(
        self,
        base_url: str,
        token: str,
        session_id: str,
        payload: dict[str, Any],
        *,
        read_timeout_s: float = 15.0,
    ) -> None:
        self._url = f"{base_url.rstrip('/')}/internal/browser/v1/sessions/{session_id}/frames"
        self._token = token
        self._payload = payload
        self._read_timeout_s = read_timeout_s
        self._loop: asyncio.AbstractEventLoop | None = None
        self._controls: deque[dict[str, Any]] = deque()
        self._frame: dict[str, Any] | None = None
        self._event = asyncio.Event()
        self._done = False
        self._stop = threading.Event()
        self._response: Any = None
        self._thread: threading.Thread | None = None

    async def start(self) -> None:
        if self._thread is not None:
            return
        self._loop = asyncio.get_running_loop()
        self._thread = threading.Thread(
            target=self._run, name="test-lens-frame-stream", daemon=True
        )
        self._thread.start()

    def _call(self, callback: Any, *args: Any) -> None:
        loop = self._loop
        if loop is None or loop.is_closed():
            return
        with contextlib.suppress(RuntimeError):
            loop.call_soon_threadsafe(callback, *args)

    def _offer(self, message: dict[str, Any]) -> None:
        kind = message.get("type")
        if kind == "frame":
            self._frame = message
        elif kind == "state" and message.get("state") != "live":
            self._frame = None
            self._controls.append(message)
        else:
            self._controls.append(message)
        self._event.set()

    def _finish(self) -> None:
        self._done = True
        self._frame = None
        self._event.set()

    def _run(self) -> None:
        data = json.dumps(self._payload, ensure_ascii=False).encode("utf-8")
        request = urllib.request.Request(
            self._url,
            data=data,
            method="POST",
            headers={
                "Accept": "application/x-ndjson",
                "Authorization": f"Bearer {self._token}",
                "Content-Type": "application/json",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=self._read_timeout_s) as response:
                self._response = response
                while not self._stop.is_set():
                    line = response.readline()
                    if not line:
                        break
                    try:
                        message = json.loads(line.decode("utf-8"))
                    except UnicodeDecodeError, json.JSONDecodeError:
                        continue
                    if isinstance(message, dict):
                        self._call(self._offer, message)
        except urllib.error.HTTPError as exc:
            code = "EXECUTOR_ERROR"
            detail = "浏览器执行器拒绝画面请求"
            try:
                raw = exc.read()
                payload = json.loads(raw.decode("utf-8")) if raw else None
                if isinstance(payload, dict):
                    if isinstance(payload.get("code"), str):
                        code = payload["code"]
                    if isinstance(payload.get("message"), str):
                        detail = payload["message"]
            except Exception:  # noqa: BLE001 - error body is optional diagnostics
                pass
            self._call(
                self._offer,
                {"type": "error", "code": code, "message": detail[:300]},
            )
        except Exception:  # noqa: BLE001 - stream failure closes the viewer connection
            if not self._stop.is_set():
                self._call(
                    self._offer,
                    {
                        "type": "error",
                        "code": "EXECUTOR_UNAVAILABLE",
                        "message": "浏览器执行器画面流不可用",
                    },
                )
        finally:
            self._call(self._finish)

    async def next_message(self) -> dict[str, Any] | None:
        while True:
            if self._controls:
                return self._controls.popleft()
            if self._frame is not None:
                frame = self._frame
                self._frame = None
                return frame
            if self._done:
                return None
            self._event.clear()
            if self._controls or self._frame is not None or self._done:
                continue
            await self._event.wait()

    async def close(self) -> None:
        self._stop.set()
        self._done = True
        self._frame = None
        response = self._response
        if response is not None:
            with contextlib.suppress(Exception):
                response.close()
        self._event.set()


class HostedExecutorClient:
    """Minimal client for the private /internal/browser/v1 control protocol."""

    def __init__(self, base_url: str, token: str, *, timeout_ms: int = _DEFAULT_TIMEOUT_MS):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.timeout_ms = timeout_ms

    def request(
        self,
        method: str,
        pathname: str,
        body: dict[str, Any] | None = None,
        *,
        accept: tuple[int, ...] = (200,),
        timeout_ms: int | None = None,
    ) -> tuple[int, Any]:
        headers = {"Accept": "application/json"}
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"
        request = urllib.request.Request(
            f"{self.base_url}{pathname}", data=data, method=method, headers=headers
        )
        timeout = (timeout_ms if timeout_ms is not None else self.timeout_ms) / 1000
        try:
            with urllib.request.urlopen(request, timeout=timeout) as response:
                status = response.status
                raw = response.read()
        except urllib.error.HTTPError as exc:
            status = exc.code
            raw = exc.read()
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise ExecutorClientError(
                "EXECUTOR_UNAVAILABLE", "浏览器执行器不可达或请求超时"
            ) from exc
        payload: Any = None
        if raw:
            try:
                payload = json.loads(raw.decode("utf-8"))
            except UnicodeDecodeError, json.JSONDecodeError:
                payload = None
        if status not in accept:
            code = (
                payload.get("code")
                if isinstance(payload, dict) and isinstance(payload.get("code"), str)
                else "EXECUTOR_ERROR"
            )
            message = (
                payload.get("message") or payload.get("reason")
                if isinstance(payload, dict)
                else None
            )
            raise ExecutorClientError(
                code,
                message if isinstance(message, str) and message else f"HTTP {status}",
            )
        return status, payload

    def readiness(self) -> dict[str, Any]:
        _status, payload = self.request(
            "GET", "/internal/browser/v1/ready", accept=(200, 503), timeout_ms=3_000
        )
        if not isinstance(payload, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return payload

    def prepare(self, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request("POST", "/internal/browser/v1/sessions/prepare", payload)
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def execute(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/actions", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def open_frame_stream(self, session_id: str, payload: dict[str, Any]) -> ExecutorFrameStream:
        return ExecutorFrameStream(
            self.base_url,
            self.token,
            session_id,
            payload,
            read_timeout_s=max(15.0, self.timeout_ms / 1000),
        )

    def observe(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/observe", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def renew(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/renew", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def login_grant(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/login/grant", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def login_freeze(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/login/freeze", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def login_revoke(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/login/revoke", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def login_input(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST",
            f"/internal/browser/v1/sessions/{session_id}/login/input",
            payload,
            timeout_ms=max(self.timeout_ms, 15_000),
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def login_verify(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST",
            f"/internal/browser/v1/sessions/{session_id}/login/verify",
            payload,
            timeout_ms=max(self.timeout_ms, 15_000),
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def login_auto(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST",
            f"/internal/browser/v1/sessions/{session_id}/login/auto",
            payload,
            timeout_ms=max(self.timeout_ms, 65_000),
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def manual_grant(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/manual/grant", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def manual_freeze(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/manual/freeze", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def manual_revoke(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/manual/revoke", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def manual_input(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST",
            f"/internal/browser/v1/sessions/{session_id}/manual/input",
            payload,
            timeout_ms=max(self.timeout_ms, 15_000),
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def manual_verify(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST",
            f"/internal/browser/v1/sessions/{session_id}/manual/verify",
            payload,
            timeout_ms=max(self.timeout_ms, 15_000),
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data

    def stop(self, session_id: str, payload: dict[str, Any]) -> dict[str, Any]:
        _status, data = self.request(
            "POST", f"/internal/browser/v1/sessions/{session_id}/stop", payload
        )
        if not isinstance(data, dict):
            raise ExecutorClientError("EXECUTOR_ERROR", "浏览器执行器响应无效")
        return data


def check_executor_ready() -> dict[str, str]:
    if not settings.browser_executor_token:
        raise ExecutorClientError("EXECUTOR_NOT_READY", "浏览器执行器未配置访问密钥")
    client = HostedExecutorClient(settings.browser_executor_url, settings.browser_executor_token)
    try:
        payload = client.readiness()
    except ExecutorClientError as exc:
        raise ExecutorClientError(
            "EXECUTOR_NOT_READY", f"浏览器执行器未就绪：{exc.message}"
        ) from exc
    if not payload.get("ready"):
        reason = payload.get("reason")
        detail = reason if isinstance(reason, str) and reason else "尚未完成启动检查"
        raise ExecutorClientError("EXECUTOR_NOT_READY", f"浏览器执行器未就绪：{detail}")
    executor = payload.get("executor")
    executor_version = (
        executor.get("version") if isinstance(executor, dict) else None
    ) or "unknown"
    browser_version = payload.get("browser_version") or (
        executor.get("browser_version") if isinstance(executor, dict) else None
    )
    return {
        "executor_version": str(executor_version),
        "browser_version": str(browser_version or "unknown"),
    }


def _request_error(exc: ExecutorClientError) -> StepFailure:
    if exc.code in {
        "SLOT_BUSY",
        "NOT_READY",
        "CONFLICTING_EPOCH",
        "INVALID_POLICY",
        "BROWSER_UNAVAILABLE",
        "EXECUTOR_UNAVAILABLE",
        "SESSION_EXPIRED",
        "SESSION_LEASE_LOST",
        "SESSION_NOT_FOUND",
        "SESSION_STOPPING",
    }:
        return StepFailure(exc.code, exc.message)
    return StepFailure("EXECUTOR_ERROR", exc.message)


def _result_error_code(uses: str, result: dict[str, Any]) -> str:
    code = result.get("code")
    if not isinstance(code, str) or not code:
        return "STEP_ERROR"
    if uses == "browser.open@1" and code == "ACTION_FAILED":
        return "TARGET_UNREACHABLE"
    if code in {
        "TARGET_NOT_FOUND",
        "TARGET_AMBIGUOUS",
        "NOT_OPENED",
        "DENIED_PATH",
        "OUT_OF_SCOPE_ORIGIN",
        "NETWORK_OUT_OF_SCOPE",
        "INVALID_ACTION",
        "ACTION_FAILED",
        "SENSITIVE_ACTION_DENIED",
        "UNCLASSIFIED_CONTROL_DENIED",
        "SENSITIVE_PAGE",
        "PAGE_NOT_ALLOWED",
        "WAIT_TIMEOUT",
    }:
        return code
    return "STEP_ERROR"


def _extract_hosted_media(result: dict[str, Any]) -> list[dict[str, Any]]:
    shot = result.get("screenshot")
    if shot is None:
        return []
    if not isinstance(shot, dict):
        raise StepFailure("PROTOCOL_ERROR")
    status = shot.get("status")
    if status == "AVAILABLE":
        return [
            {
                key: shot.get(key)
                for key in (
                    "status",
                    "media_type",
                    "data_base64",
                    "bytes",
                    "sha256",
                    "redacted",
                    "description",
                    "region",
                )
            }
        ]
    if status == "MISSING":
        code = shot.get("code")
        reason = shot.get("reason")
        if not isinstance(code, str) or not isinstance(reason, str):
            raise StepFailure("PROTOCOL_ERROR")
        return [{"status": "MISSING", "code": code, "reason": reason}]
    raise StepFailure("PROTOCOL_ERROR")


def _verify_session_reply(
    data: Any,
    *,
    session_id: str,
    task_id: str,
    epoch: int,
    seq: int,
    deadline_ms: int | None = None,
    lease_until_ms: int | None = None,
) -> None:
    if (
        not isinstance(data, dict)
        or data.get("session_id") != session_id
        or data.get("task_id") != task_id
        or data.get("epoch") != epoch
        or data.get("seq") != seq
        or (deadline_ms is not None and data.get("deadline_ms") != deadline_ms)
        or (lease_until_ms is not None and data.get("lease_until_ms") != lease_until_ms)
    ):
        raise StepFailure("PROTOCOL_ERROR")


class BrowserEnvironment(TrialEnvironment):
    def __init__(self, config: dict[str, Any], target: dict[str, Any]) -> None:
        if not isinstance(target, dict):
            raise StepFailure("TARGET_NOT_CONFIGURED")
        policy = target.get("policy")
        task_id = target.get("task_id")
        epoch = target.get("epoch")
        deadline_ms = target.get("deadline_ms")
        lease_until_ms = target.get("lease_until_ms", deadline_ms)
        if (
            not isinstance(policy, dict)
            or not isinstance(task_id, str)
            or not task_id
            or not isinstance(epoch, int)
            or epoch < 1
            or not isinstance(deadline_ms, int)
            or not isinstance(lease_until_ms, int)
            or lease_until_ms <= 0
            or lease_until_ms > deadline_ms
        ):
            raise StepFailure("TARGET_NOT_CONFIGURED")
        client = HostedExecutorClient(
            settings.browser_executor_url,
            settings.browser_executor_token,
            timeout_ms=30_000,
        )
        try:
            prepared = client.prepare(
                {
                    "task_id": task_id,
                    "epoch": epoch,
                    "policy": policy,
                    "deadline_ms": deadline_ms,
                    "lease_until_ms": lease_until_ms,
                    "login_wait_timeout_ms": settings.browser_login_wait_timeout_ms,
                }
            )
        except ExecutorClientError as exc:
            raise _request_error(exc) from exc
        session_id = prepared.get("session_id")
        if not isinstance(session_id, str) or not session_id:
            raise StepFailure("PROTOCOL_ERROR")
        _verify_session_reply(
            prepared,
            session_id=session_id,
            task_id=task_id,
            epoch=epoch,
            seq=0,
            deadline_ms=deadline_ms,
            lease_until_ms=lease_until_ms,
        )
        self.client = client
        self.session_id = session_id
        self.task_id = task_id
        self.epoch = epoch
        self.deadline_ms = deadline_ms
        self.lease_until_ms = lease_until_ms
        self.seq = 0
        self.stopped = False
        self.policy = policy
        self.operations: list[dict[str, Any]] = []

    def _capture_operations(self, response: Any) -> None:
        if not isinstance(response, dict):
            return
        operations = response.get("operations")
        if isinstance(operations, list):
            self.operations = [item for item in operations if isinstance(item, dict)]

    def session_info(self) -> dict[str, Any]:
        return {
            "session_id": self.session_id,
            "task_id": self.task_id,
            "epoch": self.epoch,
            "seq": self.seq,
            "deadline_ms": self.deadline_ms,
            "lease_until_ms": self.lease_until_ms,
        }

    def execute(self, uses: str, role: str, args: dict[str, Any]) -> StepOutcome:
        op = registry.get(uses)
        if op is None:
            raise StepFailure("UNKNOWN_OPERATOR")
        if role not in op.roles:
            raise StepFailure("ROLE_FORBIDDEN")
        if not args_match(op, args):
            raise StepFailure("INVALID_ARGS")
        if uses == "browser.open@1":
            action: dict[str, Any] = {"type": "open", "path": args["path"]}
        elif uses == "browser.wait@1" and "path" in args:
            action = {"type": "wait", "path": args["path"]}
        elif uses in (
            "browser.click@1",
            "browser.read@1",
            "browser.fill@1",
            "browser.select@1",
            "browser.check@1",
            "browser.hover@1",
            "browser.wait@1",
        ):
            if "testid" in args:
                target: dict[str, Any] = {"testid": args["testid"]}
            elif "role" in args:
                target = {"role": args["role"], "name": args["name"]}
            elif "label" in args:
                target = {"label": args["label"]}
            else:
                target = {"placeholder": args["placeholder"]}
            if "nth" in args:
                target["nth"] = args["nth"]
            action_kind = {
                "browser.click@1": "click",
                "browser.read@1": "read",
                "browser.fill@1": "fill",
                "browser.select@1": "select",
                "browser.check@1": "check",
                "browser.hover@1": "hover",
                "browser.wait@1": "wait",
            }[uses]
            action = {"type": action_kind, "target": target}
            if action_kind == "fill":
                action["value"] = args["value"]
            if action_kind == "select":
                if "value" in args:
                    action["value"] = args["value"]
                else:
                    action["label"] = args["option_label"]
            if action_kind == "check":
                action["checked"] = args["checked"]
        elif uses == "browser.press@1":
            action = {"type": "press", "key": args["key"]}
        else:
            raise StepFailure("UNKNOWN_OPERATOR")
        try:
            response = self.client.execute(
                self.session_id,
                {"task_id": self.task_id, "epoch": self.epoch, "action": action},
            )
        except ExecutorClientError as exc:
            raise _request_error(exc) from exc
        lease = response.get("lease_until_ms")
        if not isinstance(lease, int) or lease <= 0 or lease > self.deadline_ms:
            raise StepFailure("PROTOCOL_ERROR")
        _verify_session_reply(
            response,
            session_id=self.session_id,
            task_id=self.task_id,
            epoch=self.epoch,
            seq=self.seq + 1,
            deadline_ms=self.deadline_ms,
        )
        self.seq += 1
        self.lease_until_ms = lease
        self._capture_operations(response)
        result = response.get("result")
        if not isinstance(result, dict):
            raise StepFailure("PROTOCOL_ERROR")
        login_required = result.get("login_required") is True
        if result.get("ok") is not True:
            return StepOutcome(
                "ERROR",
                {},
                error_code=(
                    "LOGIN_REQUIRED" if login_required else _result_error_code(uses, result)
                ),
                media=_extract_hosted_media(result),
                operations=list(self.operations),
                login_required=login_required,
            )
        media = _extract_hosted_media(result)
        if uses == "browser.open@1":
            url = result.get("url")
            return StepOutcome(
                "OK",
                {"url": url if isinstance(url, str) else ""},
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        if uses == "browser.click@1":
            return StepOutcome(
                "OK",
                {"clicked": True},
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        if uses == "browser.fill@1":
            return StepOutcome(
                "OK",
                {"filled": True},
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        if uses == "browser.press@1":
            return StepOutcome(
                "OK",
                {"pressed": True},
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        if uses == "browser.select@1":
            return StepOutcome(
                "OK",
                {"selected": True},
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        if uses == "browser.check@1":
            return StepOutcome(
                "OK",
                {"checked": True},
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        if uses == "browser.hover@1":
            return StepOutcome(
                "OK",
                {"hovered": True},
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        if uses == "browser.wait@1":
            return StepOutcome(
                "OK",
                {"waited": True},
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        text = result.get("text")
        if not isinstance(text, str):
            raise StepFailure("PROTOCOL_ERROR")
        if not text.strip():
            return StepOutcome(
                "ERROR",
                {},
                error_code="MISSING_TEXT",
                media=media,
                operations=list(self.operations),
                login_required=login_required,
            )
        return StepOutcome(
            "OK",
            {"text": text},
            media=media,
            operations=list(self.operations),
            login_required=login_required,
        )

    def resume(self) -> None:
        try:
            response = self.client.observe(
                self.session_id,
                {"task_id": self.task_id, "epoch": self.epoch},
            )
        except ExecutorClientError as exc:
            if exc.code in ("LOGIN_REQUIRED", "LOGIN_EXPIRED", "SESSION_STOPPING"):
                raise StepFailure("LOGIN_STILL_REQUIRED", exc.message) from exc
            raise _request_error(exc) from exc
        lease = response.get("lease_until_ms")
        if not isinstance(lease, int) or lease <= 0 or lease > self.deadline_ms:
            raise StepFailure("PROTOCOL_ERROR")
        _verify_session_reply(
            response,
            session_id=self.session_id,
            task_id=self.task_id,
            epoch=self.epoch,
            seq=self.seq + 1,
            deadline_ms=self.deadline_ms,
        )
        self.seq += 1
        self.lease_until_ms = lease
        self._capture_operations(response)
        result = response.get("result")
        if not isinstance(result, dict) or result.get("ok") is not True:
            raise StepFailure("LOGIN_STILL_REQUIRED")
        if result.get("sensitive") is True:
            raise StepFailure("LOGIN_STILL_REQUIRED")

    def close(self) -> None:
        if self.stopped:
            return
        self.stopped = True
        try:
            response = self.client.stop(
                self.session_id,
                {"task_id": self.task_id, "epoch": self.epoch},
            )
            _verify_session_reply(
                response,
                session_id=self.session_id,
                task_id=self.task_id,
                epoch=self.epoch,
                seq=self.seq,
            )
        except ExecutorClientError, StepFailure:
            pass


class BrowserAdapter(EnvironmentAdapter):
    name = "browser"

    def validate_config(self, config: dict[str, Any]) -> None:
        if set(config) != {"target_id"}:
            raise ValueError("browser 环境配置必须且只能包含 target_id")
        target_id = config.get("target_id")
        if not isinstance(target_id, str) or re.fullmatch(ID_PATTERN, target_id) is None:
            raise ValueError("target_id 必须是有效的站点 ID")

    def capabilities(self) -> AdapterCapabilities:
        return AdapterCapabilities(
            operations=BROWSER_OPERATIONS,
            allowed_connections=("browser",),
        )

    def create_environment(
        self,
        build: dict[str, Any],
        config: dict[str, Any],
        target: dict[str, Any] | None = None,
    ) -> BrowserEnvironment:
        self.validate_config(config)
        if not isinstance(target, dict):
            raise StepFailure("TARGET_NOT_CONFIGURED")
        return BrowserEnvironment(config, target)
