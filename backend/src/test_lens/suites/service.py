"""Suite version storage, draft storage and queries."""

from __future__ import annotations

import re
from typing import Any, Literal, cast

from pydantic import ValidationError
from sqlalchemy import func, select, text
from sqlalchemy.exc import DBAPIError, IntegrityError

from test_lens.evaluation.results import evaluate_observation, normalize_observations
from test_lens.evaluation.schemas import Observation
from test_lens.exploration.service import (
    require_confirmed_source,
    require_replay_source,
    validate_source_records,
)
from test_lens.identity.principal import Principal
from test_lens.shared.canonical import canonical_json, canonical_sha
from test_lens.shared.clock import now_ms
from test_lens.shared.db import async_session_factory, is_lock_error, set_lock_timeout
from test_lens.shared.errors import ApiError, CompileError
from test_lens.shared.ids import new_id
from test_lens.shared.schemas import ID_PATTERN
from test_lens.suites.models import SuiteDraftModel, SuiteModel, SuiteVersionModel
from test_lens.suites.registry import (
    MAX_FILL_VALUE_LENGTH,
    MAX_OPTION_TEXT_LENGTH,
    valid_key_sequence,
)
from test_lens.suites.schemas import (
    ChecklistDraftContent,
    ChecklistSuiteDraft,
    CreateSuiteDraft,
    DiscoveryCheckDraft,
    DiscoveryDraftContent,
    DiscoverySuiteDraft,
    DraftKind,
    ExecutionBinding,
    ManualDraftContent,
    ManualSuiteDraft,
    PreviewCheck,
    PreviewGap,
    PreviewSuiteDraft,
    PublishSuiteDraft,
    SaveSuiteVersion,
    SuiteDefinition,
    SuiteDetail,
    SuiteDraft,
    SuiteDraftList,
    SuiteDraftPreview,
    SuiteList,
    SuiteListItem,
    SuiteVersion,
    SuiteVersionRef,
    SuiteVersionSummary,
    UpdateSuiteDraft,
    VersionSource,
)
from test_lens.suites.validation import validate_suite

CHECKLIST_CASE_ID = "history"
CHECKLIST_CASE_NAME = "按编号核对被测版本历史"
CHECKLIST_LOOKUP_STEP_ID = "lookup"
CHECKLIST_LOOKUP_USES = "catalog.lookup@1"
CHECKLIST_LOOKUP_TIMEOUT_MS = 10_000
FACT_ID_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
FACT_TYPES = frozenset({"int", "str", "bool", "number", "scalar", "json"})
MAX_SAFE_INTEGER = 9007199254740991
MAX_DRAFT_CONTENT_BYTES = 100_000


def _translate_compile_error(exc: CompileError) -> ApiError:
    return ApiError(422, exc.code, exc.message, exc.field)


def _invalid(field: str | None, message: str, code: str = "VALIDATION_ERROR") -> ApiError:
    return ApiError(422, code, message, field)


def _source_of(row: SuiteVersionModel) -> VersionSource | None:
    if row.source_exploration_id is None or row.source_review_id is None:
        return None
    return VersionSource(
        exploration_id=row.source_exploration_id,
        review_id=row.source_review_id,
    )


async def _validate_draft_source(
    session,
    source: VersionSource | None,
    content: Any,
) -> None:
    if source is None:
        return
    if isinstance(content, DiscoveryDraftContent) and content.binding == "steps":
        await require_replay_source(session, source.exploration_id, source.review_id)
    else:
        await validate_source_records(session, source.exploration_id, source.review_id)


async def _validate_discovery_source(
    session,
    source: VersionSource | None,
    spec: SuiteDefinition,
) -> None:
    if source is None:
        return
    if spec.execution_binding is ExecutionBinding.STEPS:
        await require_replay_source(session, source.exploration_id, source.review_id)
    else:
        await require_confirmed_source(session, source.exploration_id, source.review_id)
    goal = spec.goal
    if not isinstance(goal, str) or not goal.strip():
        raise ApiError(422, "VALIDATION_ERROR", "从发现发布时必须明确任务目标", "spec.goal")
    if spec.execution_binding is None:
        raise ApiError(
            422, "VALIDATION_ERROR", "从发现发布时必须选择受信任执行绑定", "spec.execution_binding"
        )


def _validate_execution_binding(spec: SuiteDefinition) -> None:
    binding = spec.execution_binding
    if binding is None:
        return
    for case in spec.cases:
        has_steps = len(case.steps) > 0
        has_sources = len(case.sources) > 0
        if binding is ExecutionBinding.EXTERNAL_SOURCES and (has_steps or not has_sources):
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                "用例必须声明外部事实来源以匹配执行绑定",
                "spec.execution_binding",
            )
        if binding is ExecutionBinding.STEPS and not has_steps:
            raise ApiError(
                422,
                "VALIDATION_ERROR",
                "用例必须声明已注册执行步骤以匹配执行绑定",
                "spec.execution_binding",
            )


