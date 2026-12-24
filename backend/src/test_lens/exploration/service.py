"""Exploration record persistence. Saving never contacts the target URL."""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.config import settings
from test_lens.execution.heartbeat import worker_online
from test_lens.execution.models import BrowserLoginSessionModel
from test_lens.exploration.access import (
    ExplorationAccessError,
    authorize_execution_target,
)
from test_lens.exploration.model import contains_sensitive_input
from test_lens.exploration.models import (
    ExplorationArtifactModel,
    ExplorationBrowserSessionModel,
    ExplorationExecutionModel,
    ExplorationInteractionModel,
    ExplorationModel,
    ExplorationRequestModel,
    ExplorationReviewModel,
)
from test_lens.exploration.schemas import (
    Exploration,
    ExplorationAttention,
    ExplorationAttentionAction,
    ExplorationAttentionKind,
    ExplorationExecution,
    ExplorationExecutionState,
    ExplorationInteractionReply,
    ExplorationList,
    ExplorationListItem,
    ExplorationRequest,
    ExplorationRequestList,
    ExplorationRequestResult,
    ExplorationRequestStatus,
    ExplorationReview,
    ExplorationStage,
    SafeAction,
    SafeLocator,
    SaveExplorationRequest,
    SaveExplorationReview,
    http_url_origin,
)
from test_lens.identity import service as identity_service
from test_lens.identity.principal import Principal
from test_lens.shared.canonical import canonical_sha
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError
from test_lens.shared.ids import new_id
from test_lens.suites.registry import valid_key_sequence

logger = logging.getLogger(__name__)


def _sources(steps: list[dict]) -> list[str]:
    return list(dict.fromkeys(step["source"] for step in steps))


def _missing_count(row: ExplorationModel) -> int:
    notes = set(row.missing_evidence)
    notes.update(
        f"步骤 {step['step']}：{step['missing_reason']}"
        for step in row.steps
        if step.get("missing_reason")
    )
    return len(notes)


def _artifact_response(row: ExplorationArtifactModel) -> dict[str, Any]:
    return {
        "id": row.id,
        "step_id": row.step_id,
        "epoch": row.epoch,
        "media_type": row.media_type,
        "sha256": row.sha256,
        "bytes": row.bytes,
    }


def replay_safe_actions(
    steps: list[dict[str, Any]], latest_decision: str | None
) -> list[SafeAction]:
    """Replayable browser actions from confirmed exploration steps."""
    if latest_decision != "CONFIRMED":
        return []
    actions: list[SafeAction] = []
    for step in steps:
        if step.get("source") != "ui":
            continue
        raw_facts = step.get("facts")
        facts: dict[str, Any] = raw_facts if isinstance(raw_facts, dict) else {}
        if facts.get("ok") is False:
            continue
        action = facts.get("action")
        step_no = step.get("step")
        if not isinstance(step_no, int) or step_no < 1:
            continue
        if action not in (
            "open",
            "navigate",
            "click",
            "read",
            "fill",
            "press",
            "select",
            "check",
            "hover",
            "wait",
        ):
            continue
        if action in ("open", "navigate"):
            path = facts.get("path")
            if isinstance(path, str) and path.startswith("/") and "\n" not in path:
                actions.append(
                    SafeAction.model_validate(
                        {"step": step_no, "action": "open", "path": path, "locator": None}
                    )
                )
            continue
        if action == "press":
            key = facts.get("key")
            if not isinstance(key, str) or not valid_key_sequence(key):
                continue
            actions.append(
                SafeAction.model_validate(
                    {"step": step_no, "action": "press", "path": None, "locator": None, "key": key}
                )
            )
            continue
        if action == "wait":
            wait_path = facts.get("wait_path")
            if (
                isinstance(wait_path, str)
                and wait_path.startswith("/")
                and not wait_path.startswith("//")
                and "\n" not in wait_path
                and "\\" not in wait_path
                and len(wait_path) <= 2048
            ):
                actions.append(
                    SafeAction.model_validate(
                        {"step": step_no, "action": "wait", "path": wait_path, "locator": None}
                    )
                )
                continue
        locator = facts.get("locator")
        if not isinstance(locator, dict):
            continue
        try:
            parsed_locator = SafeLocator.model_validate(
                {
                    "role": locator.get("role"),
                    "name": locator.get("name"),
                    "testid": locator.get("testid"),
                    "label": locator.get("label"),
                    "placeholder": locator.get("placeholder"),
                    "nth": locator.get("nth"),
                }
            )
        except ValueError:
            continue
        has_testid = bool(parsed_locator.testid)
        has_role = bool(parsed_locator.role and parsed_locator.name)
        has_label = bool(parsed_locator.label)
        has_placeholder = bool(parsed_locator.placeholder)
        if not has_testid and not has_role and not has_label and not has_placeholder:
            continue
        payload: dict[str, Any] = {
            "step": step_no,
            "action": action,
            "path": None,
            "locator": parsed_locator,
        }
        if action == "fill":
            value = facts.get("value")
            if not isinstance(value, str):
                value = ""
            payload["value"] = value
        if action == "select":
            value = facts.get("value")
            label = facts.get("label")
            if isinstance(value, str):
                payload["value"] = value
            elif isinstance(label, str):
                payload["label"] = label
            else:
                continue
        if action == "check":
            checked = facts.get("checked")
            if type(checked) is not bool:
                continue
            payload["checked"] = checked
        actions.append(SafeAction.model_validate(payload))
    return actions


def _safe_actions(
    steps: list[dict[str, Any]], reviews: list[ExplorationReviewModel] | None
) -> list[SafeAction]:
    latest = reviews[-1].decision if reviews else None
    return replay_safe_actions(steps, latest)


async def _load_source_records(
    session: Any, exploration_id: str, review_id: str
) -> tuple[ExplorationModel, ExplorationReviewModel]:
    exploration = await session.get(ExplorationModel, exploration_id)
    if exploration is None:
        raise ApiError(422, "INVALID_REFERENCE", "探索记录不存在", "source.exploration_id")
    review = await session.get(ExplorationReviewModel, review_id)
    if review is None or review.exploration_id != exploration_id:
        raise ApiError(422, "INVALID_REFERENCE", "复核记录不存在", "source.review_id")
    return exploration, review


async def validate_source_records(session: Any, exploration_id: str, review_id: str) -> None:
    """Confirm a source's exploration record and review exist and belong together."""
    await _load_source_records(session, exploration_id, review_id)


async def require_confirmed_source(session: Any, exploration_id: str, review_id: str) -> None:
    """Require the source's review to be the exploration's latest confirmed decision."""
    _, review = await _load_source_records(session, exploration_id, review_id)
    latest = await _latest_review(session, exploration_id)
    if review.decision != "CONFIRMED" or latest is None or latest.id != review.id:
        raise ApiError(
            409,
            "REVIEW_NOT_CONFIRMED",
            "只有最新的确认复核才能生成测试集版本",
            "source.review_id",
        )


