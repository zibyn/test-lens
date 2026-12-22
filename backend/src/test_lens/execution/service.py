"""Run creation, cancellation and execution queries."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from test_lens.catalog.models import BuildModel, EnvironmentModel, SystemModel
from test_lens.config import settings
from test_lens.evaluation import service as evaluation_service
from test_lens.evaluation.models import ObservationModel, SummaryModel, TrialResultModel
from test_lens.evaluation.results import minimal_result
from test_lens.evaluation.schemas import ImportRunRequest
from test_lens.execution.adapters import get_adapter
from test_lens.execution.adapters.browser import ExecutorClientError, check_executor_ready
from test_lens.execution.heartbeat import worker_online
from test_lens.execution.models import (
    ArtifactModel,
    AttemptModel,
    BrowserSessionModel,
    RunModel,
    TrialModel,
)
from test_lens.execution.schemas import (
    TERMINAL_RUN_STATES,
    Artifact,
    Attempt,
    LiveRunRequest,
    Result,
    Run,
    RunList,
    RunListItem,
    RunOutcome,
    SelectionAll,
    SelectionFailed,
    SelectionSelected,
    Trial,
    TrialDetail,
    TrialList,
)
from test_lens.identity.ownership import require_personal, visible_clause, visible_to
from test_lens.identity.principal import Principal
from test_lens.identity.targets import TargetConfigError, parse_targets
from test_lens.reporting.comparison import compare_conditions
from test_lens.reporting.models import ReportModel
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


@dataclass(frozen=True)
class ActiveBrowserSession:
    """Owner-checked active browser session reference for live viewing."""

    session_id: str
    task_id: str
    run_id: str
    trial_id: str
    epoch: int
    deadline_ms: int
    lease_until_ms: int
    created_ms: int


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
    user_id: str,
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
        if parent_row is not None and not visible_to(parent_row.owner_user_id, user_id):
            parent_row = None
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
    return Run.model_validate(_run_fields(run, int(settled or 0)))


def _run_fields(run: RunModel, settled: int) -> dict[str, Any]:
    plan = run.manifest["plan"]
    environment = plan.get("environment")
    return {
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
        "settled": settled,
        "created_ms": run.created_ms,
        "ended_ms": run.ended_ms,
    }


async def _replay_or_conflict(
    request_key: str, request_sha: str, user_id: str, run_id: str | None = None
) -> Run | None:
    async with async_session_factory() as session:
        conditions = [RunModel.request_key == request_key]
        if run_id is not None:
            conditions.append(RunModel.id == run_id)
        run = (await session.execute(select(RunModel).where(*conditions))).scalar_one_or_none()
        if run is None:
            return None
        if not visible_to(run.owner_user_id, user_id) or run.request_sha != request_sha:
            raise ApiError(
                409,
                "IDEMPOTENCY_CONFLICT",
                "幂等键已被不同请求使用",
                "Idempotency-Key",
            )
        return await _run_response(session, run)


async def open_browser_session(
    *,
    session_id: str,
    task_id: str,
    run_id: str,
    trial_id: str,
    owner_user_id: str | None,
    epoch: int,
    deadline_ms: int,
    lease_until_ms: int,
    created_ms: int,
) -> None:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await session.execute(
                    text(
                        """
                        INSERT INTO browser_sessions
                            (session_id, task_id, run_id, trial_id, owner_user_id,
                             epoch, deadline_ms, lease_until_ms, created_ms)
                        VALUES (:session_id, :task_id, :run_id, :trial_id, :owner_user_id,
                                :epoch, :deadline_ms, :lease_until_ms, :created_ms)
                        """
                    ),
                    {
                        "session_id": session_id,
                        "task_id": task_id,
                        "run_id": run_id,
                        "trial_id": trial_id,
                        "owner_user_id": owner_user_id,
                        "epoch": epoch,
                        "deadline_ms": deadline_ms,
                        "lease_until_ms": lease_until_ms,
                        "created_ms": created_ms,
                    },
                )
    except (IntegrityError, DBAPIError) as exc:
        logger.warning("register browser session failed for %s: %s", session_id, exc)


async def touch_browser_session(
    session_id: str, epoch: int, deadline_ms: int, lease_until_ms: int, now_ms_value: int
) -> bool:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                result = await session.execute(
                    text(
                        """
                        UPDATE browser_sessions
                        SET deadline_ms = :deadline_ms, lease_until_ms = :lease_until_ms
                        WHERE session_id = :session_id AND epoch = :epoch
                          AND ended_ms IS NULL
                        """
                    ),
                    {
                        "deadline_ms": deadline_ms,
                        "lease_until_ms": lease_until_ms,
                        "session_id": session_id,
                        "epoch": epoch,
                    },
                )
                return getattr(result, "rowcount", 0) == 1
    except DBAPIError as exc:
        logger.warning("touch browser session failed for %s: %s", session_id, exc)
        return False


async def close_browser_session(
    session_id: str, epoch: int, now_ms_value: int, reason: str
) -> None:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await session.execute(
                    text(
                        """
                        UPDATE browser_sessions
                        SET ended_ms = :now, end_reason = :reason
                        WHERE session_id = :session_id AND epoch = :epoch
                          AND ended_ms IS NULL
                        """
                    ),
                    {
                        "now": now_ms_value,
                        "reason": reason,
                        "session_id": session_id,
                        "epoch": epoch,
                    },
                )
    except DBAPIError as exc:
        logger.warning("close browser session failed for %s: %s", session_id, exc)


async def get_active_browser_session(session_id: str, principal: Principal) -> ActiveBrowserSession:
    """Owner-checked lookup of an active browser session; never exposes executor secrets."""
    current = now_ms()
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(BrowserSessionModel, RunModel, TrialModel)
                .join(RunModel, RunModel.id == BrowserSessionModel.run_id)
                .join(TrialModel, TrialModel.id == BrowserSessionModel.trial_id)
                .where(BrowserSessionModel.session_id == session_id)
            )
        ).first()
    if row is None:
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    record, run, trial = row
    if (
        record.owner_user_id != principal.user_id
        or record.ended_ms is not None
        or record.lease_until_ms <= current
        or record.deadline_ms <= current
        or run.state not in ("QUEUED", "RUNNING")
        or trial.state != "RUNNING"
        or trial.epoch != record.epoch
        or record.task_id != f"{run.id}:{trial.id}"
    ):
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    return ActiveBrowserSession(
        session_id=record.session_id,
        task_id=record.task_id,
        run_id=record.run_id,
        trial_id=record.trial_id,
        epoch=record.epoch,
        deadline_ms=record.deadline_ms,
        lease_until_ms=record.lease_until_ms,
        created_ms=record.created_ms,
    )


async def get_active_browser_session_for_trial(
    trial_id: str, principal: Principal
) -> ActiveBrowserSession:
    """Owner-checked lookup of the active browser session for a running trial."""
    current = now_ms()
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(BrowserSessionModel, RunModel, TrialModel)
                .join(RunModel, RunModel.id == BrowserSessionModel.run_id)
                .join(TrialModel, TrialModel.id == BrowserSessionModel.trial_id)
                .where(
                    BrowserSessionModel.trial_id == trial_id,
                    BrowserSessionModel.ended_ms.is_(None),
                    BrowserSessionModel.lease_until_ms > current,
                    BrowserSessionModel.deadline_ms > current,
                )
                .order_by(BrowserSessionModel.created_ms.desc())
            )
        ).first()
    if row is None:
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    record, run, trial = row
    if (
        record.owner_user_id != principal.user_id
        or run.state not in ("QUEUED", "RUNNING")
        or trial.state != "RUNNING"
        or trial.epoch != record.epoch
        or record.task_id != f"{run.id}:{trial.id}"
    ):
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    return ActiveBrowserSession(
        session_id=record.session_id,
        task_id=record.task_id,
        run_id=record.run_id,
        trial_id=record.trial_id,
        epoch=record.epoch,
        deadline_ms=record.deadline_ms,
        lease_until_ms=record.lease_until_ms,
        created_ms=record.created_ms,
    )


async def get_active_browser_session_for_run(
    run_id: str, principal: Principal
) -> ActiveBrowserSession:
    """Owner-checked lookup of the active browser session for a running run."""
    current = now_ms()
    async with async_session_factory() as session:
        row = (
            await session.execute(
                select(BrowserSessionModel, RunModel, TrialModel)
                .join(RunModel, RunModel.id == BrowserSessionModel.run_id)
                .join(TrialModel, TrialModel.id == BrowserSessionModel.trial_id)
                .where(
                    BrowserSessionModel.run_id == run_id,
                    BrowserSessionModel.ended_ms.is_(None),
                    BrowserSessionModel.lease_until_ms > current,
                    BrowserSessionModel.deadline_ms > current,
                )
                .order_by(BrowserSessionModel.created_ms.desc())
            )
        ).first()
    if row is None:
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    record, run, trial = row
    if (
        record.owner_user_id != principal.user_id
        or run.state not in ("QUEUED", "RUNNING")
        or trial.state != "RUNNING"
        or trial.epoch != record.epoch
        or record.task_id != f"{run.id}:{trial.id}"
    ):
        raise ApiError(404, "NOT_FOUND", "浏览器会话不存在或已结束")
    return ActiveBrowserSession(
        session_id=record.session_id,
        task_id=record.task_id,
        run_id=record.run_id,
        trial_id=record.trial_id,
        epoch=record.epoch,
        deadline_ms=record.deadline_ms,
        lease_until_ms=record.lease_until_ms,
        created_ms=record.created_ms,
    )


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
    owner_user_id: str | None,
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
            owner_user_id=owner_user_id,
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


async def _resolve_browser_target(
    build: BuildSnapshot, config: dict[str, Any], principal: Principal
) -> dict[str, Any]:
    target_id = config.get("target_id") if isinstance(config, dict) else None
    try:
        targets = parse_targets(settings.browser_targets)
    except TargetConfigError as exc:
        raise ApiError(503, "CONFIGURATION_ERROR", "站点配置无效", "environment_id") from exc
    target = next((item for item in targets if item.id == target_id), None)
    if target is None:
        raise ApiError(422, "TARGET_NOT_CONFIGURED", "浏览器环境关联的站点未配置", "environment_id")
    if principal.user_id not in target.allowed_users:
        raise ApiError(403, "TARGET_NOT_AUTHORIZED", "无权访问该站点", "environment_id")
    if (target.system_id is not None and build.system_id != target.system_id) or (
        target.build_id is not None and build.id != target.build_id
    ):
        raise ApiError(422, "BUILD_TARGET_MISMATCH", "已登记构建与站点不符", "build_id")
    try:
        versions = await asyncio.to_thread(check_executor_ready)
    except ExecutorClientError as exc:
        raise ApiError(
            503, "EXECUTOR_NOT_READY", exc.message, "environment_id", retryable=True
        ) from exc
    return {
        "id": target.id,
        "policy_version": target.policy_version(),
        "policy": target.hosted_policy(),
        "executor_version": versions["executor_version"],
        "browser_version": versions["browser_version"],
    }


async def create_live_run(
    request: LiveRunRequest, idempotency_key: str, principal: Principal
) -> Run:
    payload = _request_payload(request)
    request_sha = canonical_sha(payload)
    existing = await _replay_or_conflict(idempotency_key, request_sha, principal.user_id)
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
            user_id=principal.user_id,
        )
    target_snapshot: dict[str, Any] | None = None
    if environment is not None and environment.adapter == "browser":
        target_snapshot = await _resolve_browser_target(build, environment.config, principal)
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
            target=target_snapshot,
            owner_user_id=principal.user_id,
        )
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc

    if environment is not None and environment.adapter == "catalog":
        from test_lens.execution.adapters.catalog import catalog_target_for

        try:
            target = catalog_target_for(build.id)
        except ValueError as exc:
            raise ApiError(422, "TARGET_CONFIG_INVALID", str(exc), "build_id") from exc
        if target is None:
            raise ApiError(
                422,
                "TARGET_NOT_CONFIGURED",
                "该构建未配置受信任的构建历史目标",
                "build_id",
            )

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
                    if (
                        not visible_to(raced.owner_user_id, principal.user_id)
                        or raced.request_sha != request_sha
                    ):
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
                        owner_user_id=principal.user_id,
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
        replayed = await _replay_or_conflict(idempotency_key, request_sha, principal.user_id)
        if replayed is not None:
            return replayed
        raise
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise

    replayed = await _replay_or_conflict(idempotency_key, request_sha, principal.user_id, run_id)
    assert replayed is not None
    if local_run:
        try:
            from test_lens.tasks import execute_run

            await execute_run.kiq(run_id)
        except Exception as exc:  # noqa: BLE001
            logger.warning("enqueue hint failed for %s: %s", run_id, exc)
    return replayed


async def create_import_run(
    request: ImportRunRequest, idempotency_key: str, principal: Principal
) -> Run:
    payload = _request_payload(request)
    request_sha = canonical_sha(payload)
    existing = await _replay_or_conflict(idempotency_key, request_sha, principal.user_id)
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
            user_id=principal.user_id,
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
            owner_user_id=principal.user_id,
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
                    if (
                        not visible_to(raced.owner_user_id, principal.user_id)
                        or raced.request_sha != request_sha
                    ):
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
                        owner_user_id=principal.user_id,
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
        replayed = await _replay_or_conflict(idempotency_key, request_sha, principal.user_id)
        if replayed is not None:
            return replayed
        raise
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise

    replayed = await _replay_or_conflict(idempotency_key, request_sha, principal.user_id, run_id)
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
    baseline_for: str | None = None,
    *,
    principal: Principal,
) -> RunList:
    async with async_session_factory() as session:
        filters = [visible_clause(RunModel.owner_user_id, principal.user_id)]
        if suite_id is not None:
            filters.append(RunModel.suite_id == suite_id)
        if state is not None:
            filters.append(RunModel.state == state)
        candidate = None
        if baseline_for is not None:
            candidate = await session.get(RunModel, baseline_for)
            if candidate is None or not visible_to(candidate.owner_user_id, principal.user_id):
                raise ApiError(404, "NOT_FOUND", "候选运行不存在", "baseline_for")
            if candidate.state not in TERMINAL_RUN_STATES:
                raise ApiError(409, "REPORT_PENDING", "候选运行尚未封存", retryable=True)
            filters.extend((RunModel.state == "FINISHED", RunModel.id != baseline_for))
        total = await session.scalar(select(func.count()).select_from(RunModel).where(*filters))
        settled = (
            select(func.count())
            .select_from(TrialModel)
            .where(
                TrialModel.run_id == RunModel.id,
                TrialModel.state.in_(("DONE", "CANCELLED")),
            )
            .scalar_subquery()
        )
        rows = await session.execute(
            select(RunModel, settled, ReportModel.gate_decision, SummaryModel.totals)
            .outerjoin(ReportModel, ReportModel.run_id == RunModel.id)
            .outerjoin(SummaryModel, SummaryModel.run_id == RunModel.id)
            .where(*filters)
            .order_by(RunModel.created_ms.desc(), RunModel.id.asc())
            .offset(offset)
            .limit(limit)
        )
        items = []
        for run, count, gate, totals in rows:
            outcome = None
            if gate is not None and totals is not None:
                outcome = RunOutcome(
                    decision=gate["decision"],
                    passed=totals["passed"],
                    failed=totals["failed"],
                    unknown=totals["unknown"],
                )
            mismatches = []
            if candidate is not None:
                mismatches = [
                    difference["label"]
                    for difference in compare_conditions(candidate.manifest, run.manifest)
                ]
            items.append(
                RunListItem(**_run_fields(run, count), outcome=outcome, mismatches=mismatches)
            )
    return RunList(items=items, total=int(total or 0))


async def get_run(run_id: str, principal: Principal) -> Run:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None or not visible_to(run.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        return await _run_response(session, run)


async def cancel_run(run_id: str, principal: Principal) -> Run:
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
                require_personal(run.owner_user_id, principal.user_id, "运行不存在")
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
    from test_lens.reporting import service as reporting_service

    try:
        await reporting_service.finalize_run(run_id, now_ms())
    except Exception:  # noqa: BLE001 - worker will retry finalization
        logger.warning("cancel finalize failed for %s", run_id)
    try:
        from test_lens.tasks import execute_run

        await execute_run.kiq(run_id)
    except Exception:  # noqa: BLE001
        pass
    return await get_run(run_id, principal)


async def list_trials(
    run_id: str,
    offset: int,
    limit: int,
    verdict: str | None,
    principal: Principal,
) -> TrialList:
    async with async_session_factory() as session:
        run = await session.get(RunModel, run_id)
        if run is None or not visible_to(run.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "运行不存在")
        suite = await session.get(SuiteVersionModel, (run.suite_id, run.suite_version))
        row_map: dict[tuple[str, str], dict[str, Any]] = {}
        if suite is not None:
            for test_case in suite.spec.get("cases", []):
                for row in test_case.get("rows", []):
                    row_map[(test_case["id"], row["id"])] = row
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
                    "row": row_map.get((trial.case_id, trial.row_id)),
                    "result": (
                        {
                            "facts": result.facts,
                            "checks": result.checks,
                            "source_id": result.source_id,
                            "blocked": result.blocked,
                        }
                        if result is not None
                        else None
                    ),
                }
            )
            for trial, result in rows
        ]
    return TrialList(items=items, total=int(total or 0))


async def get_trial(trial_id: str, principal: Principal) -> TrialDetail:
    async with async_session_factory() as session:
        trial = await session.get(TrialModel, trial_id)
        if trial is None:
            raise ApiError(404, "NOT_FOUND", "试验不存在")
        run = await session.get(RunModel, trial.run_id)
        if run is None or not visible_to(run.owner_user_id, principal.user_id):
            raise ApiError(404, "NOT_FOUND", "试验不存在")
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
        parsed_row = Row.model_validate(row_data)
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
                    "row": parsed_row,
                    "result": result.model_dump() if result is not None else None,
                }
            ),
            row=parsed_row,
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


@dataclass(frozen=True)
class ArtifactContent:
    body: bytes
    media_type: str
    filename: str


async def get_artifact_content(artifact_id: str, principal: Principal) -> ArtifactContent:
    from test_lens.exploration.models import ExplorationArtifactModel, ExplorationRequestModel

    async with async_session_factory() as session:
        artifact = await session.get(ArtifactModel, artifact_id)
        if artifact is not None:
            trial = await session.get(TrialModel, artifact.trial_id)
            run = await session.get(RunModel, trial.run_id) if trial is not None else None
            if run is None or not visible_to(run.owner_user_id, principal.user_id):
                artifact = None
        if artifact is None:
            exploration_artifact = await session.get(ExplorationArtifactModel, artifact_id)
            if exploration_artifact is not None:
                request = await session.get(
                    ExplorationRequestModel, exploration_artifact.request_id
                )
                if request is None or not visible_to(request.owner_user_id, principal.user_id):
                    exploration_artifact = None
                else:
                    artifact = exploration_artifact
    if artifact is None:
        raise ApiError(404, "NOT_FOUND", "附件不存在")
    retention_ms = max(0, settings.evidence_retention_days) * 24 * 60 * 60 * 1000
    if retention_ms and now_ms() - artifact.created_ms > retention_ms:
        raise ApiError(410, "EVIDENCE_EXPIRED", "附件已超过部署保留期限，无法回读")
    try:
        body = await storage.get_bytes(artifact.object_key)
    except Exception as exc:  # noqa: BLE001
        logger.warning("artifact fetch failed for %s: %s", artifact_id, type(exc).__name__)
        raise ApiError(410, "EVIDENCE_EXPIRED", "附件已过期或已被清理，无法回读") from exc
    digest = hashlib.sha256(body).hexdigest()
    if len(body) != artifact.bytes or digest != artifact.sha256:
        raise ApiError(409, "EVIDENCE_CORRUPT", "附件摘要不匹配，证据不可复核")
    extension = {
        "image/png": "png",
        "image/jpeg": "jpg",
        "application/json": "json",
        "text/plain": "txt",
    }.get(artifact.media_type, "bin")
    return ArtifactContent(
        body=body,
        media_type=artifact.media_type,
        filename=f"{artifact.id}.{extension}",
    )


async def get_artifact(artifact_id: str, principal: Principal) -> bytes:
    return (await get_artifact_content(artifact_id, principal)).body