async def _replay_version(session, key: str, request_sha: str) -> SuiteVersionRef | None:
    row = (
        await session.execute(select(SuiteVersionModel).where(SuiteVersionModel.request_key == key))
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
    return SuiteVersionRef(id=row.suite_id, version=row.version)


async def _validate_publish(
    session,
    spec_model: SuiteDefinition,
    spec: dict[str, Any],
    source: VersionSource | None,
) -> None:
    try:
        validate_suite(spec)
    except CompileError as exc:
        raise _translate_compile_error(exc) from exc
    _validate_execution_binding(spec_model)
    await _validate_discovery_source(session, source, spec_model)


async def _insert_version_locked(
    session,
    *,
    suite_id: str,
    expected_version: int,
    spec: dict[str, Any],
    source: VersionSource | None,
    idempotency_key: str | None,
    request_sha: str,
    created_ms: int,
) -> SuiteVersionRef:
    current = await session.scalar(
        text("SELECT COALESCE(MAX(version), 0) FROM suite_versions WHERE suite_id = :id"),
        {"id": suite_id},
    )
    if int(current or 0) != expected_version:
        raise ApiError(409, "VERSION_CONFLICT", "测试集已被更新", "expected_version")
    version = expected_version + 1
    if version == 1:
        exists = await session.get(SuiteModel, suite_id)
        if exists is None:
            session.add(SuiteModel(id=suite_id, created_ms=created_ms))
            await session.flush()
    session.add(
        SuiteVersionModel(
            suite_id=suite_id,
            version=version,
            name=spec["name"],
            spec=spec,
            source_exploration_id=source.exploration_id if source else None,
            source_review_id=source.review_id if source else None,
            request_key=idempotency_key,
            request_sha=request_sha if idempotency_key is not None else None,
            created_ms=created_ms,
        )
    )
    await session.flush()
    return SuiteVersionRef(id=suite_id, version=version)


async def save_suite_version(
    suite_id: str,
    payload: SaveSuiteVersion,
    idempotency_key: str | None,
    principal: Principal,
) -> SuiteVersionRef:
    spec_model = payload.spec
    spec = spec_model.model_dump(mode="json", by_alias=True, exclude_unset=True)
    request_sha = canonical_sha(
        {"suite_id": suite_id, **payload.model_dump(mode="json", by_alias=True)}
    )
    if idempotency_key is not None:
        async with async_session_factory() as session:
            replayed = await _replay_version(session, idempotency_key, request_sha)
        if replayed is not None:
            return replayed
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await session.execute(
                    text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
                    {"key": f"suite:{suite_id}"},
                )
                if idempotency_key is not None:
                    replayed = await _replay_version(session, idempotency_key, request_sha)
                    if replayed is not None:
                        return replayed
                await _validate_publish(session, spec_model, spec, payload.source)
                return await _insert_version_locked(
                    session,
                    suite_id=suite_id,
                    expected_version=payload.expected_version,
                    spec=spec,
                    source=payload.source,
                    idempotency_key=idempotency_key,
                    request_sha=request_sha,
                    created_ms=created,
                )
    except IntegrityError as exc:
        if idempotency_key is not None:
            async with async_session_factory() as session:
                replayed = await _replay_version(session, idempotency_key, request_sha)
            if replayed is not None:
                return replayed
        raise ApiError(409, "VERSION_CONFLICT", "测试集已被更新", "expected_version") from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


def _validate_stored_content(model_cls, wire: dict[str, Any]):
    try:
        return model_cls.model_validate(wire)
    except ValidationError as exc:
        first = exc.errors()[0]
        location = ".".join(str(part) for part in first.get("loc", ()))
        field = f"content.{location}" if location else "content"
        raise _invalid(field, str(first.get("msg", "草稿内容无效"))) from exc


def _compile_checklist_draft(
    content_wire: dict[str, Any],
) -> tuple[SuiteDefinition, dict[str, Any]]:
    content = _validate_stored_content(ChecklistDraftContent, content_wire)
    name = content.name.strip()
    if not name:
        raise _invalid("content.name", "请填写测试集名称")
    goal = content.goal.strip()
    if not goal:
        raise _invalid("content.goal", "请填写测试目标")
    if not content.samples:
        raise _invalid("content.samples", "请至少添加一个样例")
    seen: set[str] = set()
    rows: list[dict[str, Any]] = []
    for index, sample in enumerate(content.samples):
        row_id = sample.id.strip()
        if not row_id:
            raise _invalid(f"content.samples[{index}].id", "请填写样例 ID")
        if re.fullmatch(ID_PATTERN, row_id) is None:
            raise _invalid(
                f"content.samples[{index}].id",
                "样例 ID 需以字母开头，仅包含字母、数字、下划线或短横线",
            )
        if row_id in seen:
            raise _invalid(f"content.samples[{index}].id", f"重复的样例 ID：{row_id}")
        seen.add(row_id)
        system_id = sample.systemId.strip()
        if not system_id:
            raise _invalid(f"content.samples[{index}].systemId", "请填写在什么系统查")
        if re.fullmatch(ID_PATTERN, system_id) is None:
            raise _invalid(
                f"content.samples[{index}].systemId",
                "系统 ID 需以字母开头，仅包含字母、数字、下划线或短横线",
            )
        build_id = sample.buildId.strip()
        if not build_id:
            raise _invalid(f"content.samples[{index}].buildId", "请填写查哪个编号")
        if re.fullmatch(ID_PATTERN, build_id) is None:
            raise _invalid(
                f"content.samples[{index}].buildId",
                "编号需以字母开头，仅包含字母、数字、下划线或短横线",
            )
        expected_build = sample.expectedBuild.strip()
        if not expected_build:
            raise _invalid(f"content.samples[{index}].expectedBuild", "请填写期望的版本号")
        rows.append(
            {
                "id": row_id,
                "values": {
                    "system_id": system_id,
                    "build_id": build_id,
                    "expected_build": expected_build,
                },
            }
        )
    spec_wire: dict[str, Any] = {
        "name": name,
        "goal": goal,
        "execution_binding": "steps",
        "cases": [
            {
                "id": CHECKLIST_CASE_ID,
                "name": CHECKLIST_CASE_NAME,
                "rows": rows,
                "steps": [
                    {
                        "id": CHECKLIST_LOOKUP_STEP_ID,
                        "uses": CHECKLIST_LOOKUP_USES,
                        "role": "reader",
                        "args": {
                            "system_id": {"$": "row.system_id"},
                            "build_id": {"$": "row.build_id"},
                        },
                        "timeout_ms": CHECKLIST_LOOKUP_TIMEOUT_MS,
                    }
                ],
                "checks": [
                    {
                        "id": "found",
                        "actual": "facts.lookup.found",
                        "op": "eq",
                        "expected": True,
                        "block": True,
                    },
                    {
                        "id": "build_matches",
                        "actual": "facts.lookup.build",
                        "op": "eq",
                        "expected": {"$": "row.expected_build"},
                        "block": True,
                    },
                ],
            }
        ],
    }
    try:
        spec_model = SuiteDefinition.model_validate(spec_wire)
    except ValidationError as exc:
        first = exc.errors()[0]
        field = "spec." + ".".join(str(part) for part in first.get("loc", ()))
        raise _invalid(field, str(first.get("msg", "清单定义无效"))) from exc
    return spec_model, spec_model.model_dump(mode="json", by_alias=True, exclude_unset=True)


def _parse_discovery_literal(kind: str, raw: str, field: str) -> Any:
    if kind == "text":
        return raw
    if kind == "bool":
        if raw in ("true", "false"):
            return raw == "true"
        raise _invalid(field, "布尔值只能是 true 或 false")
    if re.fullmatch(r"-?\d+", raw.strip()) is None:
        raise _invalid(field, "整数输入必须是整数")
    parsed = int(raw.strip())
    if abs(parsed) > MAX_SAFE_INTEGER:
        raise _invalid(field, "整数超出安全范围")
    return parsed


HOSTED_ROLES = frozenset(
    {"button", "link", "summary", "checkbox", "radio", "tab", "menuitem", "textbox"}
)
TESTID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")
STEP_TIMEOUT_MS = {
    "open": 30_000,
    "click": 15_000,
    "read": 15_000,
    "fill": 15_000,
    "press": 15_000,
    "select": 15_000,
    "check": 15_000,
    "hover": 15_000,
    "wait": 15_000,
}


def _valid_internal_path(value: str) -> bool:
    return (
        bool(value)
        and len(value) <= 2048
        and value.startswith("/")
        and not value.startswith("//")
        and "\\" not in value
        and "://" not in value
        and not any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
    )


def _compile_discovery_rows(
    content: DiscoveryDraftContent, *, require_fields: bool
) -> tuple[list[dict[str, Any]], set[str]]:
    if not content.rows:
        raise _invalid("content.rows", "至少需要一行输入")
    built_rows: list[dict[str, Any]] = []
    seen_row_ids: set[str] = set()
    row_keys: set[str] = set()
    for row_index, row in enumerate(content.rows):
        row_id = row.id.strip()
        if re.fullmatch(ID_PATTERN, row_id) is None:
            raise _invalid("content.rows", f"第 {row_index + 1} 行 ID 无效")
        if row_id in seen_row_ids:
            raise _invalid("content.rows", f"重复的样例 ID：{row_id}")
        seen_row_ids.add(row_id)
        if require_fields and not row.fields:
            raise _invalid("content.rows", f"第 {row_index + 1} 行至少填写一个输入字段")
        values: dict[str, Any] = {}
        for field in row.fields:
            key = field.key.strip()
            if FACT_ID_PATTERN.fullmatch(key) is None:
                raise _invalid("content.rows", f"第 {row_index + 1} 行包含无效输入字段名")
            if key in values:
                raise _invalid("content.rows", f"第 {row_index + 1} 行包含重复输入字段 {key}")
            values[key] = _parse_discovery_literal(
                field.type, field.value, f"content.rows[{row_index}].fields"
            )
            row_keys.add(key)
        built_rows.append({"id": row_id, "values": values})
    return built_rows, row_keys


def _validate_discovery_check_ids(content: DiscoveryDraftContent) -> None:
    if not content.checks:
        raise _invalid("content.checks", "至少需要一项检查项")
    check_ids: set[str] = set()
    for check_index, check in enumerate(content.checks):
        check_id = check.id.strip()
        if re.fullmatch(ID_PATTERN, check_id) is None or check_id.startswith("sys_"):
            raise _invalid(
                "content.checks",
                f"第 {check_index + 1} 项检查项 ID 无效（不能以 sys_ 开头）",
            )
        if check_id in check_ids:
            raise _invalid("content.checks", f"重复的检查项 ID：{check_id}")
        check_ids.add(check_id)


def _prepare_discovery_header(content: DiscoveryDraftContent) -> tuple[str, str, str, str]:
    name = content.name.strip()
    if not name:
        raise _invalid("content.name", "请填写任务名称")
    goal = content.goal.strip()
    if not goal:
        raise _invalid("content.goal", "请填写任务目标")
    case_id = content.caseId.strip()
    if not case_id:
        raise _invalid("content.caseId", "请填写用例 ID")
    if re.fullmatch(ID_PATTERN, case_id) is None:
        raise _invalid("content.caseId", "用例 ID 格式无效")
    case_name = content.caseName.strip()
    if not case_name:
        raise _invalid("content.caseName", "请填写用例名称")
    return name, goal, case_id, case_name


def _parse_discovery_check_expected(
    check: DiscoveryCheckDraft,
    check_index: int,
    built_rows: list[dict[str, Any]],
    row_keys: set[str],
) -> Any:
    if check.expectedMode == "row":
        key = check.expectedRowKey.strip()
        if not key or key not in row_keys:
            raise _invalid("content.checks", f"第 {check_index + 1} 项检查项需选择输入列")
        return {"$": f"row.{key}"}
    expected = _parse_discovery_literal(
        check.expectedType,
        check.expectedLiteral,
        f"content.checks[{check_index}].expectedLiteral",
    )
    if check.op in ("gte", "lte") and type(expected) is not int:
        raise _invalid(
            "content.checks",
            f"第 {check_index + 1} 项检查项使用 {check.op} 时预期应为整数",
        )
    return expected


def _validate_spec_wire(spec_wire: dict[str, Any]) -> tuple[SuiteDefinition, dict[str, Any]]:
    try:
        spec_model = SuiteDefinition.model_validate(spec_wire)
    except ValidationError as exc:
        first = exc.errors()[0]
        field = "spec." + ".".join(str(part) for part in first.get("loc", ()))
        raise _invalid(field, str(first.get("msg", "草稿定义无效"))) from exc
    return spec_model, spec_model.model_dump(mode="json", by_alias=True, exclude_unset=True)


def _compile_external_discovery_draft(
    content: DiscoveryDraftContent,
) -> tuple[SuiteDefinition, dict[str, Any]]:
    name, goal, case_id, case_name = _prepare_discovery_header(content)
    if content.binding != "external_sources":
        raise _invalid("content.binding", "请选择受信任执行绑定")
    built_rows, row_keys = _compile_discovery_rows(content, require_fields=True)
    if not content.sources:
        raise _invalid("content.sources", "至少声明一个外部事实来源")
    built_sources: dict[str, dict[str, str]] = {}
    fact_options: set[str] = set()
    for source_index, source in enumerate(content.sources):
        source_name = source.name.strip()
        if FACT_ID_PATTERN.fullmatch(source_name) is None:
            raise _invalid("content.sources", f"第 {source_index + 1} 个来源名无效")
        if source_name in built_sources:
            raise _invalid("content.sources", f"重复的来源名：{source_name}")
        if not source.fields:
            raise _invalid(
                "content.sources", f"来源 {source_name or source_index + 1} 至少声明一个字段"
            )
        fields: dict[str, str] = {}
        for field in source.fields:
            field_name = field.name.strip()
            if FACT_ID_PATTERN.fullmatch(field_name) is None:
                raise _invalid(
                    "content.sources",
                    f"来源 {source_name or source_index + 1} 存在无效字段名",
                )
            if field_name in fields:
                raise _invalid(
                    "content.sources",
                    f"来源 {source_name or source_index + 1} 包含重复字段 {field_name}",
                )
            if field.type not in FACT_TYPES:
                raise _invalid(
                    "content.sources",
                    f"来源 {source_name or source_index + 1} 存在未知字段类型 {field.type}",
                )
            fields[field_name] = field.type
            fact_options.add(f"facts.{source_name}.{field_name}")
        built_sources[source_name] = fields

    _validate_discovery_check_ids(content)
    built_checks: list[dict[str, Any]] = []
    for check_index, check in enumerate(content.checks):
        check_id = check.id.strip()
        if check.actual not in fact_options:
            raise _invalid("content.checks", f"第 {check_index + 1} 项检查项需选择已声明的事实字段")
        expected = _parse_discovery_check_expected(check, check_index, built_rows, row_keys)
        built_checks.append(
            {
                "id": check_id,
                "actual": check.actual,
                "op": check.op,
                "expected": expected,
                "block": check.block,
                **(
                    {"depends_on_window": check.dependsOnWindow}
                    if check.dependsOnWindow is not None
                    else {}
                ),
            }
        )
    spec_wire = {
        "name": name,
        "goal": goal,
        "execution_binding": content.binding,
        "cases": [
            {
                "id": case_id,
                "name": case_name,
                "rows": built_rows,
                "sources": built_sources,
                "checks": built_checks,
            }
        ],
    }
    return _validate_spec_wire(spec_wire)


def _valid_locator_text(value: str) -> bool:
    return (
        bool(value)
        and len(value) <= 120
        and not any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
    )


def _step_locator(step, step_index: int) -> dict[str, Any]:
    label = step.id.strip() or f"第 {step_index + 1} 步"
    field = f"content.steps[{step_index}]"
    role = step.role.strip()
    name = step.name.strip()
    testid = step.testid.strip()
    target_label = step.label.strip()
    placeholder = step.placeholder.strip()
    if step.locatorMode:
        mode = step.locatorMode
    elif testid and not (role or name or target_label or placeholder):
        mode = "testid"
    elif role or name:
        mode = "role"
    elif target_label:
        mode = "label"
    elif placeholder:
        mode = "placeholder"
    else:
        mode = ""
    if not mode:
        raise _invalid(field, f"第 {step_index + 1} 步（{label}）缺少定位方式")
    if mode == "role":
        if testid or target_label or placeholder:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）定位方式与字段不一致")
        if role not in HOSTED_ROLES:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）控件角色不受支持")
        if not name or len(name) > 120 or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in name):
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）缺少控件名称")
        args: dict[str, Any] = {"role": role, "name": name}
    elif mode == "testid":
        if role or name or target_label or placeholder:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）定位方式与字段不一致")
        if TESTID_PATTERN.fullmatch(testid) is None:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）测试标识无效")
        args = {"testid": testid}
    elif mode == "label":
        if role or name or testid or placeholder:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）定位方式与字段不一致")
        if not _valid_locator_text(target_label):
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）缺少控件标签或标签无效")
        args = {"label": target_label}
    else:
        if role or name or testid or target_label:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）定位方式与字段不一致")
        if not _valid_locator_text(placeholder):
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）缺少占位符或占位符无效")
        args = {"placeholder": placeholder}
    if step.nth is not None:
        args["nth"] = step.nth
    return args