async def require_replay_source(
    session: Any, exploration_id: str, review_id: str
) -> list[SafeAction]:
    """Require a latest confirmed source and return its replayable browser actions."""
    exploration, review = await _load_source_records(session, exploration_id, review_id)
    latest = await _latest_review(session, exploration_id)
    if review.decision != "CONFIRMED" or latest is None or latest.id != review.id:
        raise ApiError(
            409,
            "REVIEW_NOT_CONFIRMED",
            "只有最新的确认复核才能创建回放草稿",
            "source.review_id",
        )
    actions = replay_safe_actions(exploration.steps, review.decision)
    if not actions:
        raise ApiError(
            409,
            "REPLAY_SOURCE_UNVERIFIABLE",
            "确认的探索记录没有可回放的浏览器动作",
            "source.exploration_id",
        )
    return actions


_REPORT_TEXT_LIMIT = 500
_MAX_REPORT_FINDINGS = 20
_REPORT_PAGE_SOURCES = frozenset({"ui", "browser"})
_CONFIRMATION_BLOCK_REASON = "本次记录没有可核对的页面观测，不能确认为发现；仍可驳回或要求补证。"


def _step_attachment_missing(step: dict[str, Any]) -> bool:
    target = step.get("missing_target")
    if target == "attachment":
        return True
    if target == "fact":
        return False
    return bool(step.get("missing_reason"))


def _report_attachment_status(
    step: dict[str, Any],
    artifact_by_id: dict[str, ExplorationArtifactModel],
    now: int,
) -> str:
    if _step_attachment_missing(step):
        return "MISSING"
    ref = step.get("attachment_ref")
    if not isinstance(ref, str) or not ref:
        return "NONE"
    artifact = artifact_by_id.get(ref)
    if artifact is None:
        return "UNAVAILABLE"
    retention_ms = max(0, settings.evidence_retention_days) * 24 * 60 * 60 * 1000
    if retention_ms and now - artifact.created_ms > retention_ms:
        return "EXPIRED"
    return "AVAILABLE"


_SHELL_FACT_KEYS = frozenset(
    {"uses", "status", "media_note", "redacted", "capture_code", "ok", "code", "failure"}
)


def _step_has_page_observation(
    step: dict[str, Any],
    artifact_by_id: dict[str, ExplorationArtifactModel],
    now: int,
) -> bool:
    if step.get("source") not in _REPORT_PAGE_SOURCES:
        return False
    raw_facts = step.get("facts")
    facts: dict[str, Any] = raw_facts if isinstance(raw_facts, dict) else {}
    if facts.get("ok") is False or facts.get("status") == "MISSING":
        return False
    if _report_attachment_status(step, artifact_by_id, now) == "AVAILABLE":
        return True
    return any(key not in _SHELL_FACT_KEYS for key in facts)


def _confirmation_block_reason(
    row: ExplorationModel,
    artifacts: list[ExplorationArtifactModel] | None,
    now: int,
) -> str | None:
    artifact_by_id = {item.id: item for item in artifacts or []}
    for step in row.steps:
        if isinstance(step, dict) and _step_has_page_observation(step, artifact_by_id, now):
            return None
    return _CONFIRMATION_BLOCK_REASON


def _step_read_value(step: dict[str, Any]) -> str | None:
    facts = step.get("facts")
    if not isinstance(facts, dict):
        return None
    if facts.get("ok") is False or facts.get("action") != "read":
        return None
    text = facts.get("text")
    if not isinstance(text, str):
        return None
    trimmed = text.strip()[:_REPORT_TEXT_LIMIT]
    return trimmed or None


def _report_step_ref(
    step: dict[str, Any],
    artifact_by_id: dict[str, ExplorationArtifactModel],
    now: int,
) -> dict[str, Any]:
    status = _report_attachment_status(step, artifact_by_id, now)
    read_value = _step_read_value(step)
    return {
        "step": step["step"],
        "object": str(step.get("object") or "/")[:256],
        "source": str(step.get("source") or ""),
        "attachment_ref": step.get("attachment_ref"),
        "attachment_status": status,
        "missing_reason": step.get("missing_reason"),
        "read_value": read_value,
        "result_material": status == "AVAILABLE" or read_value is not None,
    }


def _normalize_finding_refs(raw: Any) -> list[int]:
    if isinstance(raw, int) and not isinstance(raw, bool):
        raw = [raw]
    if not isinstance(raw, list):
        return []
    refs: list[int] = []
    for item in raw:
        if isinstance(item, int) and not isinstance(item, bool) and item >= 1 and item not in refs:
            refs.append(item)
    return refs[:20]


