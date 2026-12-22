"""Findings and retest associations derived from sealed run facts."""

from __future__ import annotations

import json
from typing import Any, Literal, cast

from sqlalchemy import func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens.evaluation.models import ObservationModel, SummaryModel, TrialResultModel
from test_lens.execution.models import ArtifactModel, RunModel, TrialModel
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


async def _origin_response(
    session: AsyncSession,
    finding: FindingModel,
) -> FindingOrigin:
    run = await session.get(RunModel, finding.origin_run_id)
    trial = await session.get(TrialModel, finding.origin_trial_id)
    assert run is not None and trial is not None
    result = await session.get(TrialResultModel, trial.id)
    assert result is not None
    check = next(item for item in result.checks if item.get("id") == finding.origin_check_id)
    suite = await session.get(SuiteVersionModel, (run.suite_id, run.suite_version))
    report = await session.get(ReportModel, run.id)
    observation = await session.get(
        ObservationModel, (run.id, trial.case_id, trial.row_id, trial.rep)
    )
    artifacts = list(
        (
            await session.scalars(
                select(ArtifactModel)
                .where(ArtifactModel.trial_id == trial.id)
                .order_by(ArtifactModel.epoch, ArtifactModel.created_ms, ArtifactModel.id)
            )
        ).all()
    )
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


async def _build_retest(
    session: AsyncSession, finding: FindingModel, retest: FindingRetestModel
) -> FindingRetest:
    run = await session.get(RunModel, retest.run_id)
    assert run is not None
    report = await session.get(ReportModel, run.id)
    trials = list(
        (
            await session.scalars(
                select(TrialModel)
                .where(
                    TrialModel.run_id == run.id,
                    TrialModel.case_id == finding.case_id,
                    TrialModel.row_id == finding.row_id,
                )
                .order_by(TrialModel.rep, TrialModel.id)
            )
        ).all()
    )
    trial_ids = [trial.id for trial in trials]
    result_rows = list(
        (
            await session.scalars(
                select(TrialResultModel).where(TrialResultModel.trial_id.in_(trial_ids))
            )
        ).all()
    )
    results = {row.trial_id: row for row in result_rows}
    observations = list(
        (
            await session.scalars(
                select(ObservationModel).where(
                    ObservationModel.run_id == run.id,
                    ObservationModel.case_id == finding.case_id,
                    ObservationModel.row_id == finding.row_id,
                )
            )
        ).all()
    )
    observations_by_rep = {row.rep: row for row in observations}
    artifacts = list(
        (
            await session.scalars(
                select(ArtifactModel)
                .where(ArtifactModel.trial_id.in_(trial_ids))
                .order_by(ArtifactModel.epoch, ArtifactModel.created_ms, ArtifactModel.id)
            )
        ).all()
    )
    artifacts_by_trial: dict[str, list[ArtifactModel]] = {}
    for artifact in artifacts:
        artifacts_by_trial.setdefault(artifact.trial_id, []).append(artifact)
    trial_payloads = []
    for trial in trials:
        result = results.get(trial.id)
        sources, evidence = _observation_evidence(observations_by_rep.get(trial.rep))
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
                "artifact_ids": _artifact_ids(artifacts_by_trial.get(trial.id, [])),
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


async def _finding_response(session: AsyncSession, finding: FindingModel) -> Finding:
    origin = await _origin_response(session, finding)
    retest_rows = list(
        (
            await session.scalars(
                select(FindingRetestModel)
                .where(FindingRetestModel.finding_id == finding.id)
                .order_by(FindingRetestModel.created_ms, FindingRetestModel.id)
            )
        ).all()
    )
    retests = [await _build_retest(session, finding, row) for row in retest_rows]
    state = FindingState.OPEN if not retests else retests[-1].state
    full_gate: FullGate | None = None
    for item in reversed(retests):
        if item.scope != "all" or item.gate_decision is None or item.gate_policy_version is None:
            continue
        summary = await session.get(SummaryModel, item.run_id)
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


