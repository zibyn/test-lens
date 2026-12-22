"""Findings and retest associations derived from sealed run facts."""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Literal, cast

from sqlalchemy import func, or_, select, tuple_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens.evaluation.models import ObservationModel, SummaryModel, TrialResultModel
from test_lens.execution.models import ArtifactModel, RunModel, TrialModel
from test_lens.identity.ownership import visible_clause, visible_to
from test_lens.identity.principal import Principal
from test_lens.reporting.comparison import COMPARISON_DIMENSIONS, comparison_conditions
from test_lens.reporting.models import FindingModel, FindingRetestModel, ReportModel
from test_lens.reporting.schemas import (
    Finding,
    FindingCreate,
    FindingList,
    FindingOrigin,
    FindingRetest,
    FindingRetestCreate,
    FindingState,
    FullGate,
)
from test_lens.shared.canonical import canonical_sha
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, set_lock_timeout
from test_lens.shared.errors import ApiError
from test_lens.shared.evidence import Evidence
from test_lens.shared.ids import new_id
from test_lens.suites.models import SuiteVersionModel


def _row_values(suite: SuiteVersionModel | None, case_id: str, row_id: str) -> dict[str, Any]:
    if suite is None:
        return {}
    for case in suite.spec.get("cases", []):
        if case["id"] != case_id:
            continue
        for row in case.get("rows", []):
            if row["id"] == row_id:
                return dict(row.get("values", {}))
    return {}


def _artifact_ids(artifacts: list[ArtifactModel]) -> list[str]:
    ordered = sorted(artifacts, key=lambda item: (item.epoch, item.created_ms, item.id))
    return [item.id for item in ordered]


def _observation_evidence(
    observation: ObservationModel | None,
) -> tuple[list[str], list[Evidence]]:
    if observation is None:
        return [], []
    if observation.evidence:
        evidence = [Evidence.model_validate(item) for item in observation.evidence]
        sources = list(dict.fromkeys(str(item["source"]) for item in observation.evidence))
        return sources, evidence
    return [observation.source_id], []


def _next_actions(state: FindingState) -> list[str]:
    if state == FindingState.OPEN:
        return [
            "选择修复构建并发起原样例行复测（保留系统、测试集版本、来源、重复数与执行条件）",
            "局部复测通过后仍需发起全量回归",
        ]
    if state == FindingState.STILL_REPRODUCING:
        return ["问题仍复现：修复后重新复测该样例", "所有相关重复通过前不能判未复现"]
    if state == FindingState.INSUFFICIENT_EVIDENCE:
        return ["证据不足：补齐缺失证据或重跑该样例；所有相关重复通过才算未复现"]
    if state == FindingState.PARTIAL_NOT_REPRODUCED:
        return ["局部未复现：仍需发起全量回归，局部通过不能放行"]
    return ["目标样例全量已核验；其他样例阻断时仍以全量门禁为准，单个问题解决不等于放行"]


@dataclass
class _FindingsData:
    runs: dict[str, RunModel]
    trials: dict[str, TrialModel]
    results: dict[str, TrialResultModel]
    suites: dict[tuple[str, int], SuiteVersionModel]
    reports: dict[str, ReportModel]
    observations: dict[tuple[str, str, str, int], ObservationModel]
    artifacts_by_trial: dict[str, list[ArtifactModel]]
    retests_by_finding: dict[str, list[FindingRetestModel]]
    retest_trials: dict[tuple[str, str, str], list[TrialModel]]
    summaries: dict[str, SummaryModel]