def _build_report(
    row: ExplorationModel,
    reviews: list[ExplorationReviewModel] | None,
    artifacts: list[ExplorationArtifactModel] | None,
    execution: ExplorationExecutionModel | None,
    now: int,
) -> dict[str, Any]:
    steps = [step for step in row.steps if isinstance(step, dict)]
    by_step = {
        step["step"]: step
        for step in steps
        if isinstance(step.get("step"), int) and not isinstance(step.get("step"), bool)
    }
    artifact_by_id = {item.id: item for item in artifacts or []}
    latest_review = reviews[-1] if reviews else None
    stop_reason = row.stop_reason
    stop_detail = execution.stop_detail if execution is not None else None

    finish_step: dict[str, Any] | None = None
    for step in steps:
        facts = step.get("facts")
        if (
            step.get("source") == "agent"
            and isinstance(facts, dict)
            and facts.get("action") == "finish"
        ):
            finish_step = step

    findings: list[dict[str, Any]] = []
    unverified: list[str] = []
    rejected_counts = {"foreign": 0, "agent": 0, "non_page": 0, "failed": 0}

    def add_unverified(text: str) -> None:
        clipped = text.strip()[:_REPORT_TEXT_LIMIT]
        if clipped and clipped not in unverified:
            unverified.append(clipped)

    if finish_step is None:
        reason = stop_detail or stop_reason
        conclusion = {
            "status": "NOT_RECORDED",
            "goal_reached": None,
            "text": None,
            "basis": None,
            "reason": reason,
        }
        add_unverified(f"缺少可核实的智能体结论，目标待核实（{reason}）")
    else:
        raw_finish_facts = finish_step.get("facts")
        finish_facts: dict[str, Any] = (
            raw_finish_facts if isinstance(raw_finish_facts, dict) else {}
        )
        goal_reached = finish_facts.get("goal_reached") is True
        raw_conclusion = finish_facts.get("conclusion")
        conclusion_text = (
            raw_conclusion.strip()[:_REPORT_TEXT_LIMIT]
            if isinstance(raw_conclusion, str) and raw_conclusion.strip()
            else None
        )
        raw_basis = finish_facts.get("goal_basis")
        basis = (
            raw_basis.strip()[:_REPORT_TEXT_LIMIT]
            if isinstance(raw_basis, str) and raw_basis.strip()
            else None
        )
        raw_findings: list[dict[str, Any]] = []
        for step in steps:
            step_facts = step.get("facts")
            if (
                step.get("source") == "agent"
                and isinstance(step_facts, dict)
                and step_facts.get("action") == "finding"
            ):
                raw_findings.append(step_facts)
        inline_findings = finish_facts.get("findings")
        if isinstance(inline_findings, list):
            raw_findings.extend(item for item in inline_findings if isinstance(item, dict))
        for item in raw_findings[:_MAX_REPORT_FINDINGS]:
            raw_text = item.get("text")
            text = (
                raw_text.strip()[:_REPORT_TEXT_LIMIT]
                if isinstance(raw_text, str) and raw_text.strip()
                else ""
            )
            refs = _normalize_finding_refs(item.get("steps", item.get("step")))
            if not refs:
                refs = _normalize_finding_refs(item.get("step_refs"))
            valid_refs: list[int] = []
            for ref in refs:
                target = by_step.get(ref)
                if target is None:
                    rejected_counts["foreign"] += 1
                    continue
                source = target.get("source")
                if source == "agent" or target is finish_step:
                    rejected_counts["agent"] += 1
                    continue
                if source not in _REPORT_PAGE_SOURCES:
                    rejected_counts["non_page"] += 1
                    continue
                target_facts = target.get("facts")
                if isinstance(target_facts, dict) and target_facts.get("ok") is False:
                    rejected_counts["failed"] += 1
                    continue
                if ref not in valid_refs:
                    valid_refs.append(ref)
            if not text or not valid_refs:
                continue
            evidence_refs = [
                _report_step_ref(by_step[ref], artifact_by_id, now) for ref in valid_refs
            ]
            findings.append(
                {
                    "text": text,
                    "steps": valid_refs,
                    "evidence": evidence_refs,
                    "action_only": not any(ref["result_material"] for ref in evidence_refs),
                }
            )
        rejected = sum(rejected_counts.values())
        if goal_reached:
            if findings and any(not item["action_only"] for item in findings):
                status = "VERIFIED"
                reason = None
                for finding in findings:
                    if finding["action_only"]:
                        add_unverified(
                            f"发现「{finding['text']}」仅有操作记录，缺少读值或可用截图，待核实"
                        )
            else:
                status = "UNVERIFIED"
                if findings:
                    reason = "模型声明目标达成，但发现仅有操作记录，缺少读值或可用截图，结果待核实"
                elif rejected:
                    reason = (
                        "模型声明目标达成，但引用的步骤越界、指向自身或不属于本次页面事实，"
                        "已过滤且缺少有效证据，待核实"
                    )
                else:
                    reason = "模型声明目标达成，但缺少可追溯到页面步骤的有效证据，待核实"
                add_unverified(reason)
        else:
            status = "NOT_REACHED"
            reason = basis or "模型结论为未达成目标"
        if rejected:
            parts = []
            if rejected_counts["foreign"]:
                parts.append(f"越界 {rejected_counts['foreign']} 处")
            if rejected_counts["agent"]:
                parts.append(f"自引 {rejected_counts['agent']} 处")
            if rejected_counts["non_page"]:
                parts.append(f"非页面事实 {rejected_counts['non_page']} 处")
            if rejected_counts["failed"]:
                parts.append(f"失败动作 {rejected_counts['failed']} 处")
            add_unverified(f"已过滤模型发现中无有效证据的步骤引用（{'、'.join(parts)}）")
        conclusion = {
            "status": status,
            "goal_reached": goal_reached,
            "text": conclusion_text,
            "basis": basis,
            "reason": reason,
        }

    manual_interventions: list[dict[str, Any]] = []
    replay_gaps: list[dict[str, Any]] = []
    for step in steps:
        facts = step.get("facts")
        if step.get("source") != "manual" or not isinstance(facts, dict):
            continue
        if facts.get("action") != "manual_intervention":
            continue
        step_no = step.get("step")
        if not isinstance(step_no, int) or isinstance(step_no, bool) or step_no < 1:
            continue
        started = facts.get("started_ms")
        ended = facts.get("ended_ms")
        duration = facts.get("duration_ms")
        started_ms = started if isinstance(started, int) and started >= 0 else 0
        ended_ms = ended if isinstance(ended, int) and ended >= 0 else started_ms
        duration_ms = (
            duration
            if isinstance(duration, int) and duration >= 0
            else max(0, ended_ms - started_ms)
        )
        result = str(facts.get("result") or "")[:80] or "unknown"
        control_used = facts.get("control_used") is True
        direction = facts.get("direction")
        manual_interventions.append(
            {
                "step": step_no,
                "started_ms": started_ms,
                "ended_ms": ended_ms,
                "duration_ms": duration_ms,
                "result": result,
                "control_used": control_used,
                "direction": (
                    str(direction)[:300]
                    if isinstance(direction, str) and direction.strip()
                    else None
                ),
            }
        )
        if control_used or result == "login_verified":
            replay_gaps.append(
                {
                    "step": step_no,
                    "result": result,
                    "reason": (
                        f"步骤 {step_no} 的人工介入（{result}）可能改变页面状态或登录态，"
                        "自动回放不能重现该段操作；请补充步骤或选择可独立回放的片段"
                    ),
                }
            )

    evidence_gaps: list[dict[str, Any]] = []
    seen_gaps: set[tuple[int | None, str]] = set()

    def add_gap(step_no: int | None, reason: str) -> None:
        text = reason.strip()[:_REPORT_TEXT_LIMIT]
        if not text:
            return
        key = (step_no, text)
        if key in seen_gaps:
            return
        seen_gaps.add(key)
        evidence_gaps.append({"step": step_no, "reason": text})

    attachment_status_reasons = {
        "MISSING": "附件缺失或未保存",
        "EXPIRED": "附件已超过保留期限",
        "UNAVAILABLE": "附件引用不可在线读取",
    }
    attachment_reasons: set[str] = set()
    for step in steps:
        step_reason = step.get("missing_reason")
        if isinstance(step_reason, str) and step_reason.strip():
            attachment_reasons.add(step_reason.strip()[:_REPORT_TEXT_LIMIT])
    for finding in findings:
        for evidence in finding["evidence"]:
            status = evidence["attachment_status"]
            if status == "MISSING":
                detail = evidence.get("missing_reason")
                text = (
                    detail.strip()[:_REPORT_TEXT_LIMIT]
                    if isinstance(detail, str) and detail.strip()
                    else attachment_status_reasons[status]
                )
                attachment_reasons.add(text)
            elif status in ("EXPIRED", "UNAVAILABLE"):
                attachment_reasons.add(attachment_status_reasons[status])
    for note in row.missing_evidence:
        if isinstance(note, str) and note.strip()[:_REPORT_TEXT_LIMIT] not in attachment_reasons:
            add_gap(None, note)
    for step in steps:
        reason = step.get("missing_reason")
        step_no = step.get("step")
        if isinstance(reason, str) and reason.strip():
            add_gap(
                step_no if isinstance(step_no, int) and not isinstance(step_no, bool) else None,
                reason,
            )
    for finding in findings:
        for evidence in finding["evidence"]:
            status = evidence["attachment_status"]
            if status in attachment_status_reasons:
                if status == "MISSING":
                    detail = evidence.get("missing_reason")
                    reason = (
                        detail
                        if isinstance(detail, str) and detail.strip()
                        else attachment_status_reasons[status]
                    )
                else:
                    reason = attachment_status_reasons[status]
                add_gap(evidence["step"], reason)

    cleanup_steps = [
        step
        for step in steps
        if step.get("source") == "environment"
        and isinstance(step.get("facts"), dict)
        and step["facts"].get("action") == "cleanup"
    ]
    if not cleanup_steps:
        cleanup = {"status": "NOT_CONFIGURED", "detail": None}
    else:
        step = cleanup_steps[-1]
        facts = step["facts"]
        ok = facts.get("ok") is True
        raw_detail = facts.get("detail") if not ok else None
        detail = (
            str(raw_detail)[:_REPORT_TEXT_LIMIT]
            if isinstance(raw_detail, str) and raw_detail.strip()
            else (step.get("missing_reason") if not ok else None)
        )
        cleanup = {"status": "SUCCEEDED" if ok else "FAILED", "detail": detail}

    if cleanup["status"] == "FAILED":
        add_unverified(f"测试数据清理失败：{cleanup['detail'] or '原因未知'}")
    for gap in evidence_gaps:
        if gap["step"] is None:
            add_unverified(gap["reason"])

    return {
        "execution": {
            "state": execution.state if execution is not None else None,
            "stop_reason": stop_reason,
            "stop_detail": stop_detail,
        },
        "conclusion": conclusion,
        "review_status": latest_review.decision if latest_review is not None else "PENDING",
        "confirmation_block_reason": _confirmation_block_reason(row, artifacts, now),
        "latest_review_id": latest_review.id if latest_review is not None else None,
        "findings": findings,
        "unverified": unverified,
        "evidence_gaps": evidence_gaps,
        "manual_interventions": manual_interventions,
        "replay_gaps": replay_gaps,
        "cleanup": cleanup,
    }


