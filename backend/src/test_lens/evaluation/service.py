"""Evaluation persistence, import validation and summary queries."""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens.evaluation.models import ObservationModel, SummaryModel, TrialResultModel
from test_lens.evaluation.results import (
    count_unknown_checks,
    evaluate,
    minimal_result,
    normalize_observations,
    summarize,
)
from test_lens.evaluation.schemas import Summary
from test_lens.execution.models import RunModel, TrialModel
from test_lens.execution.plan import PlannedTrial
from test_lens.identity.principal import Principal
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory
from test_lens.shared.errors import ApiError


@dataclass(frozen=True)
class ImportedTrialResult:
    case_id: str
    row_id: str
    rep: int
    verdict: str
    reason: str | None
    result: dict[str, Any]


@dataclass(frozen=True)
class ImportEvaluation:
    observations: list[dict[str, Any]]
    results: list[ImportedTrialResult]
    summary: dict[str, Any]


def prepare_import_evaluation(
    suite_spec: dict[str, Any],
    planned: Sequence[PlannedTrial],
    observations: Sequence[dict[str, Any]],
    run_id: str,
) -> ImportEvaluation:
    """Validate observations and evaluate every planned trial for an imported run."""
    planned_keys = {(trial.case_id, trial.row_id, trial.rep) for trial in planned}
    cases = {case["id"]: case for case in suite_spec["cases"]}
    normalized = normalize_observations(observations, planned_keys, cases)
    by_key = {(obs["case_id"], obs["row_id"], obs["rep"]): obs for obs in normalized}
    results: list[ImportedTrialResult] = []
    items: list[dict[str, Any]] = []
    for trial in planned:
        raw_case = cases[trial.case_id]
        row = next(row for row in raw_case["rows"] if row["id"] == trial.row_id)
        obs = by_key.get((trial.case_id, trial.row_id, trial.rep))
        if obs is None:
            verdict: str = "UNKNOWN"
            reason: str | None = "MISSING_RECORD"
            result = minimal_result()
        else:
            verdict, reason, result = evaluate(
                raw_case,
                row,
                obs["facts"],
                source_id=obs["source_id"],
                required_errors=("EXTERNAL_EXECUTION_FAILED",) if obs["execution_failed"] else (),
                window_completeness=obs.get("windows"),
            )
        results.append(
            ImportedTrialResult(
                case_id=trial.case_id,
                row_id=trial.row_id,
                rep=trial.rep,
                verdict=verdict,
                reason=reason,
                result=result,
            )
        )
        items.append(
            {
                "case_id": trial.case_id,
                "row_id": trial.row_id,
                "rep": trial.rep,
                "verdict": verdict,
                "result": result,
            }
        )
    summary = summarize(run_id, items, suite_spec["cases"])
    return ImportEvaluation(observations=normalized, results=results, summary=summary)


async def load_trial_results(
    session: AsyncSession, trial_ids: Sequence[str]
) -> dict[str, TrialResultModel]:
    """Load trial results for a run's trials in one batch."""
    if not trial_ids:
        return {}
    rows = list(
        (
            await session.scalars(
                select(TrialResultModel).where(TrialResultModel.trial_id.in_(trial_ids))
            )
        ).all()
    )
    return {row.trial_id: row for row in rows}


def result_payload(row: TrialResultModel) -> dict[str, Any]:
    return {
        "facts": row.facts,
        "checks": row.checks,
        "source_id": row.source_id,
        "blocked": row.blocked,
    }


async def store_trial_result(
    session: AsyncSession,
    trial_id: str,
    verdict: str,
    reason: str | None,
    result: dict[str, Any],
) -> None:
    session.add(
        TrialResultModel(
            trial_id=trial_id,
            verdict=verdict,
            reason=reason,
            checks=result.get("checks", []),
            facts=result.get("facts", {}),
            source_id=result.get("source_id"),
            blocked=bool(result.get("blocked", False)),
        )
    )
    await session.flush()


async def store_trial_results(
    session: AsyncSession,
    entries: Sequence[tuple[str, str, str | None, dict[str, Any]]],
) -> None:
    for trial_id, verdict, reason, result in entries:
        session.add(
            TrialResultModel(
                trial_id=trial_id,
                verdict=verdict,
                reason=reason,
                checks=result.get("checks", []),
                facts=result.get("facts", {}),
                source_id=result.get("source_id"),
                blocked=bool(result.get("blocked", False)),
            )
        )
    await session.flush()


async def store_observations(
    session: AsyncSession,
    run_id: str,
    observations: Sequence[dict[str, Any]],
) -> None:
    for obs in observations:
        session.add(
            ObservationModel(
                run_id=run_id,
                case_id=obs["case_id"],
                row_id=obs["row_id"],
                rep=obs["rep"],
                source_id=obs["source_id"],
                facts=obs["facts"],
                evidence=obs.get("evidence") or None,
            )
        )
    await session.flush()


async def store_summary(session: AsyncSession, summary: dict[str, Any]) -> None:
    session.add(
        SummaryModel(
            run_id=summary["run_id"],
            totals=summary["totals"],
            by_case=summary["by_case"],
            scores=summary["scores"],
            metric_version=summary["metric_version"],
            created_ms=now_ms(),
        )
    )
    await session.flush()


async def get_summary(run_id: str, principal: Principal) -> Summary:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None:
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        row = await session.get(SummaryModel, run_id)
        if row is None:
            raise ApiError(409, "REPORT_PENDING", "汇总尚未生成", retryable=True)
        saved_checks = list(
            (
                await session.scalars(
                    select(TrialResultModel.checks)
                    .join(TrialModel, TrialModel.id == TrialResultModel.trial_id)
                    .where(TrialModel.run_id == run_id)
                )
            ).all()
        )
        return Summary.model_validate(
            {
                "run_id": row.run_id,
                "totals": row.totals,
                "by_case": row.by_case,
                "scores": row.scores,
                "unknown_checks": count_unknown_checks(saved_checks),
                "metric_version": row.metric_version,
            }
        )