def _fill_value_arg(
    step, step_index: int, built_rows: list[dict[str, Any]], row_keys: set[str]
) -> Any:
    label = step.id.strip() or f"第 {step_index + 1} 步"
    field = f"content.steps[{step_index}]"
    mode = step.valueMode
    if not mode:
        mode = "row" if step.valueRowKey.strip() and not step.value.strip() else "literal"
    if mode == "row":
        key = step.valueRowKey.strip()
        if not key or key not in row_keys:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）需选择输入列")
        for row_index, row in enumerate(built_rows):
            if key not in row["values"]:
                raise _invalid(
                    "content.rows",
                    f"第 {row_index + 1} 行（{row['id']}）缺少填写列 {key}",
                )
            value = row["values"][key]
            if type(value) is not str:
                raise _invalid(
                    "content.rows",
                    f"第 {row_index + 1} 行（{row['id']}）填写列 {key} 必须是文本",
                )
            if len(value) > MAX_FILL_VALUE_LENGTH or any(
                ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value
            ):
                raise _invalid(
                    "content.rows",
                    f"第 {row_index + 1} 行（{row['id']}）填写列 {key} 无效或超过长度上限",
                )
        return {"$": f"row.{key}"}
    if mode == "literal":
        value = step.value
        if len(value) > MAX_FILL_VALUE_LENGTH or any(
            ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value
        ):
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）填写值无效或超过长度上限")
        return value
    raise _invalid(field, f"第 {step_index + 1} 步（{label}）填写值来源无效")