async def _load_findings_data(session: AsyncSession, findings: list[FindingModel]) -> _FindingsData:
    if not findings:
        return _FindingsData({}, {}, {}, {}, {}, {}, {}, {}, {}, {})
    finding_ids = [finding.id for finding in findings]
    retest_rows = list(
        (
            await session.scalars(
                select(FindingRetestModel)
                .where(FindingRetestModel.finding_id.in_(finding_ids))
                .order_by(FindingRetestModel.created_ms, FindingRetestModel.id)
            )
        ).all()
    )
    retests_by_finding: dict[str, list[FindingRetestModel]] = {}
    for row in retest_rows:
        retests_by_finding.setdefault(row.finding_id, []).append(row)

    run_ids = {finding.origin_run_id for finding in findings} | {row.run_id for row in retest_rows}
    runs = {
        row.id: row
        for row in (await session.scalars(select(RunModel).where(RunModel.id.in_(run_ids)))).all()
    }
    origin_trial_ids = {finding.origin_trial_id for finding in findings}
    retest_keys = {
        (row.run_id, finding.case_id, finding.row_id)
        for finding in findings
        for row in retests_by_finding.get(finding.id, [])
    }
    trial_filters = [TrialModel.id.in_(origin_trial_ids)]
    if retest_keys:
        trial_filters.append(
            tuple_(TrialModel.run_id, TrialModel.case_id, TrialModel.row_id).in_(list(retest_keys))
        )
    trial_rows = list((await session.scalars(select(TrialModel).where(or_(*trial_filters)))).all())
    trials = {row.id: row for row in trial_rows}
    retest_trials: dict[tuple[str, str, str], list[TrialModel]] = {}
    for row in sorted(trial_rows, key=lambda item: (item.rep, item.id)):
        key = (row.run_id, row.case_id, row.row_id)
        if key in retest_keys:
            retest_trials.setdefault(key, []).append(row)
    trial_ids = {row.id for row in trial_rows}
    results = {
        row.trial_id: row
        for row in (
            await session.scalars(
                select(TrialResultModel).where(TrialResultModel.trial_id.in_(trial_ids))
            )
        ).all()
    }
    suite_keys = {
        (runs[finding.origin_run_id].suite_id, runs[finding.origin_run_id].suite_version)
        for finding in findings
        if finding.origin_run_id in runs
    }
    suites = (
        {
            (row.suite_id, row.version): row
            for row in (
                await session.scalars(
                    select(SuiteVersionModel).where(
                        tuple_(SuiteVersionModel.suite_id, SuiteVersionModel.version).in_(
                            list(suite_keys)
                        )
                    )
                )
            ).all()
        }
        if suite_keys
        else {}
    )
    reports = {
        row.run_id: row
        for row in (
            await session.scalars(select(ReportModel).where(ReportModel.run_id.in_(run_ids)))
        ).all()
    }
    observation_keys = {
        (finding.origin_run_id, finding.case_id, finding.row_id) for finding in findings
    } | retest_keys
    observations = {
        (row.run_id, row.case_id, row.row_id, row.rep): row
        for row in (
            await session.scalars(
                select(ObservationModel).where(
                    tuple_(
                        ObservationModel.run_id,
                        ObservationModel.case_id,
                        ObservationModel.row_id,
                    ).in_(list(observation_keys))
                )
            )
        ).all()
    }
    artifacts_by_trial: dict[str, list[ArtifactModel]] = {}
    if trial_ids:
        for row in (
            await session.scalars(
                select(ArtifactModel)
                .where(ArtifactModel.trial_id.in_(trial_ids))
                .order_by(ArtifactModel.epoch, ArtifactModel.created_ms, ArtifactModel.id)
            )
        ).all():
            artifacts_by_trial.setdefault(row.trial_id, []).append(row)
    retest_run_ids = {row.run_id for row in retest_rows}
    summaries = (
        {
            row.run_id: row
            for row in (
                await session.scalars(
                    select(SummaryModel).where(SummaryModel.run_id.in_(retest_run_ids))
                )
            ).all()
        }
        if retest_run_ids
        else {}
    )
    return _FindingsData(
        runs,
        trials,
        results,
        suites,
        reports,
        observations,
        artifacts_by_trial,
        retests_by_finding,
        retest_trials,
        summaries,
    )