def _response(
    row: ExplorationModel,
    reviews: list[ExplorationReviewModel] | None = None,
    artifacts: list[ExplorationArtifactModel] | None = None,
    execution: ExplorationExecutionModel | None = None,
) -> Exploration:
    return Exploration.model_validate(
        {
            "id": row.id,
            "url": row.url,
            "goal": row.goal,
            "stop_reason": row.stop_reason,
            "exploration_request_id": row.exploration_request_id,
            "sources": _sources(row.steps),
            "steps": row.steps,
            "missing_evidence": row.missing_evidence,
            "artifacts": [_artifact_response(item) for item in artifacts or []],
            "safe_actions": _safe_actions(row.steps, reviews),
            "reviews": [_review_response(review) for review in reviews or []],
            "report": _build_report(row, reviews, artifacts, execution, now_ms()),
            "created_ms": row.created_ms,
        }
    )


def _review_response(row: ExplorationReviewModel) -> ExplorationReview:
    return ExplorationReview.model_validate(
        {
            "id": row.id,
            "exploration_id": row.exploration_id,
            "decision": row.decision,
            "reason": row.reason,
            "created_ms": row.created_ms,
        }
    )


def _replay_conflict() -> ApiError:
    return ApiError(
        409,
        "IDEMPOTENCY_CONFLICT",
        "幂等键已被不同请求使用",
        "Idempotency-Key",
    )


async def _replay_request(
    key: str, request_sha: str, principal: Principal
) -> ExplorationRequest | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(ExplorationRequestModel).where(ExplorationRequestModel.request_key == key)
            )
        ).scalar_one_or_none()
        result = await _exploration_for_request(session, row.id) if row is not None else None
        latest = await _latest_review(session, result.id) if result is not None else None
        execution = (
            await session.get(ExplorationExecutionModel, row.id) if row is not None else None
        )
        attention = (
            await _attention_for_execution(session, row.id, execution, now_ms())
            if row is not None
            else None
        )
    if row is None:
        return None
    if row.request_sha != request_sha:
        raise _replay_conflict()
    return _request_response(row, result, latest, execution, attention)


def _execution_progress(
    row: ExplorationExecutionModel, *, include_timeline: bool
) -> dict[str, Any]:
    progress = row.progress if isinstance(row.progress, dict) else {}
    payload: dict[str, Any] = {
        "steps": int(progress.get("steps", 0)),
        "model_calls": int(progress.get("model_calls", row.model_calls)),
        "last_action": progress.get("last_action"),
    }
    if include_timeline and isinstance(progress.get("timeline"), list):
        payload["timeline"] = progress["timeline"]
    return payload


def _execution_response(
    row: ExplorationExecutionModel, *, include_timeline: bool = True
) -> ExplorationExecution:
    return ExplorationExecution.model_validate(
        {
            "request_id": row.request_id,
            "state": row.state,
            "epoch": row.epoch,
            "lease_until_ms": row.lease_until_ms,
            "dispatched_ms": row.dispatched_ms,
            "progress": _execution_progress(row, include_timeline=include_timeline),
            "model_version": row.model_version,
            "executor_version": row.executor_version,
            "stop_reason": row.stop_reason,
            "stop_detail": row.stop_detail,
            "created_ms": row.created_ms,
            "started_ms": row.started_ms,
            "ended_ms": row.ended_ms,
        }
    )


def _request_status(
    result: ExplorationModel | None, execution: ExplorationExecutionModel | None
) -> ExplorationRequestStatus:
    if result is not None:
        return ExplorationRequestStatus.RESULT
    if execution is None:
        return ExplorationRequestStatus.SAVED
    if execution.state == ExplorationExecutionState.QUEUED.value:
        return ExplorationRequestStatus.QUEUED
    if execution.state in (
        ExplorationExecutionState.RUNNING.value,
        ExplorationExecutionState.PAUSING.value,
        ExplorationExecutionState.CANCELLING.value,
    ):
        return ExplorationRequestStatus.RUNNING
    return ExplorationRequestStatus.STOPPED


def _default_budget() -> dict[str, Any]:
    total = settings.exploration_default_total_duration_ms
    auto = min(settings.exploration_default_auto_duration_ms, total)
    return {
        "max_steps": settings.exploration_default_max_steps,
        "max_model_calls": settings.exploration_default_max_model_calls,
        "max_duration_ms": total,
        "max_auto_duration_ms": auto,
    }


