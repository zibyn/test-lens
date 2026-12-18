"""Suite validation and run-manifest compilation.

Everything here is pure: no database, clock, filesystem or network access. The
service layer loads immutable revisions and hands them in as plain data.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, NoReturn

from test_lens.domain.canonical import canonical_sha
from test_lens.domain.errors import CompileError
from test_lens.domain.registry import (
    SUPPORTED_PROFILES,
    USES_PATTERN,
    OpSpec,
    Registry,
    value_matches,
)
from test_lens.domain.registry import registry as default_registry


@dataclass(frozen=True)
class Revision:
    id: str
    rev: int
    spec: dict[str, Any]
    created_ms: int = 0


@dataclass(frozen=True)
class ParentInfo:
    id: str
    state: str
    target_id: str
    suite_id: str
    suite_rev: int
    mode: str
    repeats: int
    failed_rows: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class BasisInfo:
    id: str
    state: str
    comparison_sha: str


@dataclass(frozen=True)
class Revisions:
    target: Revision
    suite: Revision
    parent: ParentInfo | None = None
    basis: BasisInfo | None = None


@dataclass(frozen=True)
class CompilePolicy:
    trial_timeout_ms: int = 180_000
    evaluator_version: str = "v1"
    metric_version: str = "v1"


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


@dataclass
class _CaseMeta:
    rows: dict[str, dict[str, Any]]
    steps: dict[str, OpSpec]
    step_order: list[dict[str, Any]]
    checks: list[dict[str, Any]]
    pools: set[str] = field(default_factory=set)


def _fail(code: str, message: str, field_path: str | None = None) -> NoReturn:
    raise CompileError(code, message, field_path)


def _split_ref(ref: str) -> list[str]:
    return ref.split(".")


def _check_row_key(rows: list[dict[str, Any]], key: str, field_path: str) -> None:
    for row in rows:
        if key not in row["values"]:
            _fail(
                "INVALID_REFERENCE",
                f"行 {row['id']} 缺少列 {key}",
                field_path,
            )


def _validate_step_ref(
    ref: str,
    rows: list[dict[str, Any]],
    prior_steps: dict[str, OpSpec],
    field_path: str,
    expected_type: str | None,
    reg: Registry,
) -> None:
    parts = _split_ref(ref)
    if parts[0] == "row":
        if len(parts) != 2:
            _fail("INVALID_REFERENCE", f"无效的行引用: {ref}", field_path)
        key = parts[1]
        _check_row_key(rows, key, field_path)
        if expected_type is not None:
            for row in rows:
                if not value_matches(expected_type, row["values"][key]):
                    _fail(
                        "VALIDATION_ERROR",
                        f"行 {row['id']} 的列 {key} 类型不符合参数要求",
                        field_path,
                    )
        return
    if parts[0] == "facts":
        if len(parts) != 3:
            _fail("INVALID_REFERENCE", f"事实引用必须为 facts.<step_id>.<field>: {ref}", field_path)
        step_id, field_name = parts[1], parts[2]
        op = prior_steps.get(step_id)
        if op is None:
            _fail("INVALID_REFERENCE", f"引用只能指向已定义的先前步骤: {step_id}", field_path)
        if field_name not in op.outputs:
            _fail("INVALID_REFERENCE", f"操作 {op.uses} 没有输出字段 {field_name}", field_path)
        if expected_type is not None:
            out_type = op.outputs[field_name]
            if not _types_compatible(out_type, expected_type):
                _fail(
                    "VALIDATION_ERROR",
                    f"字段 {ref} 类型 {out_type} 不符合参数类型 {expected_type}",
                    field_path,
                )
        return
    _fail("INVALID_REFERENCE", f"无效引用: {ref}", field_path)


def _types_compatible(out_type: str, expected_type: str) -> bool:
    if out_type == expected_type:
        return True
    if out_type == "number" and expected_type in ("int", "number"):
        return True
    if out_type == "json" and expected_type in ("int", "str", "bool", "scalar", "number", "json"):
        return True
    return False


def _is_var_ref(value: Any) -> bool:
    return isinstance(value, dict) and set(value.keys()) == {"$"}


def validate_suite(spec: dict[str, Any], reg: Registry = default_registry) -> dict[str, _CaseMeta]:
    """Validate a suite definition; returns per-case metadata for compilation."""
    cases = spec.get("cases", [])
    if not cases:
        _fail("VALIDATION_ERROR", "测试集至少需要一个用例", "spec.cases")
    seen_cases: set[str] = set()
    metas: dict[str, _CaseMeta] = {}

    for ci, case in enumerate(cases):
        cfield = f"spec.cases[{ci}]"
        case_id = case["id"]
        if case_id in seen_cases:
            _fail("VALIDATION_ERROR", f"重复的用例 ID: {case_id}", f"{cfield}.id")
        seen_cases.add(case_id)

        rows = case["rows"]
        seen_rows: set[str] = set()
        for ri, row in enumerate(rows):
            if row["id"] in seen_rows:
                _fail("VALIDATION_ERROR", f"重复的行 ID: {row['id']}", f"{cfield}.rows[{ri}].id")
            seen_rows.add(row["id"])

        steps = case["steps"]
        seen_steps: set[str] = set()
        prior: dict[str, OpSpec] = {}
        pools: set[str] = set()
        for si, step in enumerate(steps):
            sfield = f"{cfield}.steps[{si}]"
            step_id = step["id"]
            if step_id in seen_steps:
                _fail("VALIDATION_ERROR", f"重复的步骤 ID: {step_id}", f"{sfield}.id")
            uses = step["uses"]
            op = reg.get(uses)
            if op is None or USES_PATTERN.fullmatch(uses) is None:
                _fail("INVALID_OPERATOR", f"未注册的操作: {uses}", f"{sfield}.uses")
            assert op is not None
            if step["role"] not in op.roles:
                _fail(
                    "VALIDATION_ERROR",
                    f"角色 {step['role']} 无权执行 {uses}",
                    f"{sfield}.role",
                )
            if step["timeout_ms"] > op.max_timeout_ms:
                _fail(
                    "VALIDATION_ERROR",
                    f"步骤超时超过 {uses} 上限 {op.max_timeout_ms}ms",
                    f"{sfield}.timeout_ms",
                )
            args = step["args"]
            if set(args) != set(op.args):
                _fail(
                    "VALIDATION_ERROR",
                    f"步骤 {step_id} 的参数必须恰好为 {sorted(op.args)}",
                    f"{sfield}.args",
                )
            for arg_name, arg_value in args.items():
                afield = f"{sfield}.args.{arg_name}"
                expected_type = op.args[arg_name]
                if _is_var_ref(arg_value):
                    _validate_step_ref(arg_value["$"], rows, prior, afield, expected_type, reg)
                elif not value_matches(expected_type, arg_value):
                    _fail(
                        "VALIDATION_ERROR",
                        f"参数 {arg_name} 类型不符合 {expected_type}",
                        afield,
                    )
            if "when" in step and step["when"] is not None:
                when = step["when"]
                wfield = f"{sfield}.when.path"
                parts = _split_ref(when["path"])
                if parts[0] == "row":
                    if len(parts) != 2:
                        _fail("INVALID_REFERENCE", f"无效的条件路径: {when['path']}", wfield)
                    _check_row_key(rows, parts[1], wfield)
                elif parts[0] == "facts":
                    if len(parts) != 3:
                        _fail("INVALID_REFERENCE", f"无效的条件路径: {when['path']}", wfield)
                    prior_op = prior.get(parts[1])
                    if prior_op is None:
                        _fail(
                            "INVALID_REFERENCE",
                            f"条件只能引用先前步骤: {parts[1]}",
                            wfield,
                        )
                    if parts[2] not in prior_op.outputs:
                        _fail(
                            "INVALID_REFERENCE",
                            f"操作 {prior_op.uses} 没有输出字段 {parts[2]}",
                            wfield,
                        )
                else:
                    _fail("INVALID_REFERENCE", f"无效的条件路径: {when['path']}", wfield)
            prior[step_id] = op
            seen_steps.add(step_id)
            pools.add(op.pool)

        # Checks validate against every defined step (steps run sequentially before checks).
        all_steps = {step["id"]: prior[step["id"]] for step in steps}
        checks = case["checks"]
        seen_checks: set[str] = set()
        non_score = 0
        for chi, check in enumerate(checks):
            hfield = f"{cfield}.checks[{chi}]"
            check_id = check["id"]
            if check_id in seen_checks:
                _fail("VALIDATION_ERROR", f"重复的检查 ID: {check_id}", f"{hfield}.id")
            seen_checks.add(check_id)
            if check_id.startswith("sys_"):
                _fail("VALIDATION_ERROR", "检查 ID 前缀 sys_ 保留给系统检查", f"{hfield}.id")
            op_name = check.get("op")
            if op_name not in ("eq", "gte", "lte", "score"):
                _fail("INVALID_OPERATOR", f"未知算子: {op_name}", f"{hfield}.op")
            if op_name != "score":
                non_score += 1
            actual = check["actual"]
            parts = _split_ref(actual)
            if parts[0] != "facts":
                _fail("INVALID_REFERENCE", "检查的 actual 必须来自 facts", f"{hfield}.actual")
            if len(parts) != 3:
                _fail(
                    "INVALID_REFERENCE",
                    f"事实引用必须为 facts.<step_id>.<field>: {actual}",
                    f"{hfield}.actual",
                )
            step_op = all_steps.get(parts[1])
            if step_op is None:
                _fail("INVALID_REFERENCE", f"引用了不存在的步骤: {parts[1]}", f"{hfield}.actual")
            assert step_op is not None
            if parts[2] not in step_op.outputs:
                _fail(
                    "INVALID_REFERENCE",
                    f"操作 {step_op.uses} 没有输出字段 {parts[2]}",
                    f"{hfield}.actual",
                )
            if op_name != "score":
                expected = check["expected"]
                if _is_var_ref(expected):
                    ref = expected["$"]
                    efield = f"{hfield}.expected.$"
                    eparts = _split_ref(ref)
                    if eparts[0] != "row":
                        _fail("INVALID_REFERENCE", "动态预期只能来自 row", efield)
                    if len(eparts) != 2:
                        _fail("INVALID_REFERENCE", f"无效的行引用: {ref}", efield)
                    _check_row_key(rows, eparts[1], efield)
                    if op_name in ("gte", "lte"):
                        for row in rows:
                            value = row["values"][eparts[1]]
                            if type(value) is not int:
                                _fail(
                                    "VALIDATION_ERROR",
                                    f"{op_name} 的预期必须为整数",
                                    efield,
                                )
                elif op_name in ("gte", "lte") and type(expected) is not int:
                    _fail("VALIDATION_ERROR", f"{op_name} 的预期必须为整数", f"{hfield}.expected")
        if non_score == 0:
            _fail(
                "VALIDATION_ERROR",
                "每个用例至少需要一项非评分检查",
                f"{cfield}.checks",
            )
        row_map = {row["id"]: row for row in rows}
        metas[case_id] = _CaseMeta(
            rows=row_map,
            steps=all_steps,
            step_order=steps,
            checks=checks,
            pools=pools,
        )
    return metas


def compile_run(
    request: dict[str, Any],
    revisions: Revisions,
    reg: Registry = default_registry,
    policy: CompilePolicy | None = None,
) -> CompiledRun:
    policy = policy or CompilePolicy()
    spec = revisions.suite.spec
    metas = validate_suite(spec, reg)
    target = revisions.target
    target_spec = target.spec
    mode: str = request["mode"]
    scope: str = request["scope"]
    repeats: int = request["repeats"]
    selection = request.get("selection")
    parent_id = request.get("parent_id")
    basis_id = request.get("basis_id")
    observations = request.get("observations")

    if mode == "live" and target_spec["profile"] not in SUPPORTED_PROFILES:
        _fail(
            "VALIDATION_ERROR",
            f"目标 profile 不可用于 live 执行: {target_spec['profile']}",
            "target",
        )

    all_rows: list[tuple[str, str]] = []
    for case in spec["cases"]:
        for row in case["rows"]:
            all_rows.append((case["id"], row["id"]))
    all_row_set = set(all_rows)

    if scope == "all":
        if selection is not None:
            _fail("VALIDATION_ERROR", "scope=all 禁止传 selection", "selection")
        if parent_id is not None:
            _fail("VALIDATION_ERROR", "scope=all 禁止传 parent_id", "parent_id")
        selected_pairs = sorted(all_rows)
    elif scope == "selected":
        if parent_id is not None:
            _fail("VALIDATION_ERROR", "scope=selected 禁止传 parent_id", "parent_id")
        if not selection:
            _fail("EMPTY_SCOPE", "selection 不能为空", "selection")
        wanted: set[tuple[str, str]] = set()
        for item in selection:
            pair = (item["case_id"], item["row_id"])
            if pair in wanted:
                _fail("VALIDATION_ERROR", "selection 包含重复项", "selection")
            if pair not in all_row_set:
                _fail(
                    "INVALID_REFERENCE",
                    f"selection 引用了不存在的用例行: {pair[0]}/{pair[1]}",
                    "selection",
                )
            wanted.add(pair)
        selected_pairs = sorted(wanted)
    elif scope == "failed":
        if parent_id is None:
            _fail("VALIDATION_ERROR", "scope=failed 必须传 parent_id", "parent_id")
        if selection is not None:
            _fail("VALIDATION_ERROR", "scope=failed 禁止传 selection", "selection")
        parent = revisions.parent
        if parent is None:
            _fail("INVALID_REFERENCE", f"父运行不存在: {parent_id}", "parent_id")
        assert parent is not None
        if parent.state != "FINISHED":
            _fail("INVALID_REFERENCE", "父运行尚未完成", "parent_id")
        if parent.target_id != target.id:
            _fail("VALIDATION_ERROR", "parent 必须属于同一目标 ID", "parent_id")
        if parent.suite_id != revisions.suite.id or parent.suite_rev != revisions.suite.rev:
            _fail("VALIDATION_ERROR", "parent 必须属于同一测试集修订", "parent_id")
        if parent.mode != mode:
            _fail("VALIDATION_ERROR", "parent 必须属于同一运行模式", "parent_id")
        if parent.repeats != repeats:
            _fail("VALIDATION_ERROR", "复测必须沿用父运行的重复次数", "repeats")
        failed = sorted({pair for pair in parent.failed_rows if pair in all_row_set})
        if not failed:
            _fail("EMPTY_SCOPE", "父运行没有失败行可供复测", "scope")
        selected_pairs = failed
    else:
        _fail("VALIDATION_ERROR", f"未知范围: {scope}", "scope")

    expected = len(selected_pairs) * repeats
    if expected == 0:
        _fail("EMPTY_SCOPE", "运行范围为 0 条试验", "scope")
    if expected > 1000:
        _fail("LIMIT_EXCEEDED", "单批试验数不能超过 1000", "repeats")

    planned: list[PlannedTrial] = []
    for case_id, row_id in selected_pairs:
        for rep in range(1, repeats + 1):
            planned.append(PlannedTrial(case_id, row_id, rep))
    planned_keys = {(p.case_id, p.row_id, p.rep) for p in planned}

    stored_observations: list[dict[str, Any]] | None = None
    if mode == "import":
        if not observations:
            _fail("VALIDATION_ERROR", "mode=import 必须提供 observations", "observations")
        assert observations is not None
        seen_keys: set[tuple[str, str, int]] = set()
        seen_sources: set[str] = set()
        normalized: list[dict[str, Any]] = []
        for index, obs in enumerate(observations):
            key = (obs["case_id"], obs["row_id"], obs["rep"])
            if key in seen_keys:
                _fail(
                    "VALIDATION_ERROR",
                    f"重复的观测键: {key[0]}/{key[1]}/{key[2]}",
                    f"observations[{index}]",
                )
            if key not in planned_keys:
                _fail(
                    "INVALID_REFERENCE",
                    f"观测键不在本次试验范围内: {key[0]}/{key[1]}/{key[2]}",
                    f"observations[{index}]",
                )
            if obs["source_id"] in seen_sources:
                _fail(
                    "VALIDATION_ERROR",
                    f"重复的来源 ID: {obs['source_id']}",
                    f"observations[{index}].source_id",
                )
            seen_keys.add(key)
            seen_sources.add(obs["source_id"])
            normalized.append(
                {
                    "case_id": obs["case_id"],
                    "row_id": obs["row_id"],
                    "rep": obs["rep"],
                    "source_id": obs["source_id"],
                    "facts": obs["facts"],
                }
            )
        stored_observations = sorted(
            normalized, key=lambda o: (o["case_id"], o["row_id"], o["rep"])
        )
    elif observations is not None:
        _fail("VALIDATION_ERROR", "mode=live 禁止传 observations", "observations")

    selected_case_ids = sorted({case_id for case_id, _ in selected_pairs})
    op_versions = sorted(
        {step["uses"] for case_id in selected_case_ids for step in metas[case_id].step_order}
    )
    case_pools = {case_id: sorted(metas[case_id].pools) for case_id in selected_case_ids}
    environment = {"profile": target_spec["profile"]}
    observation_window = {"trial_timeout_ms": policy.trial_timeout_ms}
    comparison_payload = {
        "target_id": target.id,
        "suite_id": revisions.suite.id,
        "suite_rev": revisions.suite.rev,
        "rows": [[case_id, row_id] for case_id, row_id in selected_pairs],
        "repeats": repeats,
        "mode": mode,
        "environment": environment,
        "operations": op_versions,
        "evaluator_version": policy.evaluator_version,
        "metric_version": policy.metric_version,
        "observation_window": observation_window,
    }
    comparison_sha = canonical_sha(comparison_payload)

    if basis_id is not None:
        basis = revisions.basis
        if basis is None:
            _fail("INVALID_REFERENCE", f"基准运行不存在: {basis_id}", "basis_id")
        assert basis is not None
        if basis.state != "FINISHED":
            _fail("BASIS_MISMATCH", "基准运行尚未完成", "basis_id")
        if basis.comparison_sha != comparison_sha:
            _fail("BASIS_MISMATCH", "基准与本次运行的范围或口径不一致", "basis_id")

    environment_fingerprint = canonical_sha(
        {
            "environment": environment,
            "evaluator_version": policy.evaluator_version,
            "metric_version": policy.metric_version,
            "observation_window": observation_window,
        }
    )
    manifest: dict[str, Any] = {
        "target": {"id": target.id, "rev": target.rev, "spec": target_spec},
        "suite": {
            "id": revisions.suite.id,
            "rev": revisions.suite.rev,
            "name": spec["name"],
        },
        "scope": scope,
        "mode": mode,
        "repeats": repeats,
        "selection": [{"case_id": case_id, "row_id": row_id} for case_id, row_id in selected_pairs],
        "operations": op_versions,
        "case_pools": case_pools,
        "environment": environment,
        "environment_fingerprint": environment_fingerprint,
        "evaluator_version": policy.evaluator_version,
        "metric_version": policy.metric_version,
        "observation_window": observation_window,
        "comparison_sha": comparison_sha,
        "basis_id": basis_id,
        "parent_id": parent_id,
    }
    if stored_observations is not None:
        manifest["observations"] = stored_observations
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
