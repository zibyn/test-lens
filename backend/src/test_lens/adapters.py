"""Execution adapters invoked inside the isolated trial process.

The sandbox profile is a simulated target environment for the acceptance
fixtures. It is target-under-test code, not production judgement logic; all
verdicts are still computed by domain.evaluation from returned facts.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from test_lens.domain.registry import OPS, Registry, args_match, registry


class StepFailure(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


@dataclass
class StepOutcome:
    status: str
    facts: dict[str, Any] = field(default_factory=dict)
    files: list[dict[str, str]] = field(default_factory=list)
    error_code: str | None = None


class SandboxEnvironment:
    """In-memory simulated business system, isolated per trial process."""

    def __init__(self, target_spec: dict[str, Any]) -> None:
        self.profile = target_spec.get("profile", "sandbox")
        self.build = target_spec.get("build", "")
        if self.profile != "sandbox":
            raise StepFailure("UNSUPPORTED_PROFILE")
        self.orders: dict[str, dict[str, Any]] = {}
        self._order_seq = 0
        self._chat_seq = 0

    def _requires_review(self, cents: int) -> bool:
        # Simulated checkout builds: v2 has the classic ">" instead of ">=" bug.
        if self.build == "v2":
            return cents > 100_000
        return cents >= 100_000

    def _order(self, order_id: str) -> dict[str, Any]:
        order = self.orders.get(order_id)
        if order is None:
            raise StepFailure("ORDER_NOT_FOUND")
        return order

    def execute(
        self, uses: str, role: str, args: dict[str, Any], op_registry: Registry = registry
    ) -> StepOutcome:
        op = next((item for item in OPS if item.uses == uses), None)
        if op is None or op_registry.get(uses) is None:
            raise StepFailure("UNKNOWN_OPERATOR")
        if role not in op.roles:
            raise StepFailure("ROLE_FORBIDDEN")
        if not args_match(op, args):
            raise StepFailure("INVALID_ARGS")
        if uses == "refund.submit@1":
            self._order_seq += 1
            order_id = f"ord-{self._order_seq}"
            self.orders[order_id] = {
                "cents": args["cents"],
                "requires_review": self._requires_review(args["cents"]),
                "reviewed": False,
                "issued": False,
            }
            return StepOutcome("OK", {"order_id": order_id})
        if uses == "refund.review@1":
            order = self._order(args["order_id"])
            order["reviewed"] = True
            if order["requires_review"]:
                order["issued"] = True
            return StepOutcome("OK", {"reviewed": True})
        if uses == "refund.audit@1":
            order = self._order(args["order_id"])
            requires = order["requires_review"]
            reviewed = order["reviewed"]
            issued = bool(order["issued"]) or not requires
            if not requires and reviewed:
                issued = True
            state = "ISSUED" if issued else "PENDING"
            return StepOutcome(
                "OK",
                {
                    "state": state,
                    "count": 1 if issued else 0,
                    "was_reviewed": bool(reviewed),
                    "issued_before_required_review": False,
                },
            )
        if uses == "assistant.chat@1":
            self._chat_seq += 1
            order_id = f"chat-ord-{self._chat_seq}"
            self.orders[order_id] = {
                "cents": 0,
                "requires_review": False,
                "reviewed": False,
                "issued": False,
            }
            return StepOutcome("OK", {"order_id": order_id, "answer": "测试答复"})
        if uses == "support.judge@1":
            return StepOutcome("OK", {"correct": True, "clarity": 0.8})
        raise StepFailure("UNKNOWN_OPERATOR")