def _origin_response(data: _FindingsData, finding: FindingModel) -> FindingOrigin:
    run = data.runs.get(finding.origin_run_id)
    trial = data.trials.get(finding.origin_trial_id)
    assert run is not None and trial is not None
    result = data.results.get(trial.id)
    assert result is not None
    check = next(item for item in result.checks if item.get("id") == finding.origin_check_id)
    suite = data.suites.get((run.suite_id, run.suite_version))
    report = data.reports.get(run.id)
    observation = data.observations.get((run.id, trial.case_id, trial.row_id, trial.rep))
    artifacts = data.artifacts_by_trial.get(trial.id, [])
    sources, evidence = _observation_evidence(observation)
    plan = run.manifest["plan"]
    source = run.manifest["source"]
    check_payload = {
        "id": check.get("id", ""),
        "status": check.get("status", "UNKNOWN"),
        "actual": check.get("actual"),
        "expected": check.get("expected"),
        "block": bool(check.get("block", False)),
        "reason": check.get("reason"),
    }
    return FindingOrigin(
        run_id=run.id,
        trial_id=trial.id,
        check_id=finding.origin_check_id,
        case_id=trial.case_id,
        row_id=trial.row_id,
        rep=trial.rep,
        verdict=result.verdict,
        system_id=run.system_id,
        build_id=plan["build"]["id"],
        build=plan["build"]["build"],
        build_commit=plan["build"].get("commit"),
        suite_id=run.suite_id,
        suite_version=run.suite_version,
        source=cast(Literal["live", "imported"], run.source_kind),
        source_label=source.get("source_label"),
        repeats=run.repeats,
        conditions=comparison_conditions(run.manifest),
        check=check_payload,
        checks=[
            {
                "id": item.get("id", ""),
                "status": item.get("status", "UNKNOWN"),
                "actual": item.get("actual"),
                "expected": item.get("expected"),
                "block": bool(item.get("block", False)),
                "reason": item.get("reason"),
            }
            for item in result.checks
        ],
        facts=result.facts,
        row_values=_row_values(suite, trial.case_id, trial.row_id),
        source_id=result.source_id,
        sources=sources,
        evidence=evidence,
        artifact_ids=_artifact_ids(artifacts),
        gate_decision=report.gate_decision["decision"] if report is not None else None,
        created_ms=run.created_ms,
    )


def _association_state(
    run: RunModel,
    trials: list[TrialModel],
    results: dict[str, TrialResultModel],
    report: ReportModel | None,
) -> FindingState:
    verdicts = [results[trial.id].verdict if trial.id in results else None for trial in trials]
    if any(verdict == "FAIL" for verdict in verdicts):
        return FindingState.STILL_REPRODUCING
    complete = (
        run.state == "FINISHED"
        and report is not None
        and len(trials) == run.repeats
        and sorted(trial.rep for trial in trials) == list(range(1, run.repeats + 1))
        and all(verdict == "PASS" for verdict in verdicts)
    )
    if not complete:
        return FindingState.INSUFFICIENT_EVIDENCE
    if run.selection_kind == "all":
        return FindingState.FULL_VERIFIED
    return FindingState.PARTIAL_NOT_REPRODUCED


def _retest_payload(
    data: _FindingsData, finding: FindingModel, retest: FindingRetestModel
) -> FindingRetest:
    run = data.runs.get(retest.run_id)
    assert run is not None
    report = data.reports.get(run.id)
    trials = data.retest_trials.get((run.id, finding.case_id, finding.row_id), [])
    results = {trial.id: data.results[trial.id] for trial in trials if trial.id in data.results}
    trial_payloads = []
    for trial in trials:
        result = results.get(trial.id)
        observation = data.observations.get((run.id, finding.case_id, finding.row_id, trial.rep))
        sources, evidence = _observation_evidence(observation)
        trial_payloads.append(
            {
                "trial_id": trial.id,
                "rep": trial.rep,
                "state": trial.state,
                "verdict": result.verdict if result is not None else None,
                "reason": result.reason if result is not None else None,
                "checks": [
                    {
                        "id": item.get("id", ""),
                        "status": item.get("status", "UNKNOWN"),
                        "actual": item.get("actual"),
                        "expected": item.get("expected"),
                        "block": bool(item.get("block", False)),
                        "reason": item.get("reason"),
                    }
                    for item in (result.checks if result is not None else [])
                ],
                "facts": result.facts if result is not None else {},
                "source_id": result.source_id if result is not None else None,
                "sources": sources,
                "evidence": evidence,
                "artifact_ids": _artifact_ids(data.artifacts_by_trial.get(trial.id, [])),
            }
        )
    plan = run.manifest["plan"]
    source = run.manifest["source"]
    return FindingRetest(
        id=retest.id,
        finding_id=retest.finding_id,
        run_id=run.id,
        created_ms=retest.created_ms,
        state=_association_state(run, trials, results, report),
        scope=cast(Literal["all", "selected", "failed"], run.selection_kind),
        build_id=plan["build"]["id"],
        build=plan["build"]["build"],
        build_commit=plan["build"].get("commit"),
        source=cast(Literal["live", "imported"], run.source_kind),
        source_label=source.get("source_label"),
        repeats=run.repeats,
        trials=trial_payloads,
        gate_decision=report.gate_decision["decision"] if report is not None else None,
        gate_policy_version=report.gate_decision["policy_version"] if report is not None else None,
    )


