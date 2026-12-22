"""Suite validation and run-manifest compilation.

Everything here is pure: no database, clock, filesystem or network access. The
service layer loads immutable records and hands them in as plain data.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any, Literal, NoReturn

from test_lens.shared.canonical import canonical_sha
from test_lens.shared.errors import CompileError
from test_lens.suites.registry import (
    MAX_FILL_VALUE_LENGTH,
    MAX_OPTION_TEXT_LENGTH,
    USES_PATTERN,
    AdapterCapabilities,
    OpSpec,
    Registry,
    valid_key_sequence,
    value_matches,
)
from test_lens.suites.registry import registry as default_registry


@dataclass(frozen=True)
class SystemSnapshot:
    id: str
    name: str
    description: str = ""


@dataclass(frozen=True)
class BuildSnapshot:
    id: str
    system_id: str
    build: str
    commit: str | None = None


@dataclass(frozen=True)
class EnvironmentSnapshot:
    id: str
    name: str
    adapter: str
    config: dict[str, Any]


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


FACT_ID_PATTERN = re.compile(r"^[A-Za-z][A-Za-z0-9_-]{0,63}$")
FACT_TYPES = frozenset({"int", "str", "bool", "number", "scalar", "json"})
HOSTED_ROLES = frozenset(
    {"button", "link", "summary", "checkbox", "radio", "tab", "menuitem", "textbox"}
)
TESTID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")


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


def _valid_target_text(value: str) -> bool:
    return (
        bool(value.strip())
        and len(value) <= 120
        and not any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
    )


def _validate_browser_args(uses: str, args: dict[str, Any], field_path: str) -> None:
    if uses == "browser.open@1":
        path = args.get("path")
        if isinstance(path, str) and not _valid_internal_path(path):
            _fail("VALIDATION_ERROR", "打开路径必须是站内路径", f"{field_path}.path")
        return
    if uses == "browser.press@1":
        key = args.get("key")
        if isinstance(key, str) and not valid_key_sequence(key):
            _fail("VALIDATION_ERROR", "按键必须是支持的固定键名或组合键", f"{field_path}.key")
        return
    if uses not in (
        "browser.click@1",
        "browser.read@1",
        "browser.fill@1",
        "browser.select@1",
        "browser.check@1",
        "browser.hover@1",
        "browser.wait@1",
    ):
        return
    if uses == "browser.wait@1" and set(args) == {"path"}:
        path = args.get("path")
        if isinstance(path, str) and not _valid_internal_path(path):
            _fail("VALIDATION_ERROR", "等待路径必须是站内路径", f"{field_path}.path")
        return
    extra_keys = {"nth"}
    if uses == "browser.fill@1":
        extra_keys.add("value")
    elif uses == "browser.select@1":
        extra_keys |= {"value", "option_label"}
    elif uses == "browser.check@1":
        extra_keys |= {"checked"}
    locator_keys = set(args) - extra_keys
    if locator_keys == {"testid"}:
        testid = args["testid"]
        if isinstance(testid, str) and TESTID_PATTERN.fullmatch(testid) is None:
            _fail("VALIDATION_ERROR", "测试标识格式无效", f"{field_path}.testid")
    elif locator_keys == {"role", "name"}:
        role = args.get("role")
        name = args.get("name")
        if isinstance(role, str) and role not in HOSTED_ROLES:
            _fail("VALIDATION_ERROR", f"控件角色不受支持: {role}", f"{field_path}.role")
        if isinstance(name, str) and not _valid_target_text(name):
            _fail("VALIDATION_ERROR", "控件名称无效", f"{field_path}.name")
    elif locator_keys == {"label"}:
        label = args.get("label")
        if isinstance(label, str) and not _valid_target_text(label):
            _fail("VALIDATION_ERROR", "控件标签无效", f"{field_path}.label")
    elif locator_keys == {"placeholder"}:
        placeholder = args.get("placeholder")
        if isinstance(placeholder, str) and not _valid_target_text(placeholder):
            _fail("VALIDATION_ERROR", "控件占位符无效", f"{field_path}.placeholder")
    else:
        _fail("VALIDATION_ERROR", "控件定位参数无效", f"{field_path}")
    if "nth" in args:
        nth = args["nth"]
        if isinstance(nth, int) and not (0 <= nth <= 9999):
            _fail("VALIDATION_ERROR", "控件匹配序号无效", f"{field_path}.nth")
    if uses == "browser.fill@1":
        value = args.get("value")
        if isinstance(value, str) and (
            len(value) > MAX_FILL_VALUE_LENGTH
            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in value)
        ):
            _fail("VALIDATION_ERROR", "填写值无效或超出长度上限", f"{field_path}.value")
    if uses == "browser.select@1":
        for option_key in ("value", "option_label"):
            if option_key not in args:
                continue
            option = args.get(option_key)
            if isinstance(option, str) and (
                len(option) == 0
                or len(option) > MAX_OPTION_TEXT_LENGTH
                or (option_key == "option_label" and not option.strip())
                or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in option)
            ):
                _fail(
                    "VALIDATION_ERROR",
                    "选择项无效或超出长度上限",
                    f"{field_path}.{option_key}",
                )


@dataclass
class _CaseMeta:
    rows: dict[str, dict[str, Any]]
    steps: dict[str, OpSpec]
    step_order: list[dict[str, Any]]
    checks: list[dict[str, Any]]
    pools: set[str] = field(default_factory=set)
    sources: dict[str, dict[str, str]] = field(default_factory=dict)
    external: bool = False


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

        steps = case.get("steps", [])
        sources = case.get("sources", {})
        if steps and sources:
            _fail(
                "VALIDATION_ERROR",
                "用例不能同时声明步骤和外部事实来源",
                f"{cfield}.sources",
            )
        if not steps and not sources:
            _fail(
                "VALIDATION_ERROR",
                "用例至少需要步骤或外部事实来源",
                f"{cfield}.steps",
            )
        external = bool(sources) and not steps
        seen_steps: set[str] = set()
        prior: dict[str, OpSpec] = {}
        pools: set[str] = set()
        if external:
            for source_name, fields in sources.items():
                sfield = f"{cfield}.sources.{source_name}"
                if FACT_ID_PATTERN.fullmatch(source_name) is None:
                    _fail("VALIDATION_ERROR", f"无效的来源名: {source_name}", sfield)
                if not isinstance(fields, dict) or not fields:
                    _fail("VALIDATION_ERROR", f"来源 {source_name} 至少声明一个字段", sfield)
                for field_name, field_type in fields.items():
                    ffield = f"{sfield}.{field_name}"
                    if FACT_ID_PATTERN.fullmatch(field_name) is None:
                        _fail("VALIDATION_ERROR", f"无效的字段名: {field_name}", ffield)
                    if field_type not in FACT_TYPES:
                        _fail(
                            "VALIDATION_ERROR",
                            f"未知的字段类型: {field_type}",
                            ffield,
                        )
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
            variant = next((item for item in op.variants() if set(args) == set(item)), None)
            if variant is None:
                expected = " 或 ".join(str(sorted(item)) for item in op.variants())
                _fail(
                    "VALIDATION_ERROR",
                    f"步骤 {step_id} 的参数必须恰好为 {expected}",
                    f"{sfield}.args",
                )
            assert variant is not None
            for arg_name, arg_value in args.items():
                afield = f"{sfield}.args.{arg_name}"
                expected_type = variant[arg_name]
                if _is_var_ref(arg_value):
                    _validate_step_ref(arg_value["$"], rows, prior, afield, expected_type, reg)
                elif not value_matches(expected_type, arg_value):
                    _fail(
                        "VALIDATION_ERROR",
                        f"参数 {arg_name} 类型不符合 {expected_type}",
                        afield,
                    )
            _validate_browser_args(uses, args, f"{sfield}.args")
            if uses == "browser.fill@1" and _is_var_ref(args.get("value")):
                ref = args["value"]["$"]
                if isinstance(ref, str) and ref.startswith("row."):
                    key = ref.split(".", 1)[1]
                    for row in rows:
                        row_value = row["values"][key]
                        if isinstance(row_value, str) and (
                            len(row_value) > MAX_FILL_VALUE_LENGTH
                            or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in row_value)
                        ):
                            _fail(
                                "VALIDATION_ERROR",
                                "填写值无效或超出长度上限",
                                f"{sfield}.args.value",
                            )
            if uses == "browser.select@1":
                for option_key in ("value", "option_label"):
                    option_value = args.get(option_key)
                    if not _is_var_ref(option_value):
                        continue
                    ref = option_value["$"]
                    if isinstance(ref, str) and ref.startswith("row."):
                        key = ref.split(".", 1)[1]
                        for row in rows:
                            row_value = row["values"][key]
                            if isinstance(row_value, str) and (
                                len(row_value) == 0
                                or len(row_value) > MAX_OPTION_TEXT_LENGTH
                                or (option_key == "option_label" and not row_value.strip())
                                or any(ord(ch) < 0x20 or ord(ch) == 0x7F for ch in row_value)
                            ):
                                _fail(
                                    "VALIDATION_ERROR",
                                    "选择项无效或超出长度上限",
                                    f"{sfield}.args.{option_key}",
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
            if external:
                declared = sources.get(parts[1])
                if declared is None:
                    _fail(
                        "INVALID_REFERENCE",
                        f"未声明的来源: {parts[1]}",
                        f"{hfield}.actual",
                    )
                assert declared is not None
                if parts[2] not in declared:
                    _fail(
                        "INVALID_REFERENCE",
                        f"来源 {parts[1]} 没有声明字段 {parts[2]}",
                        f"{hfield}.actual",
                    )
            else:
                step_op = all_steps.get(parts[1])
                if step_op is None:
                    _fail(
                        "INVALID_REFERENCE",
                        f"引用了不存在的步骤: {parts[1]}",
                        f"{hfield}.actual",
                    )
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
            sources=sources,
            external=external,
        )
    return metas


def compile_run(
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
    spec = suite.spec
    metas = validate_suite(spec, reg)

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

    all_rows: list[tuple[str, str]] = []
    for case in spec["cases"]:
        for row in case["rows"]:
            all_rows.append((case["id"], row["id"]))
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
                    f"selection 引用了不存在的用例行: {pair[0]}/{pair[1]}",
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
            _fail("VALIDATION_ERROR", "parent 必须属于同一被测系统", "selection.parent_run_id")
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
        _fail("EMPTY_SCOPE", "运行范围为 0 条试验", "selection")
    if expected > 1000:
        _fail("LIMIT_EXCEEDED", "单批试验数不能超过 1000", "repeats")

    planned: list[PlannedTrial] = []
    for case_id, row_id in selected_pairs:
        for rep in range(1, repeats + 1):
            planned.append(PlannedTrial(case_id, row_id, rep))

    selected_case_ids = sorted({case_id for case_id, _ in selected_pairs})
    if source.kind == "live" and any(metas[case_id].external for case_id in selected_case_ids):
        _fail(
            "VALIDATION_ERROR",
            "外部事实用例只能通过导入评测运行",
            "suite",
        )
    op_versions = sorted(
        {step["uses"] for case_id in selected_case_ids for step in metas[case_id].step_order}
    )
    if capabilities is not None:
        unsupported = [uses for uses in op_versions if uses not in capabilities.operations]
        if unsupported:
            _fail(
                "UNSUPPORTED_OPERATION",
                f"运行环境不支持操作: {', '.join(unsupported)}",
                "environment_id",
            )

    case_pools = {case_id: sorted(metas[case_id].pools) for case_id in selected_case_ids}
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
