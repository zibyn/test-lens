"""Run sealing, baseline comparison and report reads."""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import Any, Literal

from sqlalchemy import select, text
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens.evaluation import service as evaluation_service
from test_lens.evaluation.models import ObservationModel, SummaryModel, TrialResultModel
from test_lens.evaluation.results import summarize
from test_lens.execution import service as execution_service
from test_lens.execution.models import ArtifactModel, RunModel, TrialModel
from test_lens.identity.ownership import visible_to
from test_lens.identity.principal import Principal
from test_lens.reporting.comparison import (
    build_rule_evidence,
    compare_conditions,
    compare_items,
    mismatch_message,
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
class BuiltReport:
    terminal_state: Literal["CANCELLED", "FINISHED"]
    summary: dict[str, Any]
    gate_decision: dict[str, Any]
    test_md: str
    analysis_md: str


def _row_values_map(suite_spec: dict[str, Any]) -> dict[tuple[str, str], dict[str, Any]]:
    rows: dict[tuple[str, str], dict[str, Any]] = {}
    for case in suite_spec["cases"]:
        for row in case["rows"]:
            rows[(case["id"], row["id"])] = row
    return rows


def _result_of(row: TrialResultModel) -> dict[str, Any]:
    return {
        "facts": row.facts,
        "checks": row.checks,
        "source_id": row.source_id,
        "blocked": row.blocked,
    }


def _artifact_ids(artifacts: list[ArtifactModel]) -> list[str]:
    ordered = sorted(artifacts, key=lambda a: (a.epoch, a.created_ms, a.id))
    return [a.id for a in ordered]


async def _build_snapshot(
    session: AsyncSession, run_id: str, cancelled_override: bool | None
) -> BuiltReport | None:
    run = await session.get(RunModel, run_id)
    if run is None or run.state in ("FINISHED", "CANCELLED"):
        return None
    trials = list(
        (
            await session.scalars(
                select(TrialModel)
                .where(TrialModel.run_id == run_id)
                .order_by(TrialModel.case_id, TrialModel.row_id, TrialModel.rep)
            )
        ).all()
    )
    if len(trials) != run.expected:
        logger.error(
            "finalize aborted: trial count %s != expected %s for %s",
            len(trials),
            run.expected,
            run_id,
        )
        return None
    planned = {
        (item["case_id"], item["row_id"], rep)
        for item in run.manifest.get("selection_rows", [])
        for rep in range(1, run.repeats + 1)
    }
    actual = {(t.case_id, t.row_id, t.rep) for t in trials}
    if planned != actual:
        logger.error("finalize aborted: trial plan mismatch for %s", run_id)
        return None
    if any(t.state not in ("DONE", "CANCELLED") for t in trials):
        return None
    active = await session.scalar(
        text(
            """
            SELECT count(*) FROM attempts a
            JOIN trials t ON t.id = a.trial_id
            WHERE t.run_id = :run_id AND a.state = 'ACTIVE'
            """
        ),
        {"run_id": run_id},
    )
    if active:
        logger.warning("finalize deferred: %s active attempts for %s", active, run_id)
        return None
    suite = await session.get(SuiteVersionModel, (run.suite_id, run.suite_version))
    if suite is None:
        logger.error("finalize aborted: suite version missing for %s", run_id)
        return None
    trial_ids = [t.id for t in trials]
    results = list(
        (
            await session.scalars(
                select(TrialResultModel).where(TrialResultModel.trial_id.in_(trial_ids))
            )
        ).all()
    )
    results_by_trial = {row.trial_id: row for row in results}
    if any(t.id not in results_by_trial for t in trials):
        logger.error("finalize aborted: trial result missing for %s", run_id)
        return None
    artifacts = list(
        (
            await session.scalars(
                select(ArtifactModel).where(ArtifactModel.trial_id.in_(trial_ids))
            )
        ).all()
    )
    artifacts_by_trial: dict[str, list[ArtifactModel]] = {}
    for artifact in artifacts:
        artifacts_by_trial.setdefault(artifact.trial_id, []).append(artifact)
    row_map = _row_values_map(suite.spec)

    items: list[dict[str, Any]] = []
    trial_details: list[dict[str, Any]] = []
    for trial in trials:
        result_row = results_by_trial[trial.id]
        result = _result_of(result_row)
        items.append(
            {
                "case_id": trial.case_id,
                "row_id": trial.row_id,
                "rep": trial.rep,
                "verdict": result_row.verdict,
                "result": result,
            }
        )
        trial_details.append(
            {
                "id": trial.id,
                "case_id": trial.case_id,
                "row_id": trial.row_id,
                "rep": trial.rep,
                "state": trial.state,
                "epoch": trial.epoch,
                "verdict": result_row.verdict,
                "reason": result_row.reason,
                "row": row_map.get((trial.case_id, trial.row_id))
                or {"id": trial.row_id, "values": {}},
                "result": result,
                "artifact_ids": _artifact_ids(artifacts_by_trial.get(trial.id, [])),
            }
        )

    cancelled = cancelled_override if cancelled_override is not None else run.state == "CANCELLING"
    try:
        summary = summarize(run.id, items, suite.spec["cases"])
    except ValueError as exc:
        logger.error("finalize aborted for %s: %s", run_id, exc)
        return None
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
    return BuiltReport(
        terminal_state=terminal_state,
        summary=summary,
        gate_decision={"policy_version": "v1", "decision": decision.value},
        test_md=render_test(summary, details),
        analysis_md=render_analysis(summary, details, decision.value),
    )


async def _seal_in_session(
    session: AsyncSession, run_id: str, built: BuiltReport, now_ms_value: int
) -> None:
    await evaluation_service.store_summary(session, built.summary)
    session.add(
        ReportModel(
            run_id=run_id,
            gate_decision=built.gate_decision,
            test_md=built.test_md,
            analysis_md=built.analysis_md,
            created_ms=now_ms_value,
        )
    )
    await session.flush()
    await execution_service.mark_run_terminal(session, run_id, built.terminal_state, now_ms_value)


async def seal_import_run(session: AsyncSession, run_id: str, now_ms_value: int) -> None:
    built = await _build_snapshot(session, run_id, False)
    if built is None:
        raise RuntimeError(f"import run cannot be sealed: {run_id}")
    await _seal_in_session(session, run_id, built, now_ms_value)


async def _commit_report(run_id: str, built: BuiltReport, now_ms_value: int) -> str:
    """Seal the report transaction. Returns DONE, FALSE, or RETRY (cancel changed)."""
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                run_row = (
                    await session.execute(
                        text(
                            """
                            SELECT state, expected FROM runs
                            WHERE id = :run_id FOR UPDATE
                            """
                        ),
                        {"run_id": run_id},
                    )
                ).first()
                if run_row is None or run_row.state in ("FINISHED", "CANCELLED"):
                    return "FALSE"
                actual_cancelled = run_row.state == "CANCELLING"
                if actual_cancelled != (built.terminal_state == "CANCELLED"):
                    return "RETRY"
                exists = await session.scalar(
                    text("SELECT 1 FROM reports WHERE run_id = :run_id"),
                    {"run_id": run_id},
                )
                if exists:
                    return "FALSE"
                terminal = await session.scalar(
                    text(
                        """
                        SELECT count(*) FROM trials
                        WHERE run_id = :run_id AND state IN ('DONE', 'CANCELLED')
                        """
                    ),
                    {"run_id": run_id},
                )
                open_trials = await session.scalar(
                    text(
                        """
                        SELECT count(*) FROM trials
                        WHERE run_id = :run_id AND state IN ('READY', 'RUNNING')
                        """
                    ),
                    {"run_id": run_id},
                )
                active = await session.scalar(
                    text(
                        """
                        SELECT count(*) FROM attempts a
                        JOIN trials t ON t.id = a.trial_id
                        WHERE t.run_id = :run_id AND a.state = 'ACTIVE'
                        """
                    ),
                    {"run_id": run_id},
                )
                if terminal != run_row.expected or open_trials or active:
                    logger.error(
                        "finalize transaction refused for %s: "
                        "terminal=%s expected=%s open=%s active=%s",
                        run_id,
                        terminal,
                        run_row.expected,
                        open_trials,
                        active,
                    )
                    return "FALSE"
                await _seal_in_session(session, run_id, built, now_ms_value)
                return "DONE"
    except (IntegrityError, DBAPIError) as exc:
        if is_lock_error(exc):
            logger.info("finalize lock busy for %s", run_id)
        else:
            logger.error("finalize transaction failed for %s: %s", run_id, exc)
        return "FALSE"


async def finalize_run(run_id: str, now_ms_value: int) -> bool:
    """Build reports outside the transaction, then seal atomically."""
    cancelled_override: bool | None = None
    for _ in range(3):
        async with async_session_factory() as session:
            built = await _build_snapshot(session, run_id, cancelled_override)
        if built is None:
            return False
        outcome = await _commit_report(run_id, built, now_ms_value)
        if outcome == "DONE":
            return True
        if outcome == "RETRY":
            cancelled_override = True
            continue
        return False
    return False


async def _items_for_run(
    session: AsyncSession, run: RunModel, external_cases: set[str]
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
    results = list(
        (
            await session.scalars(
                select(TrialResultModel).where(
                    TrialResultModel.trial_id.in_([t.id for t in trials])
                )
            )
        ).all()
    )
    results_by_trial = {row.trial_id: row for row in results}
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
        result = _result_of(result_row)
        sources: list[str] = []
        if observation is not None and observation.evidence:
            sources = list(dict.fromkeys(str(entry["source"]) for entry in observation.evidence))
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
                "reason": result_row.reason,
                "result": result,
                "sources": sources,
                "artifact_ids": artifacts_by_trial.get(trial.id, []),
            }
        )
    return items