def _select_option_arg(
    step,
    step_index: int,
    built_rows: list[dict[str, Any]],
    row_keys: set[str],
    option_type: str,
) -> Any:
    label = step.id.strip() or f"第 {step_index + 1} 步"
    field = f"content.steps[{step_index}]"
    option_name = "选项值" if option_type == "value" else "选项文本"
    mode = step.valueMode
    if not mode:
        mode = "row" if step.valueRowKey.strip() and not step.value.strip() else "literal"
    if mode == "row":
        key = step.valueRowKey.strip()
        if not key or key not in row_keys:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）{option_name}需选择输入列")
        for row_index, row in enumerate(built_rows):
            if key not in row["values"]:
                raise _invalid(
                    "content.rows",
                    f"第 {row_index + 1} 行（{row['id']}）缺少{option_name}列 {key}",
                )
            value = row["values"][key]
            if type(value) is not str:
                raise _invalid(
                    "content.rows",
                    f"第 {row_index + 1} 行（{row['id']}）{option_name}列 {key} 必须是文本",
                )
            if (
                len(value) == 0
                or len(value) > MAX_OPTION_TEXT_LENGTH
                or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
                or (option_type == "label" and not value.strip())
            ):
                raise _invalid(
                    "content.rows",
                    f"第 {row_index + 1} 行（{row['id']}）{option_name}列 {key} 无效或超过长度上限",
                )
        return {"$": f"row.{key}"}
    if mode == "literal":
        value = step.value
        if (
            len(value) == 0
            or len(value) > MAX_OPTION_TEXT_LENGTH
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
            or (option_type == "label" and not value.strip())
        ):
            raise _invalid(
                field,
                f"第 {step_index + 1} 步（{label}）{option_name}无效或超过长度上限",
            )
        return value
    raise _invalid(field, f"第 {step_index + 1} 步（{label}）{option_name}来源无效")


def _check_value_arg(
    step,
    step_index: int,
    built_rows: list[dict[str, Any]],
    row_keys: set[str],
) -> Any:
    label = step.id.strip() or f"第 {step_index + 1} 步"
    field = f"content.steps[{step_index}]"
    mode = step.valueMode
    if not mode:
        mode = "row" if step.valueRowKey.strip() and not step.value.strip() else "literal"
    if mode == "row":
        key = step.valueRowKey.strip()
        if not key or key not in row_keys:
            raise _invalid(field, f"第 {step_index + 1} 步（{label}）勾选值需选择输入列")
        for row_index, row in enumerate(built_rows):
            if key not in row["values"]:
                raise _invalid(
                    "content.rows",
                    f"第 {row_index + 1} 行（{row['id']}）缺少勾选列 {key}",
                )
            if type(row["values"][key]) is not bool:
                raise _invalid(
                    "content.rows",
                    f"第 {row_index + 1} 行（{row['id']}）勾选列 {key} 必须是布尔值",
                )
        return {"$": f"row.{key}"}
    if mode == "literal":
        value = step.value.strip()
        if value not in ("true", "false"):
            raise _invalid(
                field,
                f"第 {step_index + 1} 步（{label}）勾选值只能是 true 或 false",
            )
        return value == "true"
    raise _invalid(field, f"第 {step_index + 1} 步（{label}）勾选值来源无效")