async def _build_retest(
    session: AsyncSession, finding: FindingModel, retest: FindingRetestModel
) -> FindingRetest:
    data = await _load_findings_data(session, [finding])
    return _retest_payload(data, finding, retest)


def _finding_payload(data: _FindingsData, finding: FindingModel) -> Finding:
    origin = _origin_response(data, finding)
    retest_rows = data.retests_by_finding.get(finding.id, [])
    retests = [_retest_payload(data, finding, row) for row in retest_rows]
    state = FindingState.OPEN if not retests else retests[-1].state
    full_gate: FullGate | None = None
    for item in reversed(retests):
        if item.scope != "all" or item.gate_decision is None or item.gate_policy_version is None:
            continue
        summary = data.summaries.get(item.run_id)
        if summary is None:
            continue
        totals = summary.totals
        full_gate = FullGate(
            run_id=item.run_id,
            decision=item.gate_decision,
            policy_version=item.gate_policy_version,
            passed=int(totals.get("passed", 0)),
            failed=int(totals.get("failed", 0)),
            unknown=int(totals.get("unknown", 0)),
            blocked=int(totals.get("blocked", 0)),
        )
        break
    return Finding(
        id=finding.id,
        title=finding.title,
        review_note=finding.review_note,
        assignee=finding.assignee,
        state=state,
        origin=origin,
        retests=retests,
        full_gate=full_gate,
        next_actions=_next_actions(state),
        created_ms=finding.created_ms,
    )


async def _finding_responses(session: AsyncSession, findings: list[FindingModel]) -> list[Finding]:
    data = await _load_findings_data(session, findings)
    return [_finding_payload(data, finding) for finding in findings]


async def _finding_response(session: AsyncSession, finding: FindingModel) -> Finding:
    return (await _finding_responses(session, [finding]))[0]


async def _replay_finding(key: str, request_sha: str, principal: Principal) -> Finding | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(select(FindingModel).where(FindingModel.request_key == key))
        ).scalar_one_or_none()
        if row is None:
            return None
        if not visible_to(row.owner_user_id, principal.user_id) or row.request_sha != request_sha:
            raise ApiError(
                409,
                "IDEMPOTENCY_CONFLICT",
                "幂等键已被不同请求使用",
                "Idempotency-Key",
            )
        return await _finding_response(session, row)


async def _existing_origin(
    session: AsyncSession, payload: FindingCreate, principal: Principal
) -> tuple[RunModel, TrialModel, TrialResultModel, dict[str, Any]]:
    run = await session.get(RunModel, payload.run_id)
    if run is None or not visible_to(run.owner_user_id, principal.user_id):
        raise ApiError(404, "NOT_FOUND", "运行不存在")
    trial = await session.get(TrialModel, payload.trial_id)
    if trial is None:
        raise ApiError(404, "NOT_FOUND", "试验不存在")
    if trial.run_id != run.id:
        raise ApiError(422, "INVALID_REFERENCE", "试验不属于该运行", "trial_id")
    report = await session.get(ReportModel, run.id)
    if run.state not in ("FINISHED", "CANCELLED") or report is None:
        raise ApiError(409, "REPORT_PENDING", "运行尚未封存，不能建立问题", retryable=True)
    result = await session.get(TrialResultModel, trial.id)
    if result is None:
        raise ApiError(409, "REPORT_PENDING", "试验尚无判定结果", retryable=True)
    check = next((item for item in result.checks if item.get("id") == payload.check_id), None)
    if check is None:
        raise ApiError(422, "INVALID_REFERENCE", "检查不属于该试验", "check_id")
    if check.get("status") == "UNKNOWN":
        raise ApiError(
            422,
            "MISSING_EVIDENCE",
            "该检查为缺证项（UNKNOWN），请先补证后再建立问题",
            "check_id",
        )
    if check.get("status") != "FAIL":
        raise ApiError(
            422,
            "CHECK_NOT_FAILED",
            "只能从真实失败检查建立问题",
            "check_id",
        )
    return run, trial, result, check