async def get_report(run_id: str, kind: str, principal: Principal) -> str:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None or not visible_to(run.owner_user_id, principal.user_id):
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
        if run is None or not visible_to(run.owner_user_id, principal.user_id):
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
        if run is None or not visible_to(run.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        if payload.basis_run_id == run_id:
            raise ApiError(422, "VALIDATION_ERROR", "不能与自身对比", "basis_run_id")
        basis = await session.get(RunModel, payload.basis_run_id)
        if basis is None:
            raise ApiError(422, "INVALID_REFERENCE", "基线运行不存在", "basis_run_id")
        if not visible_to(basis.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "基线运行不存在", "basis_run_id")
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
        external_cases = {case["id"] for case in suite.spec["cases"] if case.get("sources")}
        current_items = await _items_for_run(session, run, external_cases)
        basis_items = await _items_for_run(session, basis, external_cases)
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
        totals = current_summary.totals
        decision = decide(
            payload.policy_version,
            GateInputs(
                blocked=int(totals.get("blocked", 0)),
                failed=int(totals.get("failed", 0)),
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
        existing = await session.get(ComparisonModel, (run_id, basis.id))
        if existing is None:
            created = now_ms()
            try:
                await set_lock_timeout(session)
                session.add(
                    ComparisonModel(
                        run_id=run_id,
                        basis_run_id=basis.id,
                        comparison_sha=run.comparison_sha,
                        changes=changes,
                        created_ms=created,
                    )
                )
                await session.commit()
            except IntegrityError:
                await session.rollback()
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
            ),
            sealed_decision=sealed,
            comparison_decision=comparison_decision,
            gate_decision=comparison_decision,
        )
