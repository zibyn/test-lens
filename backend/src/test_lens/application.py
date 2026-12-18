"""Application services: revisions, runs, cancellation, queries."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import shutil
from pathlib import Path
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens import storage
from test_lens.config import settings
from test_lens.db import async_session_factory
from test_lens.domain.canonical import canonical_json, canonical_sha
from test_lens.domain.compiler import (
    BasisInfo,
    CompilePolicy,
    ParentInfo,
    Revision,
    Revisions,
    compile_run,
    validate_suite,
)
from test_lens.domain.errors import CompileError
from test_lens.errors import ApiError
from test_lens.models import (
    ArtifactModel,
    AttemptModel,
    ReportModel,
    RunModel,
    SuiteModel,
    TargetModel,
    TrialModel,
)
from test_lens.schemas import (
    Artifact,
    Attempt,
    Detail,
    Ref,
    Result,
    Row,
    Run,
    RunList,
    SaveSuite,
    SaveTarget,
    StartRun,
    SuiteList,
    SuiteRevision,
    Summary,
    TargetList,
    TargetRevision,
    Trial,
    TrialList,
)
from test_lens.worker import minimal_result, new_id, now_ms, worker_online

logger = logging.getLogger(__name__)


def _lock_error(exc: BaseException) -> bool:
    return isinstance(exc, DBAPIError) and (
        "lock timeout" in str(exc).lower() or "lock_timeout" in str(exc).lower()
    )


async def _set_lock_timeout(session: AsyncSession) -> None:
    await session.execute(text("SET LOCAL lock_timeout = '5000ms'"))


def _translate_compile_error(exc: CompileError) -> ApiError:
    return ApiError(422, exc.code, exc.message, exc.field)


async def save_target(payload: SaveTarget) -> Ref:
    spec = payload.spec.model_dump(mode="json")
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await _set_lock_timeout(session)
                await session.execute(
                    text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
                    {"key": f"target:{payload.id}"},
                )
                current = await session.scalar(
                    text("SELECT COALESCE(MAX(rev), 0) FROM targets WHERE id = :id"),
                    {"id": payload.id},
                )
                if int(current or 0) != payload.expected_rev:
                    raise ApiError(409, "REV_CONFLICT", "定义已被更新", "expected_rev")
                rev = payload.expected_rev + 1
                session.add(TargetModel(id=payload.id, rev=rev, spec=spec, created_ms=created))
                await session.flush()
    except IntegrityError as exc:
        raise ApiError(409, "REV_CONFLICT", "定义已被更新", "expected_rev") from exc
    except DBAPIError as exc:
        if _lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return Ref(id=payload.id, rev=rev)


async def save_suite(payload: SaveSuite) -> Ref:
    spec = payload.spec.model_dump(mode="json", by_alias=True, exclude_unset=True)
    try:
        validate_suite(spec)
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await _set_lock_timeout(session)
                await session.execute(
                    text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
                    {"key": f"suite:{payload.id}"},
                )
                current = await session.scalar(
                    text("SELECT COALESCE(MAX(rev), 0) FROM suites WHERE id = :id"),
                    {"id": payload.id},
                )
                if int(current or 0) != payload.expected_rev:
                    raise ApiError(409, "REV_CONFLICT", "定义已被更新", "expected_rev")
                rev = payload.expected_rev + 1
                session.add(SuiteModel(id=payload.id, rev=rev, spec=spec, created_ms=created))
                await session.flush()
    except IntegrityError as exc:
        raise ApiError(409, "REV_CONFLICT", "定义已被更新", "expected_rev") from exc
    except DBAPIError as exc:
        if _lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return Ref(id=payload.id, rev=rev)


async def _list_revisions(
    model: type[TargetModel] | type[SuiteModel],
    offset: int,
    limit: int,
    id_filter: str | None,
) -> tuple[list[TargetModel | SuiteModel], int]:
    async with async_session_factory() as session:
        base = select(model)
        count_base = select(func.count()).select_from(model)
        if id_filter is not None:
            base = base.where(model.id == id_filter)
            count_base = count_base.where(model.id == id_filter)
        total = await session.scalar(count_base)
        rows = list(
            (
                await session.scalars(
                    base.order_by(model.created_ms.desc(), model.id.asc(), model.rev.desc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
    return rows, int(total or 0)


async def list_targets(offset: int, limit: int, id_filter: str | None) -> TargetList:
    rows, total = await _list_revisions(TargetModel, offset, limit, id_filter)
    items = [
        TargetRevision.model_validate(
            {
                "id": row.id,
                "rev": row.rev,
                "spec": row.spec,
                "created_ms": row.created_ms,
            }
        )
        for row in rows
        if isinstance(row, TargetModel)
    ]
    return TargetList(items=items, total=total)


async def list_suites(offset: int, limit: int, id_filter: str | None) -> SuiteList:
    rows, total = await _list_revisions(SuiteModel, offset, limit, id_filter)
    items = [
        SuiteRevision.model_validate(
            {
                "id": row.id,
                "rev": row.rev,
                "spec": row.spec,
                "created_ms": row.created_ms,
            }
        )
        for row in rows
        if isinstance(row, SuiteModel)
    ]
    return SuiteList(items=items, total=total)


async def get_target_revision(target_id: str, rev: int) -> TargetRevision:
    async with async_session_factory() as session:
        row = await session.get(TargetModel, (target_id, rev))
    if row is None:
        raise ApiError(404, "NOT_FOUND", "目标版本不存在")
    return TargetRevision.model_validate(
        {"id": row.id, "rev": row.rev, "spec": row.spec, "created_ms": row.created_ms}
    )


async def get_suite_revision(suite_id: str, rev: int) -> SuiteRevision:
    async with async_session_factory() as session:
        row = await session.get(SuiteModel, (suite_id, rev))
    if row is None:
        raise ApiError(404, "NOT_FOUND", "测试集版本不存在")
    return SuiteRevision.model_validate(
        {"id": row.id, "rev": row.rev, "spec": row.spec, "created_ms": row.created_ms}
    )


async def _run_response(session: AsyncSession, run: RunModel) -> Run:
    settled = await session.scalar(
        text(
            """
            SELECT count(*) FROM trials
            WHERE run_id = :run_id AND state IN ('DONE', 'CANCELLED')
            """
        ),
        {"run_id": run.id},
    )
    return Run.model_validate(
        {
            "id": run.id,
            "state": run.state,
            "target": {"id": run.target_id, "rev": run.target_rev},
            "suite": {"id": run.suite_id, "rev": run.suite_rev},
            "mode": run.mode,
            "scope": run.scope,
            "repeats": run.repeats,
            "expected": run.expected,
            "settled": int(settled or 0),
            "basis_id": run.basis_id,
            "parent_id": run.parent_id,
            "created_ms": run.created_ms,
            "ended_ms": run.ended_ms,
        }
    )


def _request_payload(request: StartRun) -> dict[str, Any]:
    return request.model_dump(mode="json", exclude_unset=True)


async def _load_existing_by_key(request_key: str) -> RunModel | None:
    async with async_session_factory() as session:
        return (
            await session.execute(select(RunModel).where(RunModel.request_key == request_key))
        ).scalar_one_or_none()


async def _replay_or_conflict(
    request_key: str, request_sha: str, run_id: str | None = None
) -> Run | None:
    async with async_session_factory() as session:
        conditions = [RunModel.request_key == request_key]
        if run_id is not None:
            conditions.append(RunModel.id == run_id)
        run = (await session.execute(select(RunModel).where(*conditions))).scalar_one_or_none()
        if run is None:
            return None
        if run.request_sha != request_sha:
            raise ApiError(
                409,
                "IDEMPOTENCY_CONFLICT",
                "幂等键已被不同请求使用",
                "Idempotency-Key",
            )
        return await _run_response(session, run)


async def _check_storage_space() -> None:
    if settings.min_free_bytes <= 0:
        return
    data_dir = Path(settings.data_dir)
    target_path = data_dir if data_dir.is_dir() else Path(".")
    try:
        usage = await asyncio.to_thread(shutil.disk_usage, str(target_path))
    except OSError:
        return
    if usage.free < settings.min_free_bytes:
        raise ApiError(503, "STORAGE_LOW", "磁盘空间不足", retryable=True)


async def start_run(request: StartRun, idempotency_key: str) -> Run:
    payload = _request_payload(request)
    request_sha = canonical_sha(payload)

    existing = await _load_existing_by_key(idempotency_key)
    if existing is not None:
        replayed = await _replay_or_conflict(idempotency_key, request_sha)
        assert replayed is not None
        return replayed

    async with async_session_factory() as session:
        target_row = await session.get(TargetModel, (request.target.id, request.target.rev))
        suite_row = await session.get(SuiteModel, (request.suite.id, request.suite.rev))
        if target_row is None:
            raise ApiError(
                422,
                "INVALID_REFERENCE",
                f"目标版本不存在: {request.target.id}@{request.target.rev}",
                "target",
            )
        if suite_row is None:
            raise ApiError(
                422,
                "INVALID_REFERENCE",
                f"测试集版本不存在: {request.suite.id}@{request.suite.rev}",
                "suite",
            )
        parent_info: ParentInfo | None = None
        if request.parent_id is not None:
            parent_row = await session.get(RunModel, request.parent_id)
            if parent_row is None:
                raise ApiError(422, "INVALID_REFERENCE", "父运行不存在", "parent_id")
            failed_rows = list(
                (
                    await session.execute(
                        text(
                            """
                            SELECT DISTINCT case_id, row_id FROM trials
                            WHERE run_id = :run_id AND state = 'DONE'
                              AND verdict = 'FAIL'
                            ORDER BY case_id, row_id
                            """
                        ),
                        {"run_id": parent_row.id},
                    )
                ).all()
            )
            parent_info = ParentInfo(
                id=parent_row.id,
                state=parent_row.state,
                target_id=parent_row.target_id,
                suite_id=parent_row.suite_id,
                suite_rev=parent_row.suite_rev,
                mode=parent_row.mode,
                repeats=parent_row.repeats,
                failed_rows=tuple((row.case_id, row.row_id) for row in failed_rows),
            )
        basis_info: BasisInfo | None = None
        if request.basis_id is not None:
            basis_row = await session.get(RunModel, request.basis_id)
            if basis_row is not None:
                basis_info = BasisInfo(
                    id=basis_row.id,
                    state=basis_row.state,
                    comparison_sha=basis_row.comparison_sha,
                )
            else:
                # Let compile_run report INVALID_REFERENCE for a missing basis;
                # passing None triggers the same code path.
                basis_info = None
    revisions = Revisions(
        target=Revision(id=target_row.id, rev=target_row.rev, spec=target_row.spec),
        suite=Revision(id=suite_row.id, rev=suite_row.rev, spec=suite_row.spec),
        parent=parent_info,
        basis=basis_info,
    )
    try:
        compiled = compile_run(
            payload,
            revisions,
            policy=CompilePolicy(trial_timeout_ms=settings.trial_timeout_ms),
        )
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc

    if not await worker_online():
        raise ApiError(503, "WORKER_OFFLINE", "Worker 不在线", retryable=True)
    await _check_storage_space()

    run_id = new_id("run")
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await _set_lock_timeout(session)
                # Re-check inside T2 for concurrent same-key submissions.
                raced = (
                    await session.execute(
                        select(RunModel).where(RunModel.request_key == idempotency_key)
                    )
                ).scalar_one_or_none()
                if raced is not None:
                    if raced.request_sha != request_sha:
                        raise ApiError(
                            409,
                            "IDEMPOTENCY_CONFLICT",
                            "幂等键已被不同请求使用",
                            "Idempotency-Key",
                        )
                    run_id = raced.id
                    local_run = False
                else:
                    local_run = True
                    session.add(
                        RunModel(
                            id=run_id,
                            request_key=idempotency_key,
                            request_sha=request_sha,
                            target_id=request.target.id,
                            target_rev=request.target.rev,
                            suite_id=request.suite.id,
                            suite_rev=request.suite.rev,
                            basis_id=request.basis_id,
                            parent_id=request.parent_id,
                            scope=request.scope,
                            mode=request.mode,
                            repeats=request.repeats,
                            expected=len(compiled.trials),
                            manifest=compiled.manifest,
                            comparison_sha=compiled.comparison_sha,
                            state="QUEUED",
                            created_ms=created,
                            ended_ms=None,
                        )
                    )
                    await session.flush()
                    for planned in compiled.trials:
                        session.add(
                            TrialModel(
                                id=new_id("tr"),
                                run_id=run_id,
                                case_id=planned.case_id,
                                row_id=planned.row_id,
                                rep=planned.rep,
                                state="READY",
                                epoch=0,
                            )
                        )
                    await session.flush()
                    inserted = await session.scalar(
                        text("SELECT count(*) FROM trials WHERE run_id = :run_id"),
                        {"run_id": run_id},
                    )
                    if int(inserted or 0) != len(compiled.trials):
                        raise RuntimeError("trial count mismatch after insert")
    except IntegrityError:
        replayed = await _replay_or_conflict(idempotency_key, request_sha)
        if replayed is not None:
            return replayed
        raise
    except DBAPIError as exc:
        if _lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise

    replayed = await _replay_or_conflict(idempotency_key, request_sha, run_id)
    assert replayed is not None

    if local_run:
        # Redis is the wake-up hint; the DB lease loop is the source of truth.
        try:
            from test_lens.tasks import execute_run

            await execute_run.kiq(run_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("enqueue hint failed for %s: %s", run_id, exc)
    return replayed


async def list_runs(
    offset: int,
    limit: int,
    suite_id: str | None,
    state: str | None,
) -> RunList:
    async with async_session_factory() as session:
        base = select(RunModel)
        count_base = select(func.count()).select_from(RunModel)
        if suite_id is not None:
            base = base.where(RunModel.suite_id == suite_id)
            count_base = count_base.where(RunModel.suite_id == suite_id)
        if state is not None:
            base = base.where(RunModel.state == state)
            count_base = count_base.where(RunModel.state == state)
        total = await session.scalar(count_base)
        runs = list(
            (
                await session.scalars(
                    base.order_by(RunModel.created_ms.desc(), RunModel.id.asc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
        settled_by_run: dict[str, int] = {}
        if runs:
            rows = await session.execute(
                select(TrialModel.run_id, func.count())
                .where(
                    TrialModel.run_id.in_([r.id for r in runs]),
                    TrialModel.state.in_(("DONE", "CANCELLED")),
                )
                .group_by(TrialModel.run_id)
            )
            settled_by_run = {row[0]: int(row[1]) for row in rows}
        items = [
            Run.model_validate(
                {
                    "id": run.id,
                    "state": run.state,
                    "target": {"id": run.target_id, "rev": run.target_rev},
                    "suite": {"id": run.suite_id, "rev": run.suite_rev},
                    "mode": run.mode,
                    "scope": run.scope,
                    "repeats": run.repeats,
                    "expected": run.expected,
                    "settled": settled_by_run.get(run.id, 0),
                    "basis_id": run.basis_id,
                    "parent_id": run.parent_id,
                    "created_ms": run.created_ms,
                    "ended_ms": run.ended_ms,
                }
            )
            for run in runs
        ]
    return RunList(items=items, total=int(total or 0))


async def get_run(run_id: str) -> Run:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None:
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        return await _run_response(session, run)


async def cancel_run(run_id: str) -> Run:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await _set_lock_timeout(session)
                run = (
                    await session.execute(
                        select(RunModel).where(RunModel.id == run_id).with_for_update()
                    )
                ).scalar_one_or_none()
                if run is None:
                    raise ApiError(404, "NOT_FOUND", "运行不存在")
                if run.state in ("QUEUED", "RUNNING"):
                    run.state = "CANCELLING"
                    await session.execute(
                        text(
                            """
                            UPDATE trials
                            SET state = 'CANCELLED', verdict = 'UNKNOWN',
                                reason = 'CANCELLED',
                                result = CAST(:result AS jsonb),
                                lease_until_ms = NULL
                            WHERE run_id = :run_id AND state = 'READY'
                            """
                        ),
                        {
                            "run_id": run_id,
                            "result": canonical_json(minimal_result()),
                        },
                    )
    except DBAPIError as exc:
        if _lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    try:
        from test_lens.tasks import execute_run

        await execute_run.kiq(run_id)
    except Exception:  # noqa: BLE001
        pass
    return await get_run(run_id)


async def list_trials(
    run_id: str,
    offset: int,
    limit: int,
    verdict: str | None,
) -> TrialList:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None:
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        base = select(TrialModel).where(TrialModel.run_id == run_id)
        count_base = select(func.count()).select_from(TrialModel).where(TrialModel.run_id == run_id)
        if verdict is not None:
            base = base.where(TrialModel.verdict == verdict)
            count_base = count_base.where(TrialModel.verdict == verdict)
        total = await session.scalar(count_base)
        trials = list(
            (
                await session.scalars(
                    base.order_by(
                        TrialModel.case_id, TrialModel.row_id, TrialModel.rep, TrialModel.id
                    )
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
        items = [
            Trial.model_validate(
                {
                    "id": t.id,
                    "run_id": t.run_id,
                    "case_id": t.case_id,
                    "row_id": t.row_id,
                    "rep": t.rep,
                    "epoch": t.epoch,
                    "state": t.state,
                    "verdict": t.verdict,
                    "reason": t.reason,
                }
            )
            for t in trials
        ]
    return TrialList(items=items, total=int(total or 0))


async def get_trial(trial_id: str) -> Detail:
    async with async_session_factory() as session:
        trial = await session.get(TrialModel, trial_id)
        if trial is None:
            raise ApiError(404, "NOT_FOUND", "试验不存在")
        run = await session.get(RunModel, trial.run_id)
        if run is None:
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        suite = await session.get(SuiteModel, (run.suite_id, run.suite_rev))
        row_data: dict[str, Any] = {"id": trial.row_id, "values": {}}
        if suite is not None:
            for case in suite.spec.get("cases", []):
                if case["id"] != trial.case_id:
                    continue
                for row in case["rows"]:
                    if row["id"] == trial.row_id:
                        row_data = row
                        break
        attempts = list(
            (
                await session.scalars(
                    select(AttemptModel)
                    .where(AttemptModel.trial_id == trial_id)
                    .order_by(AttemptModel.epoch)
                )
            ).all()
        )
        artifacts = list(
            (
                await session.scalars(
                    select(ArtifactModel)
                    .where(ArtifactModel.trial_id == trial_id)
                    .order_by(ArtifactModel.epoch, ArtifactModel.created_ms, ArtifactModel.id)
                )
            ).all()
        )
        result = Result.model_validate(trial.result) if trial.result is not None else None
        return Detail(
            trial=Trial.model_validate(
                {
                    "id": trial.id,
                    "run_id": trial.run_id,
                    "case_id": trial.case_id,
                    "row_id": trial.row_id,
                    "rep": trial.rep,
                    "epoch": trial.epoch,
                    "state": trial.state,
                    "verdict": trial.verdict,
                    "reason": trial.reason,
                }
            ),
            row=Row.model_validate(row_data),
            result=result,
            attempts=[
                Attempt.model_validate(
                    {
                        "epoch": a.epoch,
                        "state": a.state,
                        "worker_id": a.worker_id,
                        "started_ms": a.started_ms,
                        "dispatched_ms": a.dispatched_ms,
                        "ended_ms": a.ended_ms,
                        "error_code": a.error_code,
                    }
                )
                for a in attempts
            ],
            artifacts=[
                Artifact.model_validate(
                    {
                        "id": a.id,
                        "step_id": a.step_id,
                        "epoch": a.epoch,
                        "media_type": a.media_type,
                        "sha256": a.sha256,
                        "bytes": a.bytes,
                    }
                )
                for a in artifacts
            ],
        )


async def get_artifact(artifact_id: str) -> bytes:
    async with async_session_factory() as session:
        artifact = await session.get(ArtifactModel, artifact_id)
    if artifact is None:
        raise ApiError(404, "NOT_FOUND", "附件不存在")
    try:
        body = await storage.get_bytes(artifact.object_key)
    except Exception as exc:  # noqa: BLE001
        logger.warning("artifact fetch failed for %s: %s", artifact_id, exc)
        raise ApiError(404, "NOT_FOUND", "附件不存在或不可复核") from exc
    digest = hashlib.sha256(body).hexdigest()
    if len(body) != artifact.bytes or digest != artifact.sha256:
        raise ApiError(409, "EVIDENCE_CORRUPT", "附件摘要不匹配，证据不可复核")
    return body


async def _load_report(session: AsyncSession, run_id: str) -> tuple[RunModel, ReportModel]:
    run = await session.get(RunModel, run_id)
    if run is None:
        raise ApiError(404, "NOT_FOUND", "运行不存在")
    report = await session.get(ReportModel, run_id)
    if report is None:
        raise ApiError(409, "REPORT_PENDING", "报告尚未生成", retryable=True)
    return run, report


async def get_summary(run_id: str) -> Summary:
    async with async_session_factory() as session:
        _, report = await _load_report(session, run_id)
        return Summary.model_validate(report.summary)


async def get_report(run_id: str, kind: str) -> str:
    async with async_session_factory() as session:
        _, report = await _load_report(session, run_id)
        if kind == "test":
            return report.test_md
        if kind == "analysis":
            return report.analysis_md
        raise ApiError(422, "VALIDATION_ERROR", "报告类型只能是 test 或 analysis", "kind")
