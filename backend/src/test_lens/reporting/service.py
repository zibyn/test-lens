"""Single-run report rendering, report records, baseline comparison and report reads."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens.evaluation import service as evaluation_service
from test_lens.evaluation.models import ObservationModel, SummaryModel
from test_lens.evaluation.results import counts
from test_lens.execution.models import ArtifactModel, RunModel, TrialModel
from test_lens.identity.principal import Principal
from test_lens.reporting.comparison import (
    build_rule_evidence,
    compare_conditions,
    compare_items,
    mismatch_message,
    reassess_evidence_item,
    regression_count,
)
from test_lens.reporting.gate import (
    GateInputs,
    decide,
    incomplete_trial_count,
    validate_policy_version,
)
from test_lens.reporting.models import ComparisonModel, ReportModel
from test_lens.reporting.reports import render_analysis, render_test
from test_lens.reporting.schemas import (
    CompareRequest,
    CompareResult,
    Comparison,
    GateDecision,
)
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError, CompileError
from test_lens.suites.models import SuiteVersionModel

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class RenderedReport:
    gate_decision: dict[str, Any]
    test_md: str
    analysis_md: str


def render_report(
    *,
    run: RunModel,
    summary: dict[str, Any],
    items: list[dict[str, Any]],
    trial_details: list[dict[str, Any]],
    cancelled: bool,
) -> RenderedReport:
    """Apply the single-run gate policy and render both reports."""
    totals = summary["totals"]
    decision = decide(
        "v1",
        GateInputs(
            blocked=totals["blocked"],
            failed=totals["failed"],
            unknown=incomplete_trial_count(items),
            cancelled=cancelled,
        ),
    )
    terminal_state = "CANCELLED" if cancelled else "FINISHED"
    run_meta = {
        "id": run.id,
        "state": terminal_state,
        "plan": run.manifest["plan"],
        "selection": run.manifest["selection"],
        "source": run.manifest["source"],
        "created_ms": run.created_ms,
        "ended_ms": run.ended_ms,
    }
    details = {"run": run_meta, "trials": trial_details}
    return RenderedReport(
        gate_decision={"policy_version": "v1", "decision": decision.value},
        test_md=render_test(summary, details),
        analysis_md=render_analysis(summary, details, decision.value),
    )


async def store_report(
    session: AsyncSession, run_id: str, rendered: RenderedReport, now_ms_value: int
) -> None:
    session.add(
        ReportModel(
            run_id=run_id,
            gate_decision=rendered.gate_decision,
            test_md=rendered.test_md,
            analysis_md=rendered.analysis_md,
            created_ms=now_ms_value,
        )
    )
    await session.flush()


async def _items_for_run(
    session: AsyncSession,
    run: RunModel,
    external_cases: set[str],
    cases: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]] | None:
    trials = list(
        (
            await session.scalars(
                select(TrialModel)
                .where(TrialModel.run_id == run.id)
                .order_by(TrialModel.case_id, TrialModel.row_id, TrialModel.rep)
            )
        ).all()
    )
    if len(trials) != run.expected:
        return None
    results_by_trial = await evaluation_service.load_trial_results(session, [t.id for t in trials])
    observations = list(
        (
            await session.scalars(select(ObservationModel).where(ObservationModel.run_id == run.id))
        ).all()
    )
    observations_by_key = {(obs.case_id, obs.row_id, obs.rep): obs for obs in observations}
    trial_ids = [trial.id for trial in trials]
    artifacts = list(
        (
            await session.scalars(
                select(ArtifactModel)
                .where(ArtifactModel.trial_id.in_(trial_ids))
                .order_by(ArtifactModel.epoch, ArtifactModel.created_ms, ArtifactModel.id)
            )
        ).all()
    )
    artifacts_by_trial: dict[str, list[str]] = {}
    for artifact in artifacts:
        artifacts_by_trial.setdefault(artifact.trial_id, []).append(artifact.id)
    items: list[dict[str, Any]] = []
    for trial in trials:
        result_row = results_by_trial.get(trial.id)
        if result_row is None:
            return None
        observation = observations_by_key.get((trial.case_id, trial.row_id, trial.rep))
        verdict = result_row.verdict
        reason = result_row.reason
        result = evaluation_service.result_payload(result_row)
        sources: list[str] = []
        if observation is not None and observation.evidence:
            sources = list(dict.fromkeys(str(entry["source"]) for entry in observation.evidence))
            case = (cases or {}).get(trial.case_id)
            if trial.case_id in external_cases and case is not None:
                row = next(
                    (item for item in case.get("rows", []) if item["id"] == trial.row_id),
                    None,
                )
                if row is not None:
                    verdict, reason, result = reassess_evidence_item(
                        case,
                        row,
                        observation.evidence,
                        source_id=observation.source_id,
                        stored_checks=result_row.checks,
                    )
        elif trial.case_id in external_cases and result_row.facts:
            gap = {"id": "sys_evidence", "status": "UNKNOWN", "reason": "MISSING_EVIDENCE"}
            result["checks"] = [*result_row.checks, gap]
            if verdict == "PASS":
                verdict = "UNKNOWN"
        elif observation is not None:
            sources = [observation.source_id]
        items.append(
            {
                "trial_id": trial.id,
                "case_id": trial.case_id,
                "row_id": trial.row_id,
                "rep": trial.rep,
                "state": trial.state,
                "verdict": verdict,
                "reason": reason,
                "result": result,
                "sources": sources,
                "artifact_ids": artifacts_by_trial.get(trial.id, []),
            }
        )
    return items


async def get_report(run_id: str, kind: str, principal: Principal) -> str:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None:
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        report = await session.get(ReportModel, run_id)
        if report is None:
            raise ApiError(409, "REPORT_PENDING", "报告尚未生成", retryable=True)
        if kind == "test":
            return report.test_md
        if kind == "analysis":
            return report.analysis_md
        raise ApiError(422, "VALIDATION_ERROR", "报告类型只能是 test 或 analysis", "kind")


async def get_gate_decision(run_id: str, principal: Principal) -> GateDecision:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None:
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        report = await session.get(ReportModel, run_id)
        if report is None:
            raise ApiError(409, "REPORT_PENDING", "门禁结论尚未生成", retryable=True)
        return GateDecision(
            run_id=run_id,
            policy_version=report.gate_decision["policy_version"],
            decision=report.gate_decision["decision"],
        )


async def create_comparison(
    run_id: str, payload: CompareRequest, principal: Principal
) -> CompareResult:
    try:
        validate_policy_version(payload.policy_version)
    except CompileError as exc:
        raise ApiError(422, exc.code, exc.message, exc.field) from exc
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None:
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        if payload.basis_run_id == run_id:
            raise ApiError(422, "VALIDATION_ERROR", "不能与自身对比", "basis_run_id")
        basis = await session.get(RunModel, payload.basis_run_id)
        if basis is None:
            raise ApiError(422, "INVALID_REFERENCE", "基线运行不存在", "basis_run_id")
        if basis.state != "FINISHED":
            raise ApiError(422, "BASIS_MISMATCH", "基线运行尚未完成", "basis_run_id")
        current_summary = await session.get(SummaryModel, run_id)
        if current_summary is None or run.state not in ("FINISHED", "CANCELLED"):
            raise ApiError(409, "REPORT_PENDING", "当前运行尚未封存", retryable=True)
        basis_summary = await session.get(SummaryModel, basis.id)
        if basis_summary is None:
            raise ApiError(422, "BASIS_MISMATCH", "基线运行尚无汇总", "basis_run_id")
        mismatches = compare_conditions(run.manifest, basis.manifest)
        if mismatches:
            raise ApiError(
                422,
                "BASIS_MISMATCH",
                mismatch_message(mismatches),
                "basis_run_id",
            )
        suite = await session.get_one(SuiteVersionModel, (run.suite_id, run.suite_version))
        cases = {case["id"]: case for case in suite.spec["cases"]}
        external_cases = {case_id for case_id, case in cases.items() if case.get("sources")}
        current_items = await _items_for_run(session, run, external_cases, cases)
        basis_items = await _items_for_run(session, basis, external_cases, cases)
        if current_items is None or basis_items is None:
            raise ApiError(422, "BASIS_MISMATCH", "基线试验数据不完整", "basis_run_id")
        try:
            changes = compare_items(current_items, basis_items)
            rule_evidence = build_rule_evidence(
                current_items,
                basis_items,
                current_run_id=run.id,
                baseline_run_id=basis.id,
            )
        except CompileError as exc:
            raise ApiError(422, exc.code, exc.message, exc.field) from exc
        partial_scope = run.selection_kind != "all" or basis.selection_kind != "all"
        current_totals = counts(current_items)
        decision = decide(
            payload.policy_version,
            GateInputs(
                blocked=int(current_totals["blocked"]),
                failed=int(current_totals["failed"]),
                unknown=incomplete_trial_count(current_items),
                cancelled=run.state == "CANCELLED",
                baseline_incomplete=incomplete_trial_count(basis_items) > 0,
                partial_scope=partial_scope,
                regressions=regression_count(changes),
            ),
        )
        report = await session.get(ReportModel, run_id)
        if report is None:
            raise ApiError(409, "REPORT_PENDING", "当前运行尚未封存", retryable=True)
        sealed = GateDecision(
            run_id=run_id,
            policy_version=report.gate_decision["policy_version"],
            decision=report.gate_decision["decision"],
        )
        evaluated = now_ms()
        existing = await session.get(ComparisonModel, (run_id, basis.id))
        recomputed = existing is not None
        if existing is None:
            try:
                await set_lock_timeout(session)
                session.add(
                    ComparisonModel(
                        run_id=run_id,
                        basis_run_id=basis.id,
                        comparison_sha=run.comparison_sha,
                        changes=changes,
                        created_ms=evaluated,
                    )
                )
                await session.commit()
            except IntegrityError:
                await session.rollback()
                recomputed = True
            except DBAPIError as exc:
                await session.rollback()
                if is_lock_error(exc):
                    raise ApiError(
                        503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True
                    ) from exc
                raise
            existing = await session.get(ComparisonModel, (run_id, basis.id))
        assert existing is not None
        comparison_decision = GateDecision(
            run_id=run_id,
            policy_version=payload.policy_version,
            decision=decision,
        )
        return CompareResult(
            comparison=Comparison(
                run_id=existing.run_id,
                basis_run_id=existing.basis_run_id,
                comparison_sha=existing.comparison_sha,
                changes=changes,
                rule_evidence=rule_evidence,
                created_ms=existing.created_ms,
                evaluated_ms=evaluated,
                recomputed=recomputed,
            ),
            sealed_decision=sealed,
            comparison_decision=comparison_decision,
            gate_decision=comparison_decision,
        )
