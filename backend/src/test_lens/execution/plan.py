"""Pure run-plan compilation.

Everything here is pure: no database, clock, filesystem or network access. The
execution service loads immutable snapshots, then this module combines them with
the selected scope, parent run, environment capabilities and repeat count.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal, NoReturn

from test_lens.catalog.service import BuildSnapshot, EnvironmentSnapshot, SystemSnapshot
from test_lens.shared.canonical import canonical_sha
from test_lens.shared.errors import CompileError
from test_lens.suites.registry import AdapterCapabilities, Registry
from test_lens.suites.registry import registry as default_registry
from test_lens.suites.validation import validate_suite


@dataclass(frozen=True)
class SuiteVersionData:
    id: str
    version: int
    name: str
    spec: dict[str, Any]


@dataclass(frozen=True)
class ParentInfo:
    id: str
    state: str
    system_id: str
    suite_id: str
    suite_version: int
    source_kind: str
    repeats: int
    failed_rows: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class SelectionInput:
    kind: Literal["all", "selected", "failed"]
    pairs: tuple[tuple[str, str], ...] = ()
    parent_run_id: str | None = None

    def wire(self) -> dict[str, Any]:
        if self.kind == "all":
            return {"kind": "all"}
        if self.kind == "selected":
            return {
                "kind": "selected",
                "pairs": [{"case_id": case_id, "row_id": row_id} for case_id, row_id in self.pairs],
            }
        return {"kind": "failed", "parent_run_id": self.parent_run_id}


@dataclass(frozen=True)
class SourceInput:
    kind: Literal["live", "imported"]
    source_label: str | None = None

    def wire(self) -> dict[str, Any]:
        if self.kind == "live":
            return {"kind": "live"}
        return {"kind": "imported", "source_label": self.source_label}


@dataclass(frozen=True)
class CompilePolicy:
    trial_timeout_ms: int = 180_000
    evaluator_version: str = "v1"
    metric_version: str = "v1"
    device: str | None = None
    data_seed: int | str | None = None


@dataclass(frozen=True)
class PlannedTrial:
    case_id: str
    row_id: str
    rep: int


@dataclass(frozen=True)
class CompiledRun:
    manifest: dict[str, Any]
    trials: tuple[PlannedTrial, ...]
    comparison_sha: str


def _fail(code: str, message: str, field_path: str | None = None) -> NoReturn:
    raise CompileError(code, message, field_path)


def compile_plan(
    *,
    system: SystemSnapshot,
    build: BuildSnapshot,
    environment: EnvironmentSnapshot | None,
    suite: SuiteVersionData,
    selection: SelectionInput,
    source: SourceInput,
    repeats: int,
    parent: ParentInfo | None = None,
    capabilities: AdapterCapabilities | None = None,
    reg: Registry = default_registry,
    policy: CompilePolicy | None = None,
    target: dict[str, Any] | None = None,
    owner_user_id: str | None = None,
) -> CompiledRun:
    policy = policy or CompilePolicy()
    validated = validate_suite(suite.spec, reg)

    if source.kind == "live":
        if environment is None or capabilities is None:
            _fail("VALIDATION_ERROR", "live 运行必须指定运行环境", "environment_id")
        if environment.adapter == "browser" and target is None:
            _fail("VALIDATION_ERROR", "浏览器运行必须冻结站点授权策略", "environment_id")
    else:
        if environment is not None or capabilities is not None:
            _fail("VALIDATION_ERROR", "导入运行不能指定运行环境", "environment_id")
        if target is not None:
            _fail("VALIDATION_ERROR", "导入运行不能指定目标站点策略", "environment_id")

    all_rows = list(validated.rows)
    all_row_set = set(all_rows)

    if selection.kind == "all":
        if selection.pairs or selection.parent_run_id is not None:
            _fail("VALIDATION_ERROR", "selection=all 不允许附带其他字段", "selection")
        selected_pairs = sorted(all_rows)
    elif selection.kind == "selected":
        if selection.parent_run_id is not None:
            _fail("VALIDATION_ERROR", "selection=selected 不允许 parent_run_id", "selection")
        if not selection.pairs:
            _fail("EMPTY_SCOPE", "selection 不能为空", "selection.pairs")
        wanted: set[tuple[str, str]] = set()
        for pair in selection.pairs:
            if pair in wanted:
                _fail("VALIDATION_ERROR", "selection 包含重复项", "selection.pairs")
            if pair not in all_row_set:
                _fail(
                    "INVALID_REFERENCE",
                    f"selection 引用了不存在的样例: {pair[0]}/{pair[1]}",
                    "selection.pairs",
                )
            wanted.add(pair)
        selected_pairs = sorted(wanted)
    elif selection.kind == "failed":
        if selection.pairs:
            _fail("VALIDATION_ERROR", "selection=failed 不允许 pairs", "selection")
        if selection.parent_run_id is None:
            _fail(
                "VALIDATION_ERROR",
                "selection=failed 必须指定 parent_run_id",
                "selection.parent_run_id",
            )
        parent_info = parent
        if parent_info is None:
            _fail(
                "INVALID_REFERENCE",
                f"父运行不存在: {selection.parent_run_id}",
                "selection.parent_run_id",
            )
        assert parent_info is not None
        if parent_info.state != "FINISHED":
            _fail("INVALID_REFERENCE", "父运行尚未完成", "selection.parent_run_id")
        if parent_info.system_id != system.id:
            _fail("VALIDATION_ERROR", "parent 必须属于同一被测对象", "selection.parent_run_id")
        if parent_info.suite_id != suite.id or parent_info.suite_version != suite.version:
            _fail("VALIDATION_ERROR", "parent 必须属于同一测试集版本", "selection.parent_run_id")
        if parent_info.source_kind != source.kind:
            _fail("VALIDATION_ERROR", "parent 必须属于同一运行来源", "selection.parent_run_id")
        if parent_info.repeats != repeats:
            _fail("VALIDATION_ERROR", "复测必须沿用父运行的重复次数", "repeats")
        failed = sorted({pair for pair in parent_info.failed_rows if pair in all_row_set})
        if not failed:
            _fail("EMPTY_SCOPE", "父运行没有失败行可供复测", "selection")
        selected_pairs = failed
    else:
        _fail("VALIDATION_ERROR", f"未知选择范围: {selection.kind}", "selection")

    expected = len(selected_pairs) * repeats
    if expected == 0:
        _fail("EMPTY_SCOPE", "运行范围为 0 次样例测试", "selection")
    if expected > 1000:
        _fail("LIMIT_EXCEEDED", "单次运行计划不能超过 1000 次样例测试", "repeats")

    planned: list[PlannedTrial] = []
    for case_id, row_id in selected_pairs:
        for rep in range(1, repeats + 1):
            planned.append(PlannedTrial(case_id, row_id, rep))

    selected_case_ids = sorted({case_id for case_id, _ in selected_pairs})
    if source.kind == "live" and validated.has_external(selected_case_ids):
        _fail(
            "VALIDATION_ERROR",
            "外部事实用例只能通过导入评测运行",
            "suite",
        )
    op_versions = list(validated.operations_for(selected_case_ids))
    if capabilities is not None:
        unsupported = [uses for uses in op_versions if uses not in capabilities.operations]
        if unsupported:
            _fail(
                "UNSUPPORTED_OPERATION",
                f"运行环境不支持操作: {', '.join(unsupported)}",
                "environment_id",
            )

    case_pools = validated.case_pools(selected_case_ids)
    environment_wire = (
        {
            "id": environment.id,
            "name": environment.name,
            "adapter": environment.adapter,
            "config": environment.config,
        }
        if environment is not None
        else None
    )
    environment_adapter = environment.adapter if environment is not None else None
    observation_window = {"trial_timeout_ms": policy.trial_timeout_ms}
    environment_config = environment.config if environment is not None else None
    allowed_connections = list(capabilities.allowed_connections) if capabilities else []
    target_policy_version = target.get("policy_version") if isinstance(target, dict) else None
    browser_version = target.get("browser_version") if isinstance(target, dict) else None
    executor_version = target.get("executor_version") if isinstance(target, dict) else None
    comparison_payload = {
        "system_id": system.id,
        "suite_id": suite.id,
        "suite_version": suite.version,
        "rows": [[case_id, row_id] for case_id, row_id in selected_pairs],
        "repeats": repeats,
        "source_kind": source.kind,
        "environment_adapter": environment_adapter,
        "environment_config": environment_config,
        "operations": op_versions,
        "allowed_connections": allowed_connections,
        "owner_user_id": owner_user_id,
        "target_policy_version": target_policy_version,
        "browser_version": browser_version,
        "executor_version": executor_version,
        "device": policy.device,
        "data_seed": policy.data_seed,
        "evaluator_version": policy.evaluator_version,
        "metric_version": policy.metric_version,
        "observation_window": observation_window,
    }
    comparison_sha = canonical_sha(comparison_payload)
    environment_fingerprint = canonical_sha(
        {
            "environment_adapter": environment_adapter,
            "environment_config": environment_config,
            "allowed_connections": allowed_connections,
            "target_policy_version": target_policy_version,
            "browser_version": browser_version,
            "executor_version": executor_version,
            "device": policy.device,
            "data_seed": policy.data_seed,
            "evaluator_version": policy.evaluator_version,
            "metric_version": policy.metric_version,
            "observation_window": observation_window,
        }
    )
    if selection.kind == "selected":
        selection_wire: dict[str, Any] = {
            "kind": "selected",
            "pairs": [{"case_id": case_id, "row_id": row_id} for case_id, row_id in selected_pairs],
        }
    elif selection.kind == "failed":
        selection_wire = {"kind": "failed", "parent_run_id": selection.parent_run_id}
    else:
        selection_wire = {"kind": "all"}
    manifest: dict[str, Any] = {
        "plan": {
            "system": {
                "id": system.id,
                "name": system.name,
                "description": system.description,
            },
            "build": {
                "id": build.id,
                "system_id": build.system_id,
                "build": build.build,
                "commit": build.commit,
            },
            "environment": environment_wire,
            "suite": {"id": suite.id, "version": suite.version, "name": suite.name},
            "repeats": repeats,
        },
        "selection": selection_wire,
        "selection_rows": [
            {"case_id": case_id, "row_id": row_id} for case_id, row_id in selected_pairs
        ],
        "source": source.wire(),
        "operations": op_versions,
        "case_pools": case_pools,
        "allowed_connections": allowed_connections,
        "owner_user_id": owner_user_id,
        "target": target,
        "device": policy.device,
        "data_seed": policy.data_seed,
        "environment_fingerprint": environment_fingerprint,
        "evaluator_version": policy.evaluator_version,
        "metric_version": policy.metric_version,
        "observation_window": observation_window,
        "comparison_sha": comparison_sha,
    }
    return CompiledRun(
        manifest=manifest,
        trials=tuple(planned),
        comparison_sha=comparison_sha,
    )


def resolve_path(ctx: dict[str, Any], path: str) -> tuple[bool, Any]:
    """Resolve a dotted path; returns (found, value). Explicit null is found."""
    value: Any = ctx
    for key in path.split("."):
        if not isinstance(value, dict) or key not in value:
            return False, None
        value = value[key]
    return True, value