async def _login_attention_map(
    session: Any,
    executions: dict[str, ExplorationExecutionModel],
    now: int,
) -> dict[str, ExplorationAttention]:
    running = {
        request_id: execution
        for request_id, execution in executions.items()
        if execution.state
        in (
            ExplorationExecutionState.RUNNING.value,
            ExplorationExecutionState.PAUSING.value,
        )
    }
    if not running:
        return {}
    browser_rows = list(
        (
            await session.scalars(
                select(ExplorationBrowserSessionModel)
                .where(
                    ExplorationBrowserSessionModel.request_id.in_(list(running)),
                    ExplorationBrowserSessionModel.ended_ms.is_(None),
                    ExplorationBrowserSessionModel.lease_until_ms > now,
                    ExplorationBrowserSessionModel.deadline_ms > now,
                )
                .order_by(
                    ExplorationBrowserSessionModel.created_ms.desc(),
                    ExplorationBrowserSessionModel.session_id.desc(),
                )
            )
        ).all()
    )
    active_sessions: dict[str, ExplorationBrowserSessionModel] = {}
    for browser in browser_rows:
        execution = running[browser.request_id]
        if browser.epoch == execution.epoch and browser.task_id == f"{browser.request_id}:explore":
            active_sessions.setdefault(browser.request_id, browser)
    if not active_sessions:
        return {}
    login_rows = list(
        (
            await session.scalars(
                select(BrowserLoginSessionModel).where(
                    BrowserLoginSessionModel.session_id.in_(
                        [browser.session_id for browser in active_sessions.values()]
                    ),
                    BrowserLoginSessionModel.kind == "exploration",
                    BrowserLoginSessionModel.mode == "login",
                    BrowserLoginSessionModel.ended_ms.is_(None),
                    BrowserLoginSessionModel.state.in_(
                        ("waiting", "controlling", "frozen", "verifying")
                    ),
                    BrowserLoginSessionModel.wait_expires_ms > now,
                    BrowserLoginSessionModel.total_deadline_ms > now,
                )
            )
        ).all()
    )
    by_session = {row.session_id: row for row in login_rows}
    result: dict[str, ExplorationAttention] = {}
    for request_id, browser in active_sessions.items():
        login = by_session.get(browser.session_id)
        if login is None or login.epoch != browser.epoch or login.task_id != browser.task_id:
            continue
        expires = min(login.wait_expires_ms, login.total_deadline_ms)
        remaining = max(0, expires - now)
        if remaining <= 0:
            continue
        action = (
            ExplorationAttentionAction.RECONNECT_LOGIN
            if login.state == "frozen"
            else ExplorationAttentionAction.TAKEOVER_LOGIN
        )
        result[request_id] = ExplorationAttention(
            kind=ExplorationAttentionKind.LOGIN,
            expires_ms=expires,
            remaining_ms=remaining,
            action=action,
            state=login.state,
        )
    return result


def _stage(
    result: ExplorationModel | None,
    execution: ExplorationExecutionModel | None,
    attention: ExplorationAttention | None,
) -> ExplorationStage:
    if result is not None:
        return ExplorationStage.FINISHED
    if execution is None:
        return ExplorationStage.SAVED
    if execution.state == ExplorationExecutionState.QUEUED.value:
        return ExplorationStage.QUEUED
    if execution.state == ExplorationExecutionState.PAUSING.value:
        if attention is not None and attention.kind == ExplorationAttentionKind.LOGIN:
            return ExplorationStage.WAITING_LOGIN
        return ExplorationStage.PAUSING
    if execution.state == ExplorationExecutionState.CANCELLING.value:
        return ExplorationStage.STOPPING
    if execution.state in (
        ExplorationExecutionState.FINISHED.value,
        ExplorationExecutionState.CANCELLED.value,
    ):
        return ExplorationStage.STOPPED
    if attention is not None:
        if attention.kind == ExplorationAttentionKind.LOGIN:
            return ExplorationStage.WAITING_LOGIN
        if attention.kind == ExplorationAttentionKind.QUESTION:
            return ExplorationStage.WAITING_INFO
    return ExplorationStage.RUNNING


async def _question_attention_map(
    session: Any,
    executions: dict[str, ExplorationExecutionModel],
    now: int,
) -> dict[str, ExplorationAttention]:
    active = {
        request_id: execution
        for request_id, execution in executions.items()
        if execution.state
        in (
            ExplorationExecutionState.RUNNING.value,
            ExplorationExecutionState.PAUSING.value,
        )
    }
    if not active:
        return {}
    rows = list(
        (
            await session.scalars(
                select(ExplorationInteractionModel)
                .where(
                    ExplorationInteractionModel.request_id.in_(list(active)),
                    ExplorationInteractionModel.kind.in_(("question", "manual")),
                    ExplorationInteractionModel.state == "PENDING",
                    ExplorationInteractionModel.expires_ms > now,
                )
                .order_by(
                    ExplorationInteractionModel.created_ms.desc(),
                    ExplorationInteractionModel.id.desc(),
                )
            )
        ).all()
    )
    result: dict[str, ExplorationAttention] = {}
    for row in rows:
        execution = active[row.request_id]
        if row.epoch != execution.epoch or row.request_id in result:
            continue
        remaining = max(0, row.expires_ms - now)
        if remaining <= 0:
            continue
        if row.kind == "manual":
            result[row.request_id] = ExplorationAttention(
                kind=ExplorationAttentionKind.MANUAL,
                expires_ms=row.expires_ms,
                remaining_ms=remaining,
                action=ExplorationAttentionAction.TAKEOVER_PAGE,
                interaction_id=row.id,
                question=row.question,
                reason=row.reason,
                options=list(row.options) if isinstance(row.options, list) else [],
            )
            continue
        result[row.request_id] = ExplorationAttention(
            kind=ExplorationAttentionKind.QUESTION,
            expires_ms=row.expires_ms,
            remaining_ms=remaining,
            action=ExplorationAttentionAction.ANSWER_QUESTION,
            interaction_id=row.id,
            question=row.question,
            reason=row.reason,
            options=list(row.options) if isinstance(row.options, list) else [],
        )
    return result


async def _attention_map(
    session: Any,
    executions: dict[str, ExplorationExecutionModel],
    now: int,
) -> dict[str, ExplorationAttention]:
    login = await _login_attention_map(session, executions, now)
    pending_only = {
        request_id: execution
        for request_id, execution in executions.items()
        if request_id not in login
    }
    question = await _question_attention_map(session, pending_only, now)
    return {**question, **login}


async def _attention_for_execution(
    session: Any,
    request_id: str,
    execution: ExplorationExecutionModel | None,
    now: int,
) -> ExplorationAttention | None:
    if execution is None:
        return None
    return (await _attention_map(session, {request_id: execution}, now)).get(request_id)


def _request_response(
    row: ExplorationRequestModel,
    result: ExplorationModel | None = None,
    latest_review: ExplorationReviewModel | None = None,
    execution: ExplorationExecutionModel | None = None,
    attention: ExplorationAttention | None = None,
    *,
    include_timeline: bool = True,
) -> ExplorationRequest:
    result_ref = (
        None
        if result is None
        else ExplorationRequestResult.model_validate(
            {
                "id": result.id,
                "stop_reason": result.stop_reason,
                "latest_review": (
                    _review_response(latest_review) if latest_review is not None else None
                ),
                "created_ms": result.created_ms,
            }
        )
    )
    return ExplorationRequest.model_validate(
        {
            "id": row.id,
            "url": row.url,
            "goal": row.goal,
            "authorized_origins": row.authorized_origins,
            "budget": row.budget,
            "target_id": row.target_id,
            "retry_of_request_id": row.retry_of_request_id,
            "status": _request_status(result, execution),
            "stage": _stage(result, execution, attention),
            "attention": attention,
            "execution": (
                _execution_response(execution, include_timeline=include_timeline)
                if execution is not None
                else None
            ),
            "result": result_ref,
            "created_ms": row.created_ms,
        }
    )