async def create_finding(
    payload: FindingCreate, idempotency_key: str | None, principal: Principal
) -> Finding:
    wire = payload.model_dump(mode="json")
    request_sha = canonical_sha(wire) if idempotency_key is not None else None
    if idempotency_key is not None:
        replayed = await _replay_finding(idempotency_key, request_sha or "", principal)
        if replayed is not None:
            return replayed
    async with async_session_factory() as session:
        _run, trial, _result, _check = await _existing_origin(session, payload, principal)
        existing = (
            await session.execute(
                select(FindingModel).where(
                    FindingModel.origin_run_id == payload.run_id,
                    FindingModel.origin_trial_id == payload.trial_id,
                    FindingModel.origin_check_id == payload.check_id,
                )
            )
        ).scalar_one_or_none()
        if existing is not None:
            if not visible_to(existing.owner_user_id, principal.user_id):
                raise ApiError(404, "NOT_FOUND", "问题不存在")
            return await _finding_response(session, existing)
    row = FindingModel(
        id=new_id("fnd"),
        owner_user_id=principal.user_id,
        origin_run_id=payload.run_id,
        origin_trial_id=payload.trial_id,
        origin_check_id=payload.check_id,
        case_id=trial.case_id,
        row_id=trial.row_id,
        title=payload.title,
        review_note=payload.review_note,
        assignee=payload.assignee,
        request_key=idempotency_key,
        request_sha=request_sha,
        created_ms=now_ms(),
    )
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                session.add(row)
    except IntegrityError as exc:
        async with async_session_factory() as session:
            existing = (
                await session.execute(
                    select(FindingModel).where(
                        FindingModel.origin_run_id == payload.run_id,
                        FindingModel.origin_trial_id == payload.trial_id,
                        FindingModel.origin_check_id == payload.check_id,
                    )
                )
            ).scalar_one_or_none()
            if existing is not None:
                if not visible_to(existing.owner_user_id, principal.user_id):
                    raise ApiError(404, "NOT_FOUND", "问题不存在") from exc
                return await _finding_response(session, existing)
            if idempotency_key is not None:
                replayed = await _replay_finding(idempotency_key, request_sha or "", principal)
                if replayed is not None:
                    return replayed
        raise
    return await get_finding(row.id, principal)


async def get_finding(finding_id: str, principal: Principal) -> Finding:
    async with async_session_factory() as session:
        row = await session.get(FindingModel, finding_id)
        if row is None or not visible_to(row.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "问题不存在")
        return await _finding_response(session, row)


