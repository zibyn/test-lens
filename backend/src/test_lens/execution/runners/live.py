"""Isolated live trial executor process.

Started by the worker as `python -I -m test_lens.execution.runners.live <context.json>`.
Communicates with the worker over stdin/stdout using UTF-8 JSON Lines. It only
receives the minimal context needed for one attempt and never touches the
database or object storage.
"""

from __future__ import annotations

import json
import signal
import sys
from pathlib import Path
from typing import Any

from test_lens.execution.adapters import StepFailure, get_adapter


def _write_message(message: dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(message, ensure_ascii=False, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _read_message(trial_id: str, epoch: int, last_seq: int) -> tuple[dict[str, Any] | None, int]:
    while True:
        line = sys.stdin.readline()
        if not line:
            return None, last_seq
        message = json.loads(line)
        if not isinstance(message, dict):
            continue
        if message.get("trial_id") != trial_id or message.get("epoch") != epoch:
            continue
        seq = message.get("seq")
        if not isinstance(seq, int) or seq <= last_seq:
            continue
        return message, seq


def main() -> int:
    if len(sys.argv) != 2:
        return 2
    context_path = Path(sys.argv[1])
    context = json.loads(context_path.read_text(encoding="utf-8"))
    trial_id = context["trial_id"]
    epoch = context["epoch"]
    env_snapshot = context["environment"]
    adapter = get_adapter(env_snapshot["adapter"])
    if adapter is None:
        _write_message(
            {
                "trial_id": trial_id,
                "epoch": epoch,
                "seq": 1,
                "type": "INIT_ERROR",
                "payload": {"error_code": "UNSUPPORTED_ADAPTER"},
            }
        )
        return 1
    try:
        environment = adapter.create_environment(
            context["build"], env_snapshot["config"], context.get("target")
        )
    except (StepFailure, ValueError) as exc:
        code = exc.code if isinstance(exc, StepFailure) else "INVALID_CONFIG"
        _write_message(
            {
                "trial_id": trial_id,
                "epoch": epoch,
                "seq": 1,
                "type": "INIT_ERROR",
                "payload": {"error_code": code},
            }
        )
        return 1

    def _close_environment() -> None:
        close = getattr(environment, "close", None)
        if close is None:
            return
        try:
            close()
        except Exception as exc:  # noqa: BLE001 - cleanup must not hide trial result
            print(f"environment close failed: {exc}", file=sys.stderr)

    def _terminated(_signum: int, _frame: Any) -> None:
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _terminated)
    out_seq = 1
    last_in_seq = 0
    session_info = None
    session_info_getter = getattr(environment, "session_info", None)
    if callable(session_info_getter):
        session_info = session_info_getter()
    try:
        _write_message(
            {
                "trial_id": trial_id,
                "epoch": epoch,
                "seq": out_seq,
                "type": "READY",
                "payload": {"session": session_info} if session_info is not None else {},
            }
        )

        def execute_payload(payload: dict[str, Any]) -> dict[str, Any]:
            step_id = payload.get("step_id", "")
            try:
                outcome = environment.execute(
                    payload["uses"],
                    payload["role"],
                    payload.get("args", {}),
                )
                return {
                    "step_id": step_id,
                    "status": outcome.status,
                    "facts": outcome.facts,
                    "files": outcome.files,
                    "media": outcome.media,
                    "error_code": outcome.error_code,
                    "diagnostics": outcome.diagnostics,
                    "operations": outcome.operations,
                    "login_required": bool(getattr(outcome, "login_required", False)),
                }
            except StepFailure as exc:
                return {
                    "step_id": step_id,
                    "status": "ERROR",
                    "facts": {},
                    "files": [],
                    "media": [],
                    "error_code": exc.code,
                    "diagnostics": None,
                    "operations": list(getattr(environment, "operations", [])),
                }
            except Exception as exc:  # noqa: BLE001 - report any adapter failure as a fact
                print(f"step {step_id} crashed: {exc}", file=sys.stderr)
                return {
                    "step_id": step_id,
                    "status": "ERROR",
                    "facts": {},
                    "files": [],
                    "media": [],
                    "error_code": "STEP_ERROR",
                    "diagnostics": None,
                    "operations": list(getattr(environment, "operations", [])),
                }

        last_payload: dict[str, Any] | None = None
        last_incomplete = False
        while True:
            message, last_in_seq = _read_message(trial_id, epoch, last_in_seq)
            if message is None:
                return 0
            msg_type = message.get("type")
            if msg_type == "STOP":
                out_seq += 1
                _write_message(
                    {
                        "trial_id": trial_id,
                        "epoch": epoch,
                        "seq": out_seq,
                        "type": "CLOSED",
                        "payload": {},
                    }
                )
                return 0
            if msg_type == "RESUME":
                resume = getattr(environment, "resume", None)
                out_seq += 1
                try:
                    if callable(resume):
                        resume()
                    payload = {"ok": True}
                    if last_incomplete and last_payload is not None:
                        payload["step_result"] = execute_payload(last_payload)
                        last_incomplete = False
                except StepFailure as exc:
                    payload = {"ok": False, "error_code": exc.code}
                except Exception as exc:  # noqa: BLE001 - report resume failure
                    print(f"resume failed: {exc}", file=sys.stderr)
                    payload = {"ok": False, "error_code": "RESUME_FAILED"}
                _write_message(
                    {
                        "trial_id": trial_id,
                        "epoch": epoch,
                        "seq": out_seq,
                        "type": "RESUMED",
                        "payload": payload,
                    }
                )
                continue
            if msg_type != "STEP":
                continue
            payload = message.get("payload", {})
            last_payload = payload
            out_seq += 1
            response_payload = execute_payload(payload)
            last_incomplete = (
                response_payload.get("login_required") is True
                and response_payload.get("status") != "OK"
            ) or (
                response_payload.get("status") == "ERROR"
                and response_payload.get("error_code") == "LOGIN_REQUIRED"
            )
            _write_message(
                {
                    "trial_id": trial_id,
                    "epoch": epoch,
                    "seq": out_seq,
                    "type": "STEP_RESULT",
                    "payload": response_payload,
                }
            )
    finally:
        _close_environment()


if __name__ == "__main__":  # pragma: no cover - process entrypoint
    raise SystemExit(main())
