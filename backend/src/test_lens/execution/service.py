"""Run creation, cancellation and execution queries."""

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

from test_lens.catalog.models import BuildModel, EnvironmentModel, SystemModel
from test_lens.config import settings
from test_lens.evaluation import service as evaluation_service
from test_lens.evaluation.models import ObservationModel, TrialResultModel
from test_lens.evaluation.results import minimal_result
from test_lens.evaluation.schemas import ImportRunRequest
from test_lens.execution.adapters import get_adapter
from test_lens.execution.heartbeat import worker_online
from test_lens.execution.models import ArtifactModel, AttemptModel, RunModel, TrialModel
from test_lens.execution.schemas import (
    Artifact,
    Attempt,
    LiveRunRequest,
    Result,
    Run,
    RunList,
    SelectionAll,
    SelectionFailed,
    SelectionSelected,
    Trial,
    TrialDetail,
    TrialList,
)
from test_lens.shared import storage
from test_lens.shared.canonical import canonical_sha
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError, CompileError
from test_lens.shared.evidence import Evidence
from test_lens.shared.ids import new_id
from test_lens.suites.compiler import (
    BuildSnapshot,
    CompilePolicy,
    EnvironmentSnapshot,
    ParentInfo,
    SelectionInput,
    SourceInput,
    SuiteVersionData,
    SystemSnapshot,
    compile_run,
)
from test_lens.suites.models import SuiteVersionModel
from test_lens.suites.schemas import Row

logger = logging.getLogger(__name__)


def _translate_compile_error(exc: CompileError) -> ApiError:
    return ApiError(422, exc.code, exc.message, exc.field)


def _request_payload(request: LiveRunRequest | ImportRunRequest) -> dict[str, Any]:
    return request.model_dump(mode="json", exclude_unset=True)


def _selection_input(selection: Any) -> SelectionInput:
    if isinstance(selection, SelectionAll):
        return SelectionInput("all")
    if isinstance(selection, SelectionSelected):
        return SelectionInput(
            "selected",
            pairs=tuple((pair.case_id, pair.row_id) for pair in selection.pairs),
        )
    assert isinstance(selection, SelectionFailed)
    return SelectionInput("failed", parent_run_id=selection.parent_run_id)