async def list_findings(
    run_id: str | None, offset: int, limit: int, principal: Principal
) -> FindingList:
    async with async_session_factory() as session:
        filters = [visible_clause(FindingModel.owner_user_id, principal.user_id)]
        if run_id is not None:
            run_row = await session.get(RunModel, run_id)
            if run_row is None or not visible_to(run_row.owner_user_id, principal.user_id):
                return FindingList(items=[], total=0)
            associated = select(FindingRetestModel.finding_id).where(
                FindingRetestModel.run_id == run_id
            )
            filters.append(
                or_(FindingModel.origin_run_id == run_id, FindingModel.id.in_(associated))
            )
        total = await session.scalar(select(func.count()).select_from(FindingModel).where(*filters))
        rows = list(
            (
                await session.scalars(
                    select(FindingModel)
                    .where(*filters)
                    .order_by(FindingModel.created_ms.desc(), FindingModel.id)
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
        items = await _finding_responses(session, rows)
    return FindingList(items=items, total=int(total or 0))


def _plain(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


async def _validate_retest(
    session: AsyncSession,
    finding: FindingModel,
    origin_run: RunModel,
    run: RunModel,
) -> None:
    if run.id == origin_run.id:
        raise ApiError(422, "RETEST_MISMATCH", "不能关联原运行自身", "run_id")
    if run.system_id != origin_run.system_id:
        raise ApiError(422, "RETEST_MISMATCH", "关联运行与被测系统不同", "run_id")
    if run.suite_id != origin_run.suite_id or run.suite_version != origin_run.suite_version:
        raise ApiError(
            422,
            "RETEST_MISMATCH",
            f"关联运行与测试集版本不同：原 {origin_run.suite_id}@v{origin_run.suite_version}，"
            f"本次 {run.suite_id}@v{run.suite_version}",
            "run_id",
        )
    if run.source_kind != origin_run.source_kind:
        raise ApiError(
            422,
            "RETEST_MISMATCH",
            f"关联运行来源不一致：原 {origin_run.source_kind}，本次 {run.source_kind}",
            "run_id",
        )
    if run.repeats != origin_run.repeats:
        raise ApiError(
            422,
            "RETEST_MISMATCH",
            f"关联运行重复数不一致：原 {origin_run.repeats}，本次 {run.repeats}",
            "run_id",
        )
    origin_conditions = comparison_conditions(origin_run.manifest)
    run_conditions = comparison_conditions(run.manifest)
    mismatches = []
    for key, label in COMPARISON_DIMENSIONS:
        if key == "rows":
            continue
        if origin_conditions.get(key) != run_conditions.get(key):
            mismatches.append(
                f"{label}({key})：原 {_plain(origin_conditions.get(key))}，"
                f"本次 {_plain(run_conditions.get(key))}"
            )
    if mismatches:
        raise ApiError(
            422,
            "RETEST_MISMATCH",
            "关联运行与被测执行条件不一致：" + "；".join(mismatches),
            "run_id",
        )
    target_trials = list(
        (
            await session.scalars(
                select(TrialModel).where(
                    TrialModel.run_id == run.id,
                    TrialModel.case_id == finding.case_id,
                    TrialModel.row_id == finding.row_id,
                )
            )
        ).all()
    )
    if not target_trials:
        raise ApiError(
            422,
            "RETEST_MISMATCH",
            f"关联运行未包含目标样例行: {finding.case_id}/{finding.row_id}",
            "run_id",
        )
    if origin_run.source_kind == "imported":
        if run.created_ms <= finding.created_ms:
            raise ApiError(
                422,
                "RETEST_MISMATCH",
                "导入来源只能关联问题创建后的新交付，不能将旧结果重新计为一次执行",
                "run_id",
            )


async def _replay_retest(
    key: str, finding_id: str, request_sha: str, principal: Principal
) -> FindingRetest | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(FindingRetestModel).where(FindingRetestModel.request_key == key)
            )
        ).scalar_one_or_none()
        if row is None:
            return None
        finding = await session.get(FindingModel, row.finding_id)
        if (
            finding is None
            or not visible_to(finding.owner_user_id, principal.user_id)
            or row.finding_id != finding_id
            or row.request_sha != request_sha
        ):
            raise ApiError(
                409,
                "IDEMPOTENCY_CONFLICT",
                "幂等键已被不同请求使用",
                "Idempotency-Key",
            )
        return await _build_retest(session, finding, row)


async def associate_retest(
    finding_id: str,
    payload: FindingRetestCreate,
    idempotency_key: str | None,
    principal: Principal,
) -> FindingRetest:
    wire = {"finding_id": finding_id, **payload.model_dump(mode="json")}
    request_sha = canonical_sha(wire) if idempotency_key is not None else None
    if idempotency_key is not None:
        replayed = await _replay_retest(idempotency_key, finding_id, request_sha or "", principal)
        if replayed is not None:
            return replayed
    async with async_session_factory() as session:
        finding = await session.get(FindingModel, finding_id)
        if finding is None or not visible_to(finding.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "问题不存在")
        run = await session.get(RunModel, payload.run_id)
        if run is None:
            raise ApiError(422, "INVALID_REFERENCE", "关联运行不存在", "run_id")
        if not visible_to(run.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "关联运行不存在", "run_id")
        origin_run = await session.get(RunModel, finding.origin_run_id)
        assert origin_run is not None
        await _validate_retest(session, finding, origin_run, run)
        existing = (
            await session.execute(
                select(FindingRetestModel).where(
                    FindingRetestModel.finding_id == finding_id,
                    FindingRetestModel.run_id == payload.run_id,
                )
            )
        ).scalar_one_or_none()
        if existing is not None:
            return await _build_retest(session, finding, existing)
    row = FindingRetestModel(
        id=new_id("ret"),
        finding_id=finding_id,
        run_id=payload.run_id,
        request_key=idempotency_key,
        request_sha=request_sha,
        created_ms=now_ms(),
    )
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                session.add(row)
    except IntegrityError:
        async with async_session_factory() as session:
            existing = (
                await session.execute(
                    select(FindingRetestModel).where(
                        FindingRetestModel.finding_id == finding_id,
                        FindingRetestModel.run_id == payload.run_id,
                    )
                )
            ).scalar_one_or_none()
            if existing is not None:
                finding = await session.get(FindingModel, finding_id)
                assert finding is not None
                return await _build_retest(session, finding, existing)
            if idempotency_key is not None:
                replayed = await _replay_retest(
                    idempotency_key, finding_id, request_sha or "", principal
                )
                if replayed is not None:
                    return replayed
        raise
    async with async_session_factory() as session:
        stored = await session.get(FindingRetestModel, row.id)
        finding = await session.get(FindingModel, finding_id)
        assert stored is not None and finding is not None
        return await _build_retest(session, finding, stored)