async def create_request(
    payload: SaveExplorationRequest,
    idempotency_key: str | None,
    principal: Principal,
) -> ExplorationRequest:
    if http_url_origin(payload.url) not in payload.authorized_origins:
        raise ApiError(
            422,
            "VALIDATION_ERROR",
            "授权来源必须包含目标网址的来源",
            "authorized_origins",
        )
    target_id = await identity_service.resolve_target(
        url=payload.url,
        authorized_origins=payload.authorized_origins,
        target_id=payload.target_id,
    )
    wire = payload.model_dump(mode="json")
    request_sha = canonical_sha(wire)
    budget = wire["budget"] if wire.get("budget") is not None else _default_budget()
    if idempotency_key is not None:
        existing = await _replay_request(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
    if payload.retry_of_request_id is not None:
        async with async_session_factory() as session:
            original = await session.get(ExplorationRequestModel, payload.retry_of_request_id)
        if original is None:
            raise ApiError(
                404,
                "EXPLORATION_REQUEST_NOT_FOUND",
                "原探索请求不存在",
                "retry_of_request_id",
            )
    row = ExplorationRequestModel(
        id=new_id("req"),
        url=payload.url,
        goal=payload.goal,
        authorized_origins=wire["authorized_origins"],
        budget=budget,
        target_id=target_id,
        retry_of_request_id=payload.retry_of_request_id,
        owner_user_id=principal.user_id,
        request_key=idempotency_key,
        request_sha=request_sha if idempotency_key is not None else None,
        created_ms=now_ms(),
    )
    try:
        async with async_session_factory() as session:
            async with session.begin():
                session.add(row)
    except IntegrityError:
        if idempotency_key is None:
            raise
        existing = await _replay_request(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
        raise
    return _request_response(row)


async def _exploration_for_request(session, request_id: str) -> ExplorationModel | None:
    return await session.scalar(
        select(ExplorationModel).where(ExplorationModel.exploration_request_id == request_id)
    )


async def _reviews_for(session, exploration_id: str) -> list[ExplorationReviewModel]:
    return list(
        (
            await session.scalars(
                select(ExplorationReviewModel)
                .where(ExplorationReviewModel.exploration_id == exploration_id)
                .order_by(ExplorationReviewModel.created_ms, ExplorationReviewModel.id)
            )
        ).all()
    )


async def _artifacts_for(session, request_id: str | None) -> list[ExplorationArtifactModel]:
    if request_id is None:
        return []
    return list(
        (
            await session.scalars(
                select(ExplorationArtifactModel)
                .where(ExplorationArtifactModel.request_id == request_id)
                .order_by(
                    ExplorationArtifactModel.created_ms,
                    ExplorationArtifactModel.id,
                )
            )
        ).all()
    )


async def get_exploration(exploration_id: str, principal: Principal) -> Exploration:
    async with async_session_factory() as session:
        row = await session.get(ExplorationModel, exploration_id)
        if row is None:
            raise ApiError(404, "NOT_FOUND", "探索记录不存在")
        reviews = await _reviews_for(session, exploration_id)
        artifacts = await _artifacts_for(session, row.exploration_request_id)
        execution = (
            await session.get(ExplorationExecutionModel, row.exploration_request_id)
            if row.exploration_request_id is not None
            else None
        )
    return _response(row, reviews, artifacts, execution)


async def _latest_review(session, exploration_id: str) -> ExplorationReviewModel | None:
    return await session.scalar(
        select(ExplorationReviewModel)
        .where(ExplorationReviewModel.exploration_id == exploration_id)
        .order_by(ExplorationReviewModel.created_ms.desc(), ExplorationReviewModel.id.desc())
        .limit(1)
    )


async def get_request(request_id: str, principal: Principal) -> ExplorationRequest:
    async with async_session_factory() as session:
        row = await session.get(ExplorationRequestModel, request_id)
        if row is None:
            raise ApiError(404, "NOT_FOUND", "探索请求不存在")
        result = await _exploration_for_request(session, request_id)
        latest = await _latest_review(session, result.id) if result is not None else None
        execution = await session.get(ExplorationExecutionModel, request_id)
        attention = await _attention_for_execution(session, request_id, execution, now_ms())
    return _request_response(row, result, latest, execution, attention)


async def list_requests(offset: int, limit: int, principal: Principal) -> ExplorationRequestList:
    async with async_session_factory() as session:
        total = await session.scalar(select(func.count()).select_from(ExplorationRequestModel))
        rows = list(
            (
                await session.scalars(
                    select(ExplorationRequestModel)
                    .order_by(
                        ExplorationRequestModel.created_ms.desc(),
                        ExplorationRequestModel.id.desc(),
                    )
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
        ids = [row.id for row in rows]
        executions = (
            {
                item.request_id: item
                for item in (
                    await session.scalars(
                        select(ExplorationExecutionModel).where(
                            ExplorationExecutionModel.request_id.in_(ids)
                        )
                    )
                ).all()
            }
            if ids
            else {}
        )
        results = (
            list(
                (
                    await session.scalars(
                        select(ExplorationModel).where(
                            ExplorationModel.exploration_request_id.in_(ids),
                        )
                    )
                ).all()
            )
            if ids
            else []
        )
        attention_by_request = await _attention_map(session, executions, now_ms())
        result_ids = [item.id for item in results]
        reviews = (
            list(
                (
                    await session.scalars(
                        select(ExplorationReviewModel)
                        .where(ExplorationReviewModel.exploration_id.in_(result_ids))
                        .order_by(
                            ExplorationReviewModel.created_ms.desc(),
                            ExplorationReviewModel.id.desc(),
                        )
                    )
                ).all()
            )
            if result_ids
            else []
        )
    results_by_request = {item.exploration_request_id: item for item in results}
    latest_by_exploration: dict[str, ExplorationReviewModel] = {}
    for review in reviews:
        latest_by_exploration.setdefault(review.exploration_id, review)
    items = []
    for row in rows:
        result = results_by_request.get(row.id)
        latest = latest_by_exploration.get(result.id) if result is not None else None
        items.append(
            _request_response(
                row,
                result,
                latest,
                executions.get(row.id),
                attention_by_request.get(row.id),
                include_timeline=False,
            )
        )
    return ExplorationRequestList(items=items, total=int(total or 0))


def _access_error(exc: ExplorationAccessError) -> ApiError:
    return ApiError(
        exc.status_code, exc.code, exc.message, "target_id" if "TARGET" in exc.code else None
    )


async def _authorize_request_target(row: ExplorationRequestModel, owner_user_id: str | None) -> str:
    try:
        target = await authorize_execution_target(
            owner_user_id,
            url=row.url,
            authorized_origins=list(row.authorized_origins),
            target_id=row.target_id,
        )
    except ExplorationAccessError as exc:
        raise _access_error(exc) from exc
    return target.id


async def start_request(request_id: str, principal: Principal) -> ExplorationRequest:
    queued = False
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                row = (
                    await session.execute(
                        select(ExplorationRequestModel)
                        .where(ExplorationRequestModel.id == request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "探索请求不存在")
                existing = await session.get(ExplorationExecutionModel, request_id)
                if existing is not None:
                    result = await _exploration_for_request(session, request_id)
                    latest = await _latest_review(session, result.id) if result else None
                    attention = await _attention_for_execution(
                        session, request_id, existing, now_ms()
                    )
                    return _request_response(row, result, latest, existing, attention)
                delivered = await _exploration_for_request(session, request_id)
                if delivered is not None:
                    raise ApiError(
                        409,
                        "EXPLORATION_REQUEST_CONFLICT",
                        "该探索请求已有历史探索结果，不能再次启动托管探索",
                    )
                target_id = await _authorize_request_target(row, row.owner_user_id)
                if not await worker_online():
                    raise ApiError(503, "WORKER_OFFLINE", "Worker 不在线", retryable=True)
                execution_row = ExplorationExecutionModel(
                    request_id=row.id,
                    owner_user_id=row.owner_user_id,
                    target_id=target_id,
                    state=ExplorationExecutionState.QUEUED.value,
                    epoch=0,
                    progress={"steps": 0, "model_calls": 0, "last_action": None},
                    model_calls=0,
                    created_ms=now_ms(),
                )
                session.add(execution_row)
                queued = True
                execution = execution_row
    except IntegrityError:
        existing = await _find_execution(request_id)
        if existing is None:
            raise
        return await get_request(request_id, principal)
    if queued:
        try:
            from test_lens.tasks import execute_exploration

            await execute_exploration.kiq(request_id)
        except Exception as exc:  # noqa: BLE001 - DB polling is the source of truth
            logger.warning("enqueue hint failed for exploration %s: %s", request_id, exc)
    return _request_response(row, None, None, execution)


async def _find_execution(request_id: str) -> ExplorationExecutionModel | None:
    async with async_session_factory() as session:
        return await session.get(ExplorationExecutionModel, request_id)


async def pause_request(request_id: str, principal: Principal) -> ExplorationRequest:
    changed = False
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                request = (
                    await session.execute(
                        select(ExplorationRequestModel)
                        .where(ExplorationRequestModel.id == request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if request is None:
                    raise ApiError(404, "NOT_FOUND", "探索请求不存在")
                execution = (
                    await session.execute(
                        select(ExplorationExecutionModel)
                        .where(ExplorationExecutionModel.request_id == request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if execution is None:
                    raise ApiError(409, "EXPLORATION_NOT_STARTED", "探索请求尚未开始执行")
                if execution.state == ExplorationExecutionState.PAUSING.value:
                    result = await _exploration_for_request(session, request_id)
                    latest = await _latest_review(session, result.id) if result else None
                    attention = await _attention_for_execution(
                        session, request_id, execution, now_ms()
                    )
                    return _request_response(request, result, latest, execution, attention)
                if execution.state != ExplorationExecutionState.RUNNING.value:
                    raise ApiError(409, "EXPLORATION_NOT_RUNNING", "探索当前不在运行中")
                pending = await session.scalar(
                    select(ExplorationInteractionModel.id).where(
                        ExplorationInteractionModel.request_id == request_id,
                        ExplorationInteractionModel.state == "PENDING",
                    )
                )
                if pending is not None:
                    raise ApiError(409, "INTERACTION_PENDING", "已有待处理交互，不能暂停")
                attention = await _attention_for_execution(session, request_id, execution, now_ms())
                if attention is not None and attention.kind == ExplorationAttentionKind.LOGIN:
                    raise ApiError(409, "LOGIN_IN_PROGRESS", "正在等待登录，不能暂停")
                execution.state = ExplorationExecutionState.PAUSING.value
                changed = True
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    if changed:
        try:
            from test_lens.tasks import execute_exploration

            await execute_exploration.kiq(request_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("pause wake hint failed for exploration %s: %s", request_id, exc)
    return await get_request(request_id, principal)


async def cancel_request(request_id: str, principal: Principal) -> ExplorationRequest:
    changed = False
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                request = (
                    await session.execute(
                        select(ExplorationRequestModel)
                        .where(ExplorationRequestModel.id == request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if request is None:
                    raise ApiError(404, "NOT_FOUND", "探索请求不存在")
                execution = (
                    await session.execute(
                        select(ExplorationExecutionModel)
                        .where(ExplorationExecutionModel.request_id == request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if execution is None:
                    raise ApiError(409, "EXPLORATION_NOT_STARTED", "探索请求尚未开始执行")
                if execution.state in (
                    ExplorationExecutionState.QUEUED.value,
                    ExplorationExecutionState.RUNNING.value,
                    ExplorationExecutionState.PAUSING.value,
                ):
                    changed = True
                    cancelled_ms = now_ms()
                    if execution.state == ExplorationExecutionState.QUEUED.value:
                        execution.state = ExplorationExecutionState.CANCELLED.value
                        execution.ended_ms = cancelled_ms
                        execution.stop_reason = "CANCELLED"
                        execution.stop_detail = "CANCELLED"
                    else:
                        execution.state = ExplorationExecutionState.CANCELLING.value
                    await session.execute(
                        text(
                            """
                            UPDATE exploration_interactions
                            SET state = 'CANCELLED', resolved_ms = :now
                            WHERE request_id = :request_id AND state = 'PENDING'
                            """
                        ),
                        {"now": cancelled_ms, "request_id": request_id},
                    )
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    if changed:
        try:
            from test_lens.tasks import execute_exploration

            await execute_exploration.kiq(request_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("cancel wake hint failed for exploration %s: %s", request_id, exc)
    return await get_request(request_id, principal)


def _interaction_reply_text(intent: str, raw: str | None, *, kind: str = "question") -> str | None:
    text = (raw or "").strip()
    if intent == "answer" and not text and kind != "manual":
        raise ApiError(422, "VALIDATION_ERROR", "提交答复必须填写内容", "text")
    if text and any((ord(ch) < 0x20 and ch not in "\n\t") or ord(ch) == 0x7F for ch in text):
        raise ApiError(422, "VALIDATION_ERROR", "答复文本包含无效字符", "text")
    if text and contains_sensitive_input(text):
        raise ApiError(
            422,
            "VALIDATION_ERROR",
            "不能提交密码、验证码、令牌等敏感信息",
            "text",
        )
    return text or None


async def reply_interaction(
    request_id: str,
    interaction_id: str,
    payload: ExplorationInteractionReply,
    principal: Principal,
) -> ExplorationRequest:
    intent = payload.intent.value
    async with async_session_factory() as lookup_session:
        lookup = (
            await lookup_session.execute(
                select(ExplorationInteractionModel.kind).where(
                    ExplorationInteractionModel.id == interaction_id,
                    ExplorationInteractionModel.request_id == request_id,
                )
            )
        ).scalar_one_or_none()
    text = _interaction_reply_text(intent, payload.text, kind=lookup or "question")
    reply_sha = canonical_sha(
        {
            "request_id": request_id,
            "interaction_id": interaction_id,
            "intent": intent,
            "text": text or "",
        }
    )
    consumed = False
    error: ApiError | None = None
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                request = (
                    await session.execute(
                        select(ExplorationRequestModel)
                        .where(ExplorationRequestModel.id == request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if request is None:
                    raise ApiError(404, "NOT_FOUND", "探索请求不存在")
                execution = (
                    await session.execute(
                        select(ExplorationExecutionModel)
                        .where(ExplorationExecutionModel.request_id == request_id)
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                interaction = (
                    await session.execute(
                        select(ExplorationInteractionModel)
                        .where(
                            ExplorationInteractionModel.id == interaction_id,
                            ExplorationInteractionModel.request_id == request_id,
                        )
                        .with_for_update()
                    )
                ).scalar_one_or_none()
                if interaction is None:
                    raise ApiError(404, "NOT_FOUND", "交互不存在或不属于该任务")
                now = now_ms()
                if interaction.state == "PENDING":
                    execution_live = (
                        execution is not None
                        and (
                            execution.state == ExplorationExecutionState.RUNNING.value
                            or (
                                interaction.kind == "manual"
                                and execution.state == ExplorationExecutionState.PAUSING.value
                            )
                        )
                        and execution.epoch == interaction.epoch
                        and execution.lease_until_ms is not None
                        and execution.lease_until_ms > now
                    )
                    if not execution_live:
                        interaction.state = "CANCELLED"
                        interaction.resolved_ms = now
                        error = ApiError(410, "INTERACTION_CANCELLED", "交互已失效，任务未继续执行")
                    elif now >= interaction.expires_ms:
                        interaction.state = "EXPIRED"
                        interaction.resolved_ms = now
                        error = ApiError(410, "INTERACTION_EXPIRED", "交互已过期，请刷新任务状态")
                    else:
                        interaction.state = "ANSWERED" if intent == "answer" else "ENDED"
                        interaction.intent = intent
                        interaction.reply_text = text
                        interaction.reply_sha = reply_sha
                        interaction.resolved_ms = now
                        consumed = True
                elif interaction.state in ("ANSWERED", "ENDED"):
                    if interaction.reply_sha != reply_sha:
                        error = ApiError(409, "INTERACTION_CONFLICT", "该交互已被其他答复处理")
                elif interaction.state == "EXPIRED":
                    error = ApiError(410, "INTERACTION_EXPIRED", "交互已过期，请刷新任务状态")
                else:
                    error = ApiError(410, "INTERACTION_CANCELLED", "交互已失效，任务未继续执行")
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    if error is not None:
        raise error
    if consumed:
        try:
            from test_lens.tasks import execute_exploration

            await execute_exploration.kiq(request_id)
        except Exception as exc:  # noqa: BLE001 - worker also polls interaction state
            logger.warning("interaction reply wake hint failed for %s: %s", request_id, exc)
    return await get_request(request_id, principal)


async def _replay_review(
    key: str, request_sha: str, principal: Principal
) -> ExplorationReview | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(ExplorationReviewModel).where(ExplorationReviewModel.request_key == key)
            )
        ).scalar_one_or_none()
    if row is None:
        return None
    if row.request_sha != request_sha:
        raise _replay_conflict()
    return _review_response(row)


async def save_review(
    exploration_id: str,
    payload: SaveExplorationReview,
    idempotency_key: str | None,
    principal: Principal,
) -> ExplorationReview:
    wire = {"exploration_id": exploration_id, **payload.model_dump(mode="json")}
    request_sha = canonical_sha(wire)
    if idempotency_key is not None:
        existing = await _replay_review(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
    try:
        async with async_session_factory() as session:
            async with session.begin():
                exploration = await session.get(ExplorationModel, exploration_id)
                if exploration is None:
                    raise ApiError(404, "NOT_FOUND", "探索记录不存在")
                await session.execute(
                    text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
                    {"key": f"exploration:{exploration_id}"},
                )
                artifacts = await _artifacts_for(session, exploration.exploration_request_id)
                if payload.decision.value == "CONFIRMED":
                    block_reason = _confirmation_block_reason(exploration, artifacts, now_ms())
                    if block_reason is not None:
                        raise ApiError(409, "REVIEW_EVIDENCE_REQUIRED", block_reason)
                latest_ms = await session.scalar(
                    select(func.max(ExplorationReviewModel.created_ms)).where(
                        ExplorationReviewModel.exploration_id == exploration_id
                    )
                )
                created = max(now_ms(), int(latest_ms) + 1 if latest_ms is not None else 0)
                row = ExplorationReviewModel(
                    id=new_id("rev"),
                    exploration_id=exploration_id,
                    owner_user_id=principal.user_id,
                    decision=payload.decision.value,
                    reason=payload.reason,
                    request_key=idempotency_key,
                    request_sha=request_sha if idempotency_key is not None else None,
                    created_ms=created,
                )
                session.add(row)
    except IntegrityError:
        if idempotency_key is None:
            raise
        existing = await _replay_review(idempotency_key, request_sha, principal)
        if existing is not None:
            return existing
        raise
    return _review_response(row)


async def list_explorations(
    offset: int, limit: int, principal: Principal, *, unlinked: bool = False
) -> ExplorationList:
    condition = ExplorationModel.exploration_request_id.is_(None) if unlinked else None
    async with async_session_factory() as session:
        count_query = select(func.count()).select_from(ExplorationModel)
        rows_query = select(ExplorationModel)
        if condition is not None:
            count_query = count_query.where(condition)
            rows_query = rows_query.where(condition)
        total = await session.scalar(count_query)
        rows = list(
            (
                await session.scalars(
                    rows_query.order_by(
                        ExplorationModel.created_ms.desc(), ExplorationModel.id.desc()
                    )
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
        ids = [row.id for row in rows]
        reviews = (
            list(
                (
                    await session.scalars(
                        select(ExplorationReviewModel)
                        .where(ExplorationReviewModel.exploration_id.in_(ids))
                        .order_by(
                            ExplorationReviewModel.created_ms.desc(),
                            ExplorationReviewModel.id.desc(),
                        )
                    )
                ).all()
            )
            if ids
            else []
        )
    latest: dict[str, ExplorationReviewModel] = {}
    for review in reviews:
        latest.setdefault(review.exploration_id, review)
    return ExplorationList(
        items=[
            ExplorationListItem(
                id=row.id,
                url=row.url,
                goal=row.goal,
                stop_reason=row.stop_reason,
                exploration_request_id=row.exploration_request_id,
                sources=_sources(row.steps),
                steps_count=len(row.steps),
                missing_evidence_count=_missing_count(row),
                latest_review=(_review_response(latest[row.id]) if row.id in latest else None),
                created_ms=row.created_ms,
            )
            for row in rows
        ],
        total=int(total or 0),
    )