def _compile_steps_discovery_draft(
    content: DiscoveryDraftContent,
) -> tuple[SuiteDefinition, dict[str, Any]]:
    name, goal, case_id, case_name = _prepare_discovery_header(content)
    if content.binding != "steps":
        raise _invalid("content.binding", "请选择受信任执行绑定")
    built_rows, row_keys = _compile_discovery_rows(content, require_fields=False)
    if not content.steps:
        raise _invalid("content.steps", "至少需要一个浏览器步骤")
    built_steps: list[dict[str, Any]] = []
    read_steps: set[str] = set()
    seen_step_ids: set[str] = set()
    seen_open = False
    for step_index, step in enumerate(content.steps):
        field = f"content.steps[{step_index}]"
        step_id = step.id.strip()
        if not step_id:
            raise _invalid(field, f"第 {step_index + 1} 步缺少步骤 ID")
        if re.fullmatch(ID_PATTERN, step_id) is None:
            raise _invalid(field, f"第 {step_index + 1} 步（{step_id}）步骤 ID 格式无效")
        if step_id in seen_step_ids:
            raise _invalid(field, f"重复的步骤 ID：{step_id}")
        seen_step_ids.add(step_id)
        action = step.action
        if action not in (
            "open",
            "click",
            "read",
            "fill",
            "press",
            "select",
            "check",
            "hover",
            "wait",
        ):
            raise _invalid(field, f"第 {step_index + 1} 步（{step_id}）缺少动作类型")
        if step_index == 0 and action != "open":
            raise _invalid(field, f"第 {step_index + 1} 步（{step_id}）必须先打开站内路径")
        if action == "open":
            path = step.path.strip()
            if not path:
                raise _invalid(field, f"第 {step_index + 1} 步（{step_id}）缺少站内打开路径")
            if not _valid_internal_path(path):
                raise _invalid(
                    field,
                    f"第 {step_index + 1} 步（{step_id}）只允许站内路径，禁止任意网址",
                )
            seen_open = True
            built_steps.append(
                {
                    "id": step_id,
                    "uses": "browser.open@1",
                    "role": "reader",
                    "args": {"path": path},
                    "timeout_ms": STEP_TIMEOUT_MS["open"],
                }
            )
            continue
        if not seen_open:
            raise _invalid(field, f"第 {step_index + 1} 步（{step_id}）缺少打开步骤")
        if action == "press":
            key = step.key.strip()
            if not valid_key_sequence(key):
                raise _invalid(
                    field,
                    f"第 {step_index + 1} 步（{step_id}）按键必须是受支持的固定键名或组合键",
                )
            built_steps.append(
                {
                    "id": step_id,
                    "uses": "browser.press@1",
                    "role": "reader",
                    "args": {"key": key},
                    "timeout_ms": STEP_TIMEOUT_MS["press"],
                }
            )
            continue
        if action == "wait":
            wait_mode = step.waitMode
            if not wait_mode:
                has_locator = bool(
                    step.locatorMode.strip()
                    or step.role.strip()
                    or step.name.strip()
                    or step.testid.strip()
                    or step.label.strip()
                    or step.placeholder.strip()
                )
                wait_mode = "path" if step.path.strip() and not has_locator else "target"
            if wait_mode == "path":
                path = step.path.strip()
                if not path:
                    raise _invalid(field, f"第 {step_index + 1} 步（{step_id}）缺少等待站内路径")
                if not _valid_internal_path(path):
                    raise _invalid(
                        field,
                        f"第 {step_index + 1} 步（{step_id}）只允许站内路径，禁止任意网址",
                    )
                built_steps.append(
                    {
                        "id": step_id,
                        "uses": "browser.wait@1",
                        "role": "reader",
                        "args": {"path": path},
                        "timeout_ms": STEP_TIMEOUT_MS["wait"],
                    }
                )
                continue
        args = _step_locator(step, step_index)
        if action == "fill":
            args["value"] = _fill_value_arg(step, step_index, built_rows, row_keys)
        if action == "select":
            option_type = step.optionType or "value"
            if option_type not in ("value", "label"):
                raise _invalid(field, f"第 {step_index + 1} 步（{step_id}）选项类型无效")
            args["value" if option_type == "value" else "option_label"] = _select_option_arg(
                step, step_index, built_rows, row_keys, option_type
            )
        if action == "check":
            args["checked"] = _check_value_arg(step, step_index, built_rows, row_keys)
        if action == "read":
            read_steps.add(step_id)
        built_steps.append(
            {
                "id": step_id,
                "uses": f"browser.{action}@1",
                "role": "reader",
                "args": args,
                "timeout_ms": STEP_TIMEOUT_MS[action],
            }
        )
    if not read_steps:
        raise _invalid("content.steps", "缺少文本读取步骤，无法核对独立期望")

    _validate_discovery_check_ids(content)
    built_checks: list[dict[str, Any]] = []
    for check_index, check in enumerate(content.checks):
        check_id = check.id.strip()
        actual = check.actual.strip()
        parts = actual.split(".")
        if (
            len(parts) != 3
            or parts[0] != "facts"
            or parts[2] != "text"
            or parts[1] not in read_steps
        ):
            raise _invalid(
                "content.checks",
                f"第 {check_index + 1} 项检查项必须读取已确认的文本读取步骤",
            )
        if check.op != "eq":
            raise _invalid("content.checks", f"第 {check_index + 1} 项检查项只支持等于")
        if check.expectedMode == "row":
            key = check.expectedRowKey.strip()
            if not key:
                raise _invalid("content.checks", f"第 {check_index + 1} 项检查项需选择输入列")
            for row_index, row in enumerate(built_rows):
                if key not in row["values"]:
                    raise _invalid(
                        "content.rows",
                        f"第 {row_index + 1} 行（{row['id']}）缺少期望列 {key}",
                    )
                value = row["values"][key]
                if type(value) is not str or not value.strip():
                    raise _invalid(
                        "content.rows",
                        f"第 {row_index + 1} 行（{row['id']}）缺少独立期望值 {key}",
                    )
            expected: Any = {"$": f"row.{key}"}
        else:
            if check.expectedType != "text":
                raise _invalid(
                    "content.checks",
                    f"第 {check_index + 1} 项检查项的期望必须是文本",
                )
            expected = _parse_discovery_literal(
                "text",
                check.expectedLiteral,
                f"content.checks[{check_index}].expectedLiteral",
            )
            if not expected.strip():
                raise _invalid(
                    "content.checks",
                    f"第 {check_index + 1} 项检查项缺少独立期望值，观察值不能自动充当期望",
                )
        built_checks.append(
            {
                "id": check_id,
                "actual": actual,
                "op": check.op,
                "expected": expected,
                "block": check.block,
                **(
                    {"depends_on_window": check.dependsOnWindow}
                    if check.dependsOnWindow is not None
                    else {}
                ),
            }
        )
    spec_wire = {
        "name": name,
        "goal": goal,
        "execution_binding": content.binding,
        "cases": [
            {
                "id": case_id,
                "name": case_name,
                "rows": built_rows,
                "steps": built_steps,
                "checks": built_checks,
            }
        ],
    }
    return _validate_spec_wire(spec_wire)