async def _replay_finding(key: str, request_sha: str) -> Finding | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(select(FindingModel).where(FindingModel.request_key == key))
        ).scalar_one_or_none()
        if row is None:
            return None
        if row.request_sha != request_sha:
            raise ApiError(
                409,
                "IDEMPOTENCY_CONFLICT",
                "幂等键已被不同请求使用",
                "Idempotency-Key",
            )
        return await _finding_response(session, row)


async def _existing_origin(
    session: AsyncSession, payload: FindingCreate
) -> tuple[RunModel, TrialModel, TrialResultModel, dict[str, Any]]:
    run = await session.get(RunModel, payload.run_id)
    if run is None:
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


async def create_finding(payload: FindingCreate, idempotency_key: str | None) -> Finding:
    wire = payload.model_dump(mode="json")
    request_sha = canonical_sha(wire) if idempotency_key is not None else None
    if idempotency_key is not None:
        replayed = await _replay_finding(idempotency_key, request_sha or "")
        if replayed is not None:
            return replayed
    async with async_session_factory() as session:
        _run, trial, _result, _check = await _existing_origin(session, payload)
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
            return await _finding_response(session, existing)
    row = FindingModel(
        id=new_id("fnd"),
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
    except IntegrityError:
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
                return await _finding_response(session, existing)
            if idempotency_key is not None:
                replayed = await _replay_finding(idempotency_key, request_sha or "")
                if replayed is not None:
                    return replayed
        raise
    return await get_finding(row.id)


async def get_finding(finding_id: str) -> Finding:
    async with async_session_factory() as session:
        row = await session.get(FindingModel, finding_id)
        if row is None:
            raise ApiError(404, "NOT_FOUND", "问题不存在")
        return await _finding_response(session, row)


async def list_findings(run_id: str | None, offset: int, limit: int) -> FindingList:
    async with async_session_factory() as session:
        filters = []
        if run_id is not None:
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
        items = [await _finding_response(session, row) for row in rows]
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
        if run.source_label == origin_run.source_label:
            raise ApiError(
                422,
                "RETEST_MISMATCH",
                "导入来源需使用新的来源标识作为新交付，不能将旧结果重新计为一次执行",
                "run_id",
            )


async def _replay_retest(key: str, request_sha: str) -> FindingRetest | None:
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(FindingRetestModel).where(FindingRetestModel.request_key == key)
            )
        ).scalar_one_or_none()
        if row is None:
            return None
        if row.request_sha != request_sha:
            raise ApiError(
                409,
                "IDEMPOTENCY_CONFLICT",
                "幂等键已被不同请求使用",
                "Idempotency-Key",
            )
        finding = await session.get(FindingModel, row.finding_id)
        assert finding is not None
        return await _build_retest(session, finding, row)


async def associate_retest(
    finding_id: str, payload: FindingRetestCreate, idempotency_key: str | None
) -> FindingRetest:
    wire = payload.model_dump(mode="json")
    request_sha = canonical_sha(wire) if idempotency_key is not None else None
    if idempotency_key is not None:
        replayed = await _replay_retest(idempotency_key, request_sha or "")
        if replayed is not None:
            return replayed
    async with async_session_factory() as session:
        finding = await session.get(FindingModel, finding_id)
        if finding is None:
            raise ApiError(404, "NOT_FOUND", "问题不存在")
        run = await session.get(RunModel, payload.run_id)
        if run is None:
            raise ApiError(422, "INVALID_REFERENCE", "关联运行不存在", "run_id")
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
                replayed = await _replay_retest(idempotency_key, request_sha or "")
                if replayed is not None:
                    return replayed
        raise
    async with async_session_factory() as session:
        stored = await session.get(FindingRetestModel, row.id)
        finding = await session.get(FindingModel, finding_id)
        assert stored is not None and finding is not None
        return await _build_retest(session, finding, stored)
