"""Hosted browser environment: read-only steps through the private executor."""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.request
from typing import Any

from test_lens.config import settings
from test_lens.execution.adapters.base import (
    EnvironmentAdapter,
    StepFailure,
    StepOutcome,
    TrialEnvironment,
)
from test_lens.suites.registry import AdapterCapabilities, args_match, registry

ID_PATTERN = r"^[A-Za-z][A-Za-z0-9_-]{0,63}$"
BROWSER_OPERATIONS = frozenset({"browser.open@1", "browser.click@1", "browser.read@1"})
_DEFAULT_TIMEOUT_MS = 20_000


class ExecutorClientError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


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
        "NOT_OPENED",
        "DENIED_PATH",
        "OUT_OF_SCOPE_ORIGIN",
        "NETWORK_OUT_OF_SCOPE",
        "INVALID_ACTION",
        "ACTION_FAILED",
        "SENSITIVE_ACTION_DENIED",
        "UNCLASSIFIED_CONTROL_DENIED",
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
        elif uses == "browser.click@1":
            action = {
                "type": "click",
                "target": {"role": args["role"], "name": args["name"]},
            }
        elif uses == "browser.read@1":
            action = {"type": "read", "target": {"testid": args["testid"]}}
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
        result = response.get("result")
        if not isinstance(result, dict):
            raise StepFailure("PROTOCOL_ERROR")
        if result.get("ok") is not True:
            return StepOutcome(
                "ERROR",
                {},
                error_code=_result_error_code(uses, result),
                media=_extract_hosted_media(result),
            )
        media = _extract_hosted_media(result)
        if uses == "browser.open@1":
            url = result.get("url")
            return StepOutcome("OK", {"url": url if isinstance(url, str) else ""}, media=media)
        if uses == "browser.click@1":
            return StepOutcome("OK", {"clicked": True}, media=media)
        text = result.get("text")
        if not isinstance(text, str):
            raise StepFailure("PROTOCOL_ERROR")
        if not text.strip():
            return StepOutcome("ERROR", {}, error_code="MISSING_TEXT", media=media)
        return StepOutcome("OK", {"text": text}, media=media)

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