def _compile_discovery_draft(
    content_wire: dict[str, Any],
) -> tuple[SuiteDefinition, dict[str, Any]]:
    content = _validate_stored_content(DiscoveryDraftContent, content_wire)
    if content.binding == "external_sources":
        return _compile_external_discovery_draft(content)
    if content.binding == "steps":
        return _compile_steps_discovery_draft(content)
    raise _invalid("content.binding", "请选择受信任执行绑定")


def _validate_content_size(content_wire: dict[str, Any]) -> None:
    if len(canonical_json(content_wire).encode("utf-8")) > MAX_DRAFT_CONTENT_BYTES:
        raise _invalid("content", "草稿内容超过大小上限")


def _draft_source(row: SuiteDraftModel) -> VersionSource | None:
    if row.source_exploration_id is None or row.source_review_id is None:
        return None
    return VersionSource(
        exploration_id=row.source_exploration_id,
        review_id=row.source_review_id,
    )


def _draft_response(row: SuiteDraftModel) -> SuiteDraft:
    common: dict[str, Any] = {
        "id": row.id,
        "target_suite_id": row.target_suite_id,
        "base_version": row.base_version,
        "revision": row.revision,
        "source": _draft_source(row),
        "published": (
            SuiteVersionRef(id=row.target_suite_id, version=row.published_version)
            if row.published_version is not None
            else None
        ),
        "created_ms": row.created_ms,
        "updated_ms": row.updated_ms,
    }
    if row.kind == DraftKind.CHECKLIST:
        return ChecklistSuiteDraft(
            **common,
            kind="checklist",
            content=ChecklistDraftContent.model_validate(row.content),
        )
    if row.kind == DraftKind.MANUAL:
        return ManualSuiteDraft(
            **common,
            kind="manual",
            content=ManualDraftContent.model_validate(row.content),
        )
    return DiscoverySuiteDraft(
        **common,
        kind="discovery",
        content=DiscoveryDraftContent.model_validate(row.content),
    )


async def _lock_draft(session, draft_id: str) -> None:
    await session.execute(
        text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
        {"key": f"suite-draft:{draft_id}"},
    )


def _check_draft_source(payload_source: VersionSource | None, kind: str) -> None:
    if kind == DraftKind.CHECKLIST and payload_source is not None:
        raise _invalid("source", "中文清单草稿不关联探索来源")
    if kind == DraftKind.MANUAL and payload_source is not None:
        raise _invalid("source", "测试集草稿不关联探索来源")
    if kind == DraftKind.DISCOVERY and payload_source is None:
        raise _invalid("source", "发现草稿必须关联确认来源")


async def create_draft(payload: CreateSuiteDraft, principal: Principal) -> SuiteDraft:
    content_wire = payload.content.model_dump(mode="json")
    _validate_content_size(content_wire)
    _check_draft_source(payload.source, payload.kind)
    created = now_ms()
    row = SuiteDraftModel(
        id=new_id("draft"),
        kind=payload.kind,
        content=content_wire,
        target_suite_id=payload.target_suite_id,
        owner_user_id=principal.user_id,
        base_version=payload.base_version,
        revision=1,
        source_exploration_id=payload.source.exploration_id if payload.source else None,
        source_review_id=payload.source.review_id if payload.source else None,
        published_version=None,
        created_ms=created,
        updated_ms=created,
    )
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await _validate_draft_source(session, payload.source, payload.content)
                session.add(row)
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return _draft_response(row)


async def list_drafts(
    offset: int,
    limit: int,
    principal: Principal,
    *,
    kind: DraftKind | None = None,
    source_exploration_id: str | None = None,
    target_suite_id: str | None = None,
) -> SuiteDraftList:
    statement = select(SuiteDraftModel)
    if kind is not None:
        statement = statement.where(SuiteDraftModel.kind == kind.value)
    if source_exploration_id is not None:
        statement = statement.where(SuiteDraftModel.source_exploration_id == source_exploration_id)
    if target_suite_id is not None:
        statement = statement.where(SuiteDraftModel.target_suite_id == target_suite_id)
    async with async_session_factory() as session:
        total = await session.scalar(select(func.count()).select_from(statement.subquery()))
        rows = list(
            (
                await session.scalars(
                    statement.order_by(SuiteDraftModel.updated_ms.desc(), SuiteDraftModel.id.desc())
                    .offset(offset)
                    .limit(limit)
                )
            ).all()
        )
    return SuiteDraftList(
        items=[_draft_response(row) for row in rows],
        total=int(total or 0),
    )


async def get_draft(draft_id: str, principal: Principal) -> SuiteDraft:
    async with async_session_factory() as session:
        row = await session.get(SuiteDraftModel, draft_id)
    if row is None:
        raise ApiError(404, "NOT_FOUND", "草稿不存在")
    return _draft_response(row)


async def update_draft(
    draft_id: str, payload: UpdateSuiteDraft, principal: Principal
) -> SuiteDraft:
    content_wire = payload.content.model_dump(mode="json")
    _validate_content_size(content_wire)
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await _lock_draft(session, draft_id)
                row = await session.get(SuiteDraftModel, draft_id)
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "草稿不存在")
                if row.published_version is not None:
                    raise ApiError(409, "DRAFT_PUBLISHED", "已发布的草稿不可修改")
                if row.revision != payload.expected_revision:
                    raise ApiError(409, "REVISION_CONFLICT", "草稿已被更新", "expected_revision")
                if row.kind == DraftKind.CHECKLIST and not isinstance(
                    payload.content, ChecklistDraftContent
                ):
                    raise _invalid("content", "草稿类型不匹配")
                if row.kind == DraftKind.DISCOVERY and not isinstance(
                    payload.content, DiscoveryDraftContent
                ):
                    raise _invalid("content", "草稿类型不匹配")
                if row.kind == DraftKind.MANUAL and not isinstance(
                    payload.content, ManualDraftContent
                ):
                    raise _invalid("content", "草稿类型不匹配")
                _check_draft_source(payload.source, row.kind)
                await _validate_draft_source(session, payload.source, payload.content)
                row.content = content_wire
                row.target_suite_id = payload.target_suite_id
                row.base_version = payload.base_version
                row.source_exploration_id = (
                    payload.source.exploration_id if payload.source else None
                )
                row.source_review_id = payload.source.review_id if payload.source else None
                row.revision += 1
                row.updated_ms = max(now_ms(), row.updated_ms + 1)
                await session.flush()
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise
    return _draft_response(row)