async def _load_plan_inputs(
    session: AsyncSession,
    *,
    system_id: str,
    build_id: str,
    environment_id: str | None,
    suite_id: str,
    suite_version: int,
    selection: Any,
    source_kind: str,
) -> tuple[
    SystemSnapshot,
    BuildSnapshot,
    EnvironmentSnapshot | None,
    SuiteVersionData,
    ParentInfo | None,
    Any,
]:
    system = await session.get(SystemModel, system_id)
    if system is None:
        raise ApiError(422, "INVALID_REFERENCE", f"被测系统不存在: {system_id}", "system_id")
    build = await session.get(BuildModel, build_id)
    if build is None:
        raise ApiError(422, "INVALID_REFERENCE", f"构建版本不存在: {build_id}", "build_id")
    if build.system_id != system_id:
        raise ApiError(422, "INVALID_REFERENCE", "构建版本不属于该被测系统", "build_id")
    environment: EnvironmentSnapshot | None = None
    capabilities = None
    if environment_id is not None:
        env_row = await session.get(EnvironmentModel, environment_id)
        if env_row is None:
            raise ApiError(
                422, "INVALID_REFERENCE", f"运行环境不存在: {environment_id}", "environment_id"
            )
        adapter = get_adapter(env_row.adapter)
        if adapter is None:
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                f"未知的适配器: {env_row.adapter}",
                "environment_id",
            )
        environment = EnvironmentSnapshot(
            id=env_row.id,
            name=env_row.name,
            adapter=env_row.adapter,
            config=env_row.config,
        )
        capabilities = adapter.capabilities()
    suite_row = await session.get(SuiteVersionModel, (suite_id, suite_version))
    if suite_row is None:
        raise ApiError(
            422,
            "INVALID_REFERENCE",
            f"测试集版本不存在: {suite_id}@{suite_version}",
            "suite",
        )
    parent_info: ParentInfo | None = None
    if isinstance(selection, SelectionFailed):
        parent_row = await session.get(RunModel, selection.parent_run_id)
        if parent_row is not None:
            failed_rows = list(
                (
                    await session.execute(
                        text(
                            """
                            SELECT DISTINCT t.case_id, t.row_id
                            FROM trials t
                            JOIN trial_results r ON r.trial_id = t.id
                            WHERE t.run_id = :run_id AND t.state = 'DONE'
                              AND r.verdict = 'FAIL'
                            ORDER BY t.case_id, t.row_id
                            """
                        ),
                        {"run_id": parent_row.id},
                    )
                ).all()
            )
            parent_info = ParentInfo(
                id=parent_row.id,
                state=parent_row.state,
                system_id=parent_row.system_id,
                suite_id=parent_row.suite_id,
                suite_version=parent_row.suite_version,
                source_kind=parent_row.source_kind,
                repeats=parent_row.repeats,
                failed_rows=tuple((row.case_id, row.row_id) for row in failed_rows),
            )
    return (
        SystemSnapshot(id=system.id, name=system.name, description=system.description),
        BuildSnapshot(
            id=build.id,
            system_id=build.system_id,
            build=build.build,
            commit=build.commit,
        ),
        environment,
        SuiteVersionData(
            id=suite_row.suite_id,
            version=suite_row.version,
            name=suite_row.name,
            spec=suite_row.spec,
        ),
        parent_info,
        capabilities,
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
    plan = run.manifest["plan"]
    environment = plan.get("environment")
    return Run.model_validate(
        {
            "id": run.id,
            "state": run.state,
            "system": {"id": plan["system"]["id"], "name": plan["system"]["name"]},
            "build": {
                "id": plan["build"]["id"],
                "build": plan["build"]["build"],
                "commit": plan["build"].get("commit"),
            },
            "environment": (
                {
                    "id": environment["id"],
                    "name": environment["name"],
                    "adapter": environment["adapter"],
                }
                if environment is not None
                else None
            ),
            "suite": {
                "id": plan["suite"]["id"],
                "version": plan["suite"]["version"],
                "name": plan["suite"]["name"],
            },
            "selection": run.manifest["selection"],
            "source": run.manifest["source"],
            "repeats": run.repeats,
            "expected": run.expected,
            "settled": int(settled or 0),
            "created_ms": run.created_ms,
            "ended_ms": run.ended_ms,
        }
    )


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


async def _insert_run_and_trials(
    session: AsyncSession,
    *,
    run_id: str,
    request_key: str,
    request_sha: str,
    system_id: str,
    build_id: str,
    environment_id: str | None,
    suite_id: str,
    suite_version: int,
    selection: Any,
    source_kind: str,
    source_label: str | None,
    repeats: int,
    expected: int,
    manifest: dict[str, Any],
    comparison_sha: str,
    trial_plans: list[tuple[str, str, str, int]],
    created_ms: int,
) -> None:
    selection_kind = manifest["selection"]["kind"]
    selection_pairs = manifest["selection"].get("pairs") if selection_kind == "selected" else None
    parent_run_id = (
        manifest["selection"].get("parent_run_id") if selection_kind == "failed" else None
    )
    session.add(
        RunModel(
            id=run_id,
            request_key=request_key,
            request_sha=request_sha,
            system_id=system_id,
            build_id=build_id,
            environment_id=environment_id,
            suite_id=suite_id,
            suite_version=suite_version,
            selection_kind=selection_kind,
            selection_pairs=selection_pairs,
            parent_run_id=parent_run_id,
            source_kind=source_kind,
            source_label=source_label,
            repeats=repeats,
            expected=expected,
            manifest=manifest,
            comparison_sha=comparison_sha,
            state="QUEUED",
            created_ms=created_ms,
            ended_ms=None,
        )
    )
    await session.flush()
    for trial_id, case_id, row_id, rep in trial_plans:
        session.add(
            TrialModel(
                id=trial_id,
                run_id=run_id,
                case_id=case_id,
                row_id=row_id,
                rep=rep,
                state="READY",
                epoch=0,
            )
        )
    await session.flush()


async def create_live_run(request: LiveRunRequest, idempotency_key: str) -> Run:
    payload = _request_payload(request)
    request_sha = canonical_sha(payload)
    existing = await _replay_or_conflict(idempotency_key, request_sha)
    if existing is not None:
        return existing

    async with async_session_factory() as session:
        (
            system,
            build,
            environment,
            suite,
            parent,
            capabilities,
        ) = await _load_plan_inputs(
            session,
            system_id=request.system_id,
            build_id=request.build_id,
            environment_id=request.environment_id,
            suite_id=request.suite.id,
            suite_version=request.suite.version,
            selection=request.selection,
            source_kind="live",
        )
    try:
        compiled = compile_run(
            system=system,
            build=build,
            environment=environment,
            suite=suite,
            selection=_selection_input(request.selection),
            source=SourceInput("live"),
            repeats=request.repeats,
            parent=parent,
            capabilities=capabilities,
            policy=CompilePolicy(
                trial_timeout_ms=settings.trial_timeout_ms,
                device=request.device,
                data_seed=request.data_seed,
            ),
        )
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc

    if not await worker_online():
        raise ApiError(503, "WORKER_OFFLINE", "Worker 不在线", retryable=True)
    await _check_storage_space()

    run_id = new_id("run")
    created = now_ms()
    trial_plans = [
        (new_id("tr"), planned.case_id, planned.row_id, planned.rep) for planned in compiled.trials
    ]
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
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
                    await _insert_run_and_trials(
                        session,
                        run_id=run_id,
                        request_key=idempotency_key,
                        request_sha=request_sha,
                        system_id=request.system_id,
                        build_id=request.build_id,
                        environment_id=request.environment_id,
                        suite_id=request.suite.id,
                        suite_version=request.suite.version,
                        selection=request.selection,
                        source_kind="live",
                        source_label=None,
                        repeats=request.repeats,
                        expected=len(compiled.trials),
                        manifest=compiled.manifest,
                        comparison_sha=compiled.comparison_sha,
                        trial_plans=trial_plans,
                        created_ms=created,
                    )
    except IntegrityError:
        replayed = await _replay_or_conflict(idempotency_key, request_sha)
        if replayed is not None:
            return replayed
        raise
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise

    replayed = await _replay_or_conflict(idempotency_key, request_sha, run_id)
    assert replayed is not None
    if local_run:
        try:
            from test_lens.tasks import execute_run

            await execute_run.kiq(run_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("enqueue hint failed for %s: %s", run_id, exc)
    return replayed


async def create_import_run(request: ImportRunRequest, idempotency_key: str) -> Run:
    payload = _request_payload(request)
    request_sha = canonical_sha(payload)
    existing = await _replay_or_conflict(idempotency_key, request_sha)
    if existing is not None:
        return existing

    async with async_session_factory() as session:
        (
            system,
            build,
            _environment,
            suite,
            parent,
            _capabilities,
        ) = await _load_plan_inputs(
            session,
            system_id=request.system_id,
            build_id=request.build_id,
            environment_id=None,
            suite_id=request.suite.id,
            suite_version=request.suite.version,
            selection=request.selection,
            source_kind="imported",
        )
    try:
        compiled = compile_run(
            system=system,
            build=build,
            environment=None,
            suite=suite,
            selection=_selection_input(request.selection),
            source=SourceInput("imported", source_label=request.source_label),
            repeats=request.repeats,
            parent=parent,
            capabilities=None,
            policy=CompilePolicy(
                trial_timeout_ms=settings.trial_timeout_ms,
                device=request.device,
                data_seed=request.data_seed,
            ),
        )
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc

    run_id = new_id("run")
    created = now_ms()
    observations = [obs.model_dump(mode="json") for obs in request.observations]
    try:
        prepared = evaluation_service.prepare_import_evaluation(
            suite.spec,
            compiled.trials,
            observations,
            run_id,
        )
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc

    trial_plans = [
        (new_id("tr"), planned.case_id, planned.row_id, planned.rep) for planned in compiled.trials
    ]
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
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
                else:
                    await _insert_run_and_trials(
                        session,
                        run_id=run_id,
                        request_key=idempotency_key,
                        request_sha=request_sha,
                        system_id=request.system_id,
                        build_id=request.build_id,
                        environment_id=None,
                        suite_id=request.suite.id,
                        suite_version=request.suite.version,
                        selection=request.selection,
                        source_kind="imported",
                        source_label=request.source_label,
                        repeats=request.repeats,
                        expected=len(compiled.trials),
                        manifest=compiled.manifest,
                        comparison_sha=compiled.comparison_sha,
                        trial_plans=trial_plans,
                        created_ms=created,
                    )
                    await evaluation_service.store_observations(
                        session, run_id, prepared.observations
                    )
                    entries = [
                        (trial_plans[index][0], result.verdict, result.reason, result.result)
                        for index, result in enumerate(prepared.results)
                    ]
                    await evaluation_service.store_trial_results(session, entries)
                    await session.execute(
                        text(
                            """
                            UPDATE trials SET state = 'DONE', lease_until_ms = NULL
                            WHERE run_id = :run_id
                            """
                        ),
                        {"run_id": run_id},
                    )
                    await session.flush()
                    from test_lens.reporting import service as reporting_service

                    await reporting_service.seal_import_run(session, run_id, now_ms())
    except IntegrityError:
        replayed = await _replay_or_conflict(idempotency_key, request_sha)
        if replayed is not None:
            return replayed
        raise
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise

    replayed = await _replay_or_conflict(idempotency_key, request_sha, run_id)
    assert replayed is not None
    return replayed


async def mark_run_terminal(
    session: AsyncSession, run_id: str, state: str, now_ms_value: int
) -> None:
    await session.execute(
        text(
            """
            UPDATE runs SET state = :state, ended_ms = :now
            WHERE id = :run_id AND state IN ('QUEUED', 'RUNNING', 'CANCELLING')
            """
        ),
        {"state": state, "now": now_ms_value, "run_id": run_id},
    )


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
                    "system": {
                        "id": run.manifest["plan"]["system"]["id"],
                        "name": run.manifest["plan"]["system"]["name"],
                    },
                    "build": {
                        "id": run.manifest["plan"]["build"]["id"],
                        "build": run.manifest["plan"]["build"]["build"],
                        "commit": run.manifest["plan"]["build"].get("commit"),
                    },
                    "environment": (
                        {
                            "id": run.manifest["plan"]["environment"]["id"],
                            "name": run.manifest["plan"]["environment"]["name"],
                            "adapter": run.manifest["plan"]["environment"]["adapter"],
                        }
                        if run.manifest["plan"].get("environment") is not None
                        else None
                    ),
                    "suite": {
                        "id": run.manifest["plan"]["suite"]["id"],
                        "version": run.manifest["plan"]["suite"]["version"],
                        "name": run.manifest["plan"]["suite"]["name"],
                    },
                    "selection": run.manifest["selection"],
                    "source": run.manifest["source"],
                    "repeats": run.repeats,
                    "expected": run.expected,
                    "settled": settled_by_run.get(run.id, 0),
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
                await set_lock_timeout(session)
                run = (
                    await session.execute(
                        select(RunModel).where(RunModel.id == run_id).with_for_update()
                    )
                ).scalar_one_or_none()
                if run is None:
                    raise ApiError(404, "NOT_FOUND", "运行不存在")
                if run.state in ("QUEUED", "RUNNING"):
                    run.state = "CANCELLING"
                    ready_ids = list(
                        (
                            await session.scalars(
                                select(TrialModel.id).where(
                                    TrialModel.run_id == run_id,
                                    TrialModel.state == "READY",
                                )
                            )
                        ).all()
                    )
                    if ready_ids:
                        result = minimal_result()
                        await evaluation_service.store_trial_results(
                            session,
                            [(trial_id, "UNKNOWN", "CANCELLED", result) for trial_id in ready_ids],
                        )
                        await session.execute(
                            text(
                                """
                                UPDATE trials
                                SET state = 'CANCELLED', lease_until_ms = NULL
                                WHERE id = ANY(:ids)
                                """
                            ),
                            {"ids": ready_ids},
                        )
    except DBAPIError as exc:
        if is_lock_error(exc):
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
        base = (
            select(TrialModel, TrialResultModel)
            .outerjoin(TrialResultModel, TrialResultModel.trial_id == TrialModel.id)
            .where(TrialModel.run_id == run_id)
        )
        count_base = (
            select(func.count())
            .select_from(TrialModel)
            .outerjoin(TrialResultModel, TrialResultModel.trial_id == TrialModel.id)
            .where(TrialModel.run_id == run_id)
        )
        if verdict is not None:
            base = base.where(TrialResultModel.verdict == verdict)
            count_base = count_base.where(TrialResultModel.verdict == verdict)
        total = await session.scalar(count_base)
        rows = list(
            (
                await session.execute(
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
                    "id": trial.id,
                    "run_id": trial.run_id,
                    "case_id": trial.case_id,
                    "row_id": trial.row_id,
                    "rep": trial.rep,
                    "epoch": trial.epoch,
                    "state": trial.state,
                    "verdict": result.verdict if result is not None else None,
                    "reason": result.reason if result is not None else None,
                }
            )
            for trial, result in rows
        ]
    return TrialList(items=items, total=int(total or 0))


async def get_trial(trial_id: str) -> TrialDetail:
    async with async_session_factory() as session:
        trial = await session.get(TrialModel, trial_id)
        if trial is None:
            raise ApiError(404, "NOT_FOUND", "试验不存在")
        run = await session.get(RunModel, trial.run_id)
        if run is None:
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        suite = await session.get(SuiteVersionModel, (run.suite_id, run.suite_version))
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
        observation_row = await session.get(
            ObservationModel, (trial.run_id, trial.case_id, trial.row_id, trial.rep)
        )
        evidence = (
            [Evidence.model_validate(item) for item in observation_row.evidence]
            if observation_row is not None and observation_row.evidence
            else []
        )
        result_row = await session.get(TrialResultModel, trial_id)
        result = (
            Result(
                facts=result_row.facts,
                checks=result_row.checks,
                source_id=result_row.source_id,
                blocked=result_row.blocked,
            )
            if result_row is not None
            else None
        )
        return TrialDetail(
            trial=Trial.model_validate(
                {
                    "id": trial.id,
                    "run_id": trial.run_id,
                    "case_id": trial.case_id,
                    "row_id": trial.row_id,
                    "rep": trial.rep,
                    "epoch": trial.epoch,
                    "state": trial.state,
                    "verdict": result_row.verdict if result_row is not None else None,
                    "reason": result_row.reason if result_row is not None else None,
                }
            ),
            row=Row.model_validate(row_data),
            result=result,
            evidence=evidence,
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