async def abandon_draft(draft_id: str, principal: Principal) -> None:
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await _lock_draft(session, draft_id)
                row = await session.get(SuiteDraftModel, draft_id)
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "草稿不存在")
                if row.published_version is not None:
                    raise ApiError(409, "DRAFT_PUBLISHED", "已发布的草稿不可删除")
                await session.delete(row)
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


def _compile_stored_draft(row: SuiteDraftModel) -> tuple[SuiteDefinition, dict[str, Any]]:
    if row.kind == DraftKind.CHECKLIST:
        return _compile_checklist_draft(row.content)
    if row.kind == DraftKind.MANUAL:
        content = _validate_stored_content(ManualDraftContent, row.content)
        return _validate_spec_wire(content.spec)
    return _compile_discovery_draft(row.content)


def _draft_publish_sha(draft_id: str, payload: PublishSuiteDraft) -> str:
    return canonical_sha(
        {
            "draft_id": draft_id,
            "expected_revision": payload.expected_revision,
            "expected_version": payload.expected_version,
        }
    )


async def publish_draft(
    draft_id: str,
    payload: PublishSuiteDraft,
    idempotency_key: str | None,
    principal: Principal,
) -> SuiteVersionRef:
    request_sha = _draft_publish_sha(draft_id, payload)
    if idempotency_key is not None:
        async with async_session_factory() as session:
            replayed = await _replay_version(session, idempotency_key, request_sha)
        if replayed is not None:
            return replayed
    created = now_ms()
    try:
        async with async_session_factory() as session:
            async with session.begin():
                await set_lock_timeout(session)
                await _lock_draft(session, draft_id)
                row = await session.get(SuiteDraftModel, draft_id)
                if row is None:
                    raise ApiError(404, "NOT_FOUND", "草稿不存在")
                if idempotency_key is not None:
                    replayed = await _replay_version(session, idempotency_key, request_sha)
                    if replayed is not None:
                        return replayed
                if row.published_version is not None:
                    raise ApiError(409, "DRAFT_PUBLISHED", "草稿已发布，不能重复发布")
                if row.revision != payload.expected_revision:
                    raise ApiError(
                        409, "REVISION_CONFLICT", "草稿已被更新，请重新核对", "expected_revision"
                    )
                if row.base_version != payload.expected_version:
                    raise ApiError(409, "VERSION_CONFLICT", "测试集已被更新", "expected_version")
                target_suite_id = row.target_suite_id
                if not target_suite_id or re.fullmatch(ID_PATTERN, target_suite_id) is None:
                    raise _invalid("target_suite_id", "目标测试集 ID 无效")
                await session.execute(
                    text("SELECT pg_advisory_xact_lock(hashtext(:key))"),
                    {"key": f"suite:{target_suite_id}"},
                )
                source = _draft_source(row)
                _check_draft_source(source, row.kind)
                if row.kind == DraftKind.DISCOVERY and source is None:
                    raise _invalid("source", "发现草稿必须关联确认来源")
                spec_model, spec = _compile_stored_draft(row)
                await _validate_publish(session, spec_model, spec, source)
                ref = await _insert_version_locked(
                    session,
                    suite_id=target_suite_id,
                    expected_version=payload.expected_version,
                    spec=spec,
                    source=source,
                    idempotency_key=idempotency_key,
                    request_sha=request_sha,
                    created_ms=created,
                )
                row.published_version = ref.version
                row.updated_ms = max(now_ms(), row.updated_ms + 1)
                await session.flush()
                return ref
    except IntegrityError as exc:
        if idempotency_key is not None:
            async with async_session_factory() as session:
                replayed = await _replay_version(session, idempotency_key, request_sha)
            if replayed is not None:
                return replayed
        raise ApiError(409, "VERSION_CONFLICT", "测试集已被更新", "expected_version") from exc
    except DBAPIError as exc:
        if is_lock_error(exc):
            raise ApiError(503, "STORE_BUSY", "存储繁忙，请稍后重试", retryable=True) from exc
        raise


PREVIEW_GAP_MESSAGES = {
    "MISSING_FACT": "缺少事实值，无法判定",
    "WINDOW_UNKNOWN": "观察窗口未核实，无法判定",
    "WINDOW_INCOMPLETE": "观察窗口不完整，无法判定",
    "INVALID_TYPE": "实际值类型与规则不兼容，无法判定",
    "NO_SCORE": "评分项没有可用的评分值",
    "EXTERNAL_EXECUTION_FAILED": "外部采集执行失败",
    "MISSING_RECORD": "缺少观测记录",
}


def _preview_gaps(checks: list[PreviewCheck]) -> list[PreviewGap]:
    gaps: list[PreviewGap] = []
    for check in checks:
        if check.status not in ("UNKNOWN", "UNSCORED"):
            continue
        code = check.reason or "UNKNOWN"
        detail = PREVIEW_GAP_MESSAGES.get(code, "无法判定")
        gaps.append(PreviewGap(code=code, message=f"{check.id}：{detail}", check_id=check.id))
    return gaps


def _remap_subset_field(field: str | None, original_index: int) -> str | None:
    if field is None:
        return None
    for prefix, replacement in (
        ("spec.cases[0]", f"spec.cases[{original_index}]"),
        ("spec.cases.0", f"spec.cases.{original_index}"),
    ):
        if field == prefix or field.startswith(f"{prefix}."):
            return f"{replacement}{field[len(prefix) :]}"
    return field


def _remap_subset_compile_error(exc: CompileError, original_index: int) -> CompileError:
    return CompileError(
        exc.code,
        exc.message,
        _remap_subset_field(exc.field, original_index),
    )


def _remap_subset_api_error(exc: ApiError, original_index: int) -> ApiError:
    return ApiError(
        exc.status_code,
        exc.code,
        exc.message,
        _remap_subset_field(exc.field, original_index),
    )


async def _publish_readiness(
    session, raw_spec: dict[str, Any], source: VersionSource | None
) -> tuple[bool, list[str]]:
    try:
        model, spec = _validate_spec_wire(raw_spec)
    except ApiError as exc:
        detail = f"{exc.field}：{exc.message}" if exc.field else exc.message
        return False, [detail]
    try:
        await _validate_publish(session, model, spec, source)
    except ApiError as exc:
        detail = f"{exc.field}：{exc.message}" if exc.field else exc.message
        return False, [detail]
    return True, []


def _selected_case(spec: dict[str, Any], case_id: str) -> dict[str, Any]:
    case = next((item for item in spec["cases"] if item["id"] == case_id), None)
    if case is None:
        raise _invalid("case_id", "选中的用例不存在")
    return case


async def _prepare_manual_preview(
    session, row: SuiteDraftModel, case_id: str
) -> tuple[dict[str, Any], bool, list[str]]:
    content = _validate_stored_content(ManualDraftContent, row.content)
    raw = content.spec
    raw_cases = raw.get("cases")
    if not isinstance(raw_cases, list):
        raise _invalid("case_id", "选中的用例不存在")
    matches = [
        (index, item)
        for index, item in enumerate(raw_cases)
        if isinstance(item, dict) and item.get("id") == case_id
    ]
    if not matches:
        raise _invalid("case_id", "选中的用例不存在")
    if len(matches) > 1:
        raise _invalid("case_id", "用例 ID 重复，无法确定选中项")
    original_index, selected_raw = matches[0]
    subset_raw = {**raw, "cases": [selected_raw]}
    try:
        subset_model, subset_spec = _validate_spec_wire(subset_raw)
    except ApiError as exc:
        raise _remap_subset_api_error(exc, original_index) from exc
    try:
        validate_suite(subset_spec)
    except CompileError as exc:
        raise _translate_compile_error(_remap_subset_compile_error(exc, original_index)) from exc
    try:
        _validate_execution_binding(subset_model)
    except ApiError as exc:
        raise _remap_subset_api_error(exc, original_index) from exc
    publish_ready, publish_gaps = await _publish_readiness(session, raw, None)
    return subset_spec["cases"][0], publish_ready, publish_gaps


async def _prepare_compiled_preview(
    session,
    row: SuiteDraftModel,
    case_id: str,
    source: VersionSource | None,
) -> tuple[dict[str, Any], bool, list[str]]:
    spec_model, spec = _compile_stored_draft(row)
    case = _selected_case(spec, case_id)
    await _validate_publish(session, spec_model, spec, source)
    return case, True, []


async def preview_draft(
    draft_id: str, payload: PreviewSuiteDraft, principal: Principal
) -> SuiteDraftPreview:
    async with async_session_factory() as session:
        row = await session.get(SuiteDraftModel, draft_id)
        if row is None:
            raise ApiError(404, "NOT_FOUND", "草稿不存在")
        if row.published_version is not None:
            raise ApiError(409, "DRAFT_PUBLISHED", "已发布的草稿不能试判")
        if row.revision != payload.expected_revision:
            raise ApiError(
                409, "REVISION_CONFLICT", "草稿已被更新，请重新核对", "expected_revision"
            )
        source = _draft_source(row)
        _check_draft_source(source, row.kind)
        if row.kind == DraftKind.DISCOVERY and source is None:
            raise _invalid("source", "发现草稿必须关联确认来源")
        if row.kind == DraftKind.MANUAL:
            case, publish_ready, publish_gaps = await _prepare_manual_preview(
                session, row, payload.case_id
            )
        else:
            case, publish_ready, publish_gaps = await _prepare_compiled_preview(
                session, row, payload.case_id, source
            )
        selected_row = next((item for item in case["rows"] if item["id"] == payload.row_id), None)
        if selected_row is None:
            raise _invalid("row_id", "选中的样例不存在")
        observation = payload.observation
        observation_model = Observation.model_validate(
            {
                "case_id": payload.case_id,
                "row_id": payload.row_id,
                "rep": 1,
                "source_id": observation.source_id,
                "facts": observation.facts,
                "evidence": (
                    [item.model_dump(mode="json") for item in observation.evidence]
                    if observation.evidence is not None
                    else None
                ),
                "execution_failed": observation.execution_failed,
            }
        )
        try:
            normalized = normalize_observations(
                [observation_model.model_dump(mode="json")],
                {(payload.case_id, payload.row_id, 1)},
                {payload.case_id: case},
            )
        except CompileError as exc:
            raise _translate_compile_error(exc) from exc
        verdict, reason, result = evaluate_observation(case, selected_row, normalized[0])
        preview_verdict = cast(Literal["PASS", "FAIL", "UNKNOWN"], verdict)
        checks = [PreviewCheck(**item) for item in result["checks"]]
        gaps = _preview_gaps(checks)
        if not publish_ready:
            detail = "；".join(publish_gaps) if publish_gaps else "草稿尚未补齐"
            gaps.append(
                PreviewGap(
                    code="SUITE_NOT_READY",
                    message=f"其他用例或草稿内容未完成，不具备整集发布条件：{detail}",
                )
            )
        return SuiteDraftPreview(
            revision=row.revision,
            case_id=payload.case_id,
            row_id=payload.row_id,
            rep=1,
            values=selected_row["values"],
            sources=case.get("sources") or {},
            checks=checks,
            verdict=preview_verdict,
            reason=reason,
            blocked=bool(result["blocked"]),
            gaps=gaps,
            publish_ready=publish_ready,
        )


async def list_suites(offset: int, limit: int) -> SuiteList:
    async with async_session_factory() as session:
        total = await session.scalar(select(func.count()).select_from(SuiteModel))
        rows = (
            await session.execute(
                text(
                    """
                    SELECT s.id, v.name, v.version, v.created_ms
                    FROM suites s
                    JOIN suite_versions v
                      ON v.suite_id = s.id
                     AND v.version = (
                       SELECT MAX(version) FROM suite_versions WHERE suite_id = s.id
                     )
                    ORDER BY v.created_ms DESC, s.id ASC
                    OFFSET :offset LIMIT :limit
                    """
                ),
                {"offset": offset, "limit": limit},
            )
        ).all()
    items = [
        SuiteListItem(
            id=row.id,
            name=row.name,
            latest_version=int(row.version),
            created_ms=row.created_ms,
        )
        for row in rows
    ]
    return SuiteList(items=items, total=int(total or 0))


async def get_suite(suite_id: str) -> SuiteDetail:
    async with async_session_factory() as session:
        suite = await session.get(SuiteModel, suite_id)
        if suite is None:
            raise ApiError(404, "NOT_FOUND", "测试集不存在")
        versions = list(
            (
                await session.scalars(
                    select(SuiteVersionModel)
                    .where(SuiteVersionModel.suite_id == suite_id)
                    .order_by(SuiteVersionModel.version.desc())
                )
            ).all()
        )
    if not versions:
        raise ApiError(404, "NOT_FOUND", "测试集不存在")
    latest = versions[0]
    return SuiteDetail(
        id=suite.id,
        created_ms=suite.created_ms,
        name=latest.name,
        latest_version=latest.version,
        versions=[
            SuiteVersionSummary(
                version=row.version,
                name=row.name,
                created_ms=row.created_ms,
                case_count=len(row.spec.get("cases", [])),
                source=_source_of(row),
            )
            for row in versions
        ],
    )


async def get_suite_version(suite_id: str, version: int) -> SuiteVersion:
    async with async_session_factory() as session:
        row = await session.get(SuiteVersionModel, (suite_id, version))
    if row is None:
        raise ApiError(404, "NOT_FOUND", "测试集版本不存在")
    return SuiteVersion(
        id=row.suite_id,
        version=row.version,
        spec=row.spec,
        source=_source_of(row),
        created_ms=row.created_ms,
    )
