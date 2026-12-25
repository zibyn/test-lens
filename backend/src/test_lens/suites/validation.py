"""Pure test-definition validation.

Everything here is pure: no database, clock, filesystem or network access. The
test-design side validates columns, references, sources/steps exclusivity,
operation arguments and check conditions independently of any run environment.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, NoReturn

from test_lens.shared.errors import CompileError
from test_lens.shared.schemas import ID_PATTERN
from test_lens.suites.registry import (
    MAX_FILL_VALUE_LENGTH,
    MAX_OPTION_TEXT_LENGTH,
    USES_PATTERN,
    OpSpec,
    Registry,
    valid_key_sequence,
    value_matches,
)
from test_lens.suites.registry import registry as default_registry


@dataclass(frozen=True)
class ValidatedCase:
    rows: dict[str, dict[str, Any]]
    steps: dict[str, OpSpec]
    step_order: tuple[dict[str, Any], ...]
    checks: tuple[dict[str, Any], ...]
    pools: tuple[str, ...]
    sources: dict[str, dict[str, str]]
    external: bool
    operations: tuple[str, ...]


@dataclass(frozen=True)
class ValidatedSuite:
    cases: dict[str, ValidatedCase]
    rows: tuple[tuple[str, str], ...]

    def operations_for(self, case_ids: list[str]) -> tuple[str, ...]:
        return tuple(
            sorted({uses for case_id in case_ids for uses in self.cases[case_id].operations})
        )

    def case_pools(self, case_ids: list[str]) -> dict[str, list[str]]:
        return {case_id: list(self.cases[case_id].pools) for case_id in case_ids}

    def has_external(self, case_ids: list[str]) -> bool:
        return any(self.cases[case_id].external for case_id in case_ids)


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


def validate_suite(spec: dict[str, Any], reg: Registry = default_registry) -> ValidatedSuite:
    """Validate a suite definition; returns validated cases for planning."""
    cases = spec.get("cases", [])
    if not cases:
        _fail("VALIDATION_ERROR", "测试集至少需要一个用例", "spec.cases")
    seen_cases: set[str] = set()
    metas: dict[str, ValidatedCase] = {}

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
                if isinstance(expected, str) and not expected.strip():
                    _fail(
                        "VALIDATION_ERROR",
                        "检查项缺少独立预期值，必须由用户填写并确认",
                        f"{hfield}.expected",
                    )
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
        metas[case_id] = ValidatedCase(
            rows=row_map,
            steps=all_steps,
            step_order=tuple(steps),
            checks=tuple(checks),
            pools=tuple(sorted(pools)),
            sources=sources,
            external=external,
            operations=tuple(sorted({step["uses"] for step in steps})),
        )
    all_rows = tuple((case["id"], row["id"]) for case in cases for row in case["rows"])
    return ValidatedSuite(cases=metas, rows=all_rows)


# --- AI check suggestions: draft context and semantic validation (pure) ---

MAX_SAFE_INTEGER = 9007199254740991
MAX_CONTEXT_BYTES = 64_000
BROWSER_SUGGESTION_ACTIONS = (
    "open",
    "click",
    "read",
    "fill",
    "press",
    "select",
    "check",
    "hover",
    "wait",
)
SUGGESTION_OPS = ("eq", "gte", "lte")
SUGGESTION_EXPECTED_TYPES = ("text", "int", "bool")
SUGGESTION_EXPECTED_SOURCES = ("literal", "row", "unconfirmed")
UNCONFIRMED_EXPECTATION_GAP = "预期值尚未由用户确认，发布前必须填写并核实"


class SuggestionSemanticError(ValueError):
    pass


def _normalize_evidence_type(raw_type: str) -> str:
    if raw_type == "str":
        return "text"
    return raw_type


def _expected_type_constraint(evidence_type: str) -> str | None:
    if evidence_type in SUGGESTION_EXPECTED_TYPES:
        return evidence_type
    return None


def _legacy_assistant_sources_shape(sources: Any) -> bool:
    if not isinstance(sources, dict) or set(sources) != {"assistant", "business"}:
        return False
    return sources.get("assistant") == {"claim_created": "bool"} and sources.get("business") == {
        "issued_count": "int"
    }


def _legacy_assistant_case_shape(case: dict[str, Any]) -> bool:
    return _legacy_assistant_sources_shape(case.get("sources"))


def _legacy_assistant_discovery_sources_shape(raw_sources: Any) -> bool:
    if not isinstance(raw_sources, list):
        return False
    sources: dict[str, dict[str, str]] = {}
    for source in raw_sources:
        if not isinstance(source, dict):
            return False
        name = source.get("name")
        fields = source.get("fields")
        if not isinstance(name, str) or name in sources or not isinstance(fields, list):
            return False
        entries: dict[str, str] = {}
        for field in fields:
            if not isinstance(field, dict):
                return False
            field_name = field.get("name")
            field_type = field.get("type")
            if not isinstance(field_name, str) or not isinstance(field_type, str):
                return False
            entries[field_name] = field_type
        sources[name] = entries
    return _legacy_assistant_sources_shape(sources)


def _legacy_assistant_check_shape(check: dict[str, Any]) -> bool:
    expected = check.get("expected")
    matches_manual = type(expected) is int and expected == 1
    matches_discovery = (
        check.get("expectedMode") == "literal"
        and check.get("expectedLiteral") == "1"
        and check.get("expectedType") == "int"
    )
    return (
        check.get("id") == "created_once"
        and check.get("actual") == "facts.business.issued_count"
        and check.get("op") == "eq"
        and check.get("block") is True
        and (matches_manual or matches_discovery)
    )


def _columns_from_rows(rows: Any) -> list[dict[str, str]]:
    columns: dict[str, str] = {}
    if not isinstance(rows, list):
        return []
    for row in rows:
        if not isinstance(row, dict):
            continue
        values = row.get("values")
        if not isinstance(values, dict):
            continue
        for key, value in values.items():
            if not isinstance(key, str) or FACT_ID_PATTERN.fullmatch(key) is None:
                continue
            if key in columns:
                continue
            if type(value) is bool:
                columns[key] = "bool"
            elif type(value) is int or type(value) is float:
                columns[key] = "int"
            else:
                columns[key] = "text"
    return [{"key": key, "type": value} for key, value in columns.items()]


def _manual_columns(raw_columns: Any, rows: Any) -> list[dict[str, str]]:
    columns: list[dict[str, str]] = []
    if isinstance(raw_columns, list):
        seen: set[str] = set()
        for item in raw_columns:
            if not isinstance(item, dict):
                continue
            key = item.get("key")
            column_type = item.get("type")
            if (
                isinstance(key, str)
                and key not in seen
                and FACT_ID_PATTERN.fullmatch(key) is not None
                and column_type in ("text", "int", "bool")
            ):
                columns.append({"key": key, "type": column_type})
                seen.add(key)
    return columns if columns else _columns_from_rows(rows)


def _manual_checks(
    raw_checks: Any,
    columns: list[dict[str, str]],
    *,
    legacy_assistant: bool,
) -> list[dict[str, Any]]:
    column_types = {column["key"]: column["type"] for column in columns}
    checks: list[dict[str, Any]] = []
    if not isinstance(raw_checks, list):
        return checks
    seen: set[str] = set()
    for raw in raw_checks:
        if not isinstance(raw, dict):
            continue
        check_id = raw.get("id")
        if (
            not isinstance(check_id, str)
            or re.fullmatch(ID_PATTERN, check_id) is None
            or check_id.startswith("sys_")
            or check_id in seen
        ):
            continue
        actual = raw.get("actual")
        op = raw.get("op")
        block = raw.get("block")
        if (
            not isinstance(actual, str)
            or not actual
            or op not in SUGGESTION_OPS
            or type(block) is not bool
        ):
            continue
        expected = raw.get("expected")
        expected_source = "literal"
        expected_literal = ""
        expected_type = "text"
        expected_row_key = ""
        if (
            isinstance(expected, dict)
            and set(expected) == {"$"}
            and isinstance(expected.get("$"), str)
            and expected["$"].startswith("row.")
        ):
            expected_source = "row"
            expected_row_key = expected["$"][4:]
            expected_type = column_types.get(expected_row_key, "text")
        elif type(expected) is bool:
            expected_literal = "true" if expected else "false"
            expected_type = "bool"
        elif type(expected) is int:
            expected_literal = str(expected)
            expected_type = "int"
        elif isinstance(expected, str):
            expected_literal = expected
            expected_type = "text"
        else:
            continue
        depends = raw.get("depends_on_window")
        if depends is not None and type(depends) is not bool:
            depends = None
        implicit_window = legacy_assistant and _legacy_assistant_check_shape(raw)
        window_protected = depends is True or implicit_window
        checks.append(
            {
                "id": check_id,
                "actual": actual,
                "op": op,
                "expected_source": expected_source,
                "expected_literal": expected_literal,
                "expected_type": expected_type,
                "expected_row_key": expected_row_key,
                "block": block,
                "depends_on_window": depends,
                "window_protected": window_protected,
            }
        )
        seen.add(check_id)
    return checks


def _manual_context_cases(content: dict[str, Any], hints: list[str]) -> list[dict[str, Any]]:
    spec = content.get("spec")
    if not isinstance(spec, dict):
        hints.append("先完善测试集定义后再请求检查建议。")
        return []
    ui = content.get("ui")
    ui_columns = ui.get("columns") if isinstance(ui, dict) else None
    raw_cases = spec.get("cases")
    if not isinstance(raw_cases, list) or not raw_cases:
        hints.append("先在清单中创建用例并填写输入样例，再请求检查建议。")
        return []
    global_binding = spec.get("execution_binding")
    cases: list[dict[str, Any]] = []
    for index, raw_case in enumerate(raw_cases):
        if not isinstance(raw_case, dict):
            continue
        case_id = raw_case.get("id")
        if not isinstance(case_id, str) or re.fullmatch(ID_PATTERN, case_id) is None:
            hints.append("存在无效的用例编号，请先修正后再请求检查建议。")
            continue
        raw_steps = raw_case.get("steps") if isinstance(raw_case.get("steps"), list) else []
        raw_sources = raw_case.get("sources") if isinstance(raw_case.get("sources"), dict) else {}
        if global_binding in ("steps", "external_sources"):
            binding = global_binding
        elif raw_steps and not raw_sources:
            binding = "steps"
        elif raw_sources and not raw_steps:
            binding = "external_sources"
        else:
            binding = ""
        columns = _manual_columns(
            ui_columns[index] if isinstance(ui_columns, list) and index < len(ui_columns) else None,
            raw_case.get("rows"),
        )
        evidence: list[dict[str, Any]] = []
        steps_meta: list[dict[str, Any]] = []
        if binding == "steps":
            seen_steps: set[str] = set()
            for step_index, raw_step in enumerate(raw_steps):
                if not isinstance(raw_step, dict):
                    continue
                step_id = raw_step.get("id")
                uses = raw_step.get("uses")
                if (
                    not isinstance(step_id, str)
                    or re.fullmatch(ID_PATTERN, step_id) is None
                    or step_id in seen_steps
                    or not isinstance(uses, str)
                ):
                    continue
                op_spec = default_registry.get(uses)
                if op_spec is None:
                    continue
                seen_steps.add(step_id)
                steps_meta.append({"id": step_id, "uses": uses, "index": step_index})
                for output_name, output_type in op_spec.outputs.items():
                    normalized = _normalize_evidence_type(output_type)
                    evidence.append(
                        {
                            "ref": f"facts.{step_id}.{output_name}",
                            "kind": "step",
                            "type": normalized,
                            "label": f"步骤 {step_id}（{uses}）输出 {output_name}",
                            "step_id": step_id,
                            "step_index": step_index,
                            "order_valid": True,
                        }
                    )
        elif binding == "external_sources":
            for source_name, fields in raw_sources.items():
                if (
                    not isinstance(source_name, str)
                    or FACT_ID_PATTERN.fullmatch(source_name) is None
                    or not isinstance(fields, dict)
                ):
                    continue
                for field_name, field_type in fields.items():
                    if (
                        not isinstance(field_name, str)
                        or FACT_ID_PATTERN.fullmatch(field_name) is None
                        or field_type not in FACT_TYPES
                    ):
                        continue
                    evidence.append(
                        {
                            "ref": f"facts.{source_name}.{field_name}",
                            "kind": "source",
                            "type": _normalize_evidence_type(field_type),
                            "label": f"来源 {source_name} 的字段 {field_name}",
                        }
                    )
        legacy_assistant = binding == "external_sources" and _legacy_assistant_case_shape(raw_case)
        checks = _manual_checks(raw_case.get("checks"), columns, legacy_assistant=legacy_assistant)
        if not evidence:
            if binding == "steps":
                hints.append("先在步骤中添加可读取的步骤输出，再请求检查建议。")
            elif binding == "external_sources":
                hints.append("先在取证来源中声明来源和字段，再请求检查建议。")
            else:
                hints.append("请先选择受信任执行绑定或补充步骤/来源字段后再请求检查建议。")
        cases.append(
            {
                "case_id": case_id,
                "binding": binding,
                "browser_read_only": False,
                "columns": columns,
                "evidence": evidence,
                "steps": steps_meta,
                "checks": checks,
            }
        )
    if not cases:
        hints.append("先在清单中创建有效的用例并填写输入样例，再请求检查建议。")
    return cases


def _discovery_columns(content: dict[str, Any]) -> list[dict[str, str]]:
    raw_rows = content.get("rows")
    columns: list[dict[str, str]] = []
    seen: set[str] = set()
    if not isinstance(raw_rows, list):
        return columns
    for row in raw_rows:
        if not isinstance(row, dict):
            continue
        fields = row.get("fields")
        if not isinstance(fields, list):
            continue
        for field in fields:
            if not isinstance(field, dict):
                continue
            key = field.get("key")
            field_type = field.get("type")
            if (
                isinstance(key, str)
                and FACT_ID_PATTERN.fullmatch(key) is not None
                and field_type in SUGGESTION_EXPECTED_TYPES
                and key not in seen
            ):
                columns.append({"key": key, "type": field_type})
                seen.add(key)
    return columns


def _discovery_checks(content: dict[str, Any], *, legacy_assistant: bool) -> list[dict[str, Any]]:
    checks: list[dict[str, Any]] = []
    raw_checks = content.get("checks")
    if not isinstance(raw_checks, list):
        return checks
    seen: set[str] = set()
    for raw in raw_checks:
        if not isinstance(raw, dict):
            continue
        check_id = raw.get("id")
        if (
            not isinstance(check_id, str)
            or re.fullmatch(ID_PATTERN, check_id) is None
            or check_id.startswith("sys_")
            or check_id in seen
        ):
            continue
        actual = raw.get("actual")
        op = raw.get("op")
        expected_mode = raw.get("expectedMode")
        expected_type = raw.get("expectedType")
        expected_literal = raw.get("expectedLiteral")
        expected_row_key = raw.get("expectedRowKey")
        block = raw.get("block")
        if (
            not isinstance(actual, str)
            or not actual
            or op not in SUGGESTION_OPS
            or expected_mode not in ("literal", "row")
            or expected_type not in SUGGESTION_EXPECTED_TYPES
            or not isinstance(expected_literal, str)
            or not isinstance(expected_row_key, str)
            or type(block) is not bool
        ):
            continue
        depends = raw.get("dependsOnWindow")
        if depends is not None and type(depends) is not bool:
            depends = None
        implicit_window = legacy_assistant and _legacy_assistant_check_shape(raw)
        window_protected = depends is True or implicit_window
        checks.append(
            {
                "id": check_id,
                "actual": actual,
                "op": op,
                "expected_source": expected_mode,
                "expected_literal": expected_literal if expected_mode == "literal" else "",
                "expected_type": expected_type,
                "expected_row_key": expected_row_key if expected_mode == "row" else "",
                "block": block,
                "depends_on_window": depends,
                "window_protected": window_protected,
            }
        )
        seen.add(check_id)
    return checks


def _discovery_context_cases(content: dict[str, Any], hints: list[str]) -> list[dict[str, Any]]:
    raw_case_id = content.get("caseId")
    case_id = raw_case_id.strip() if isinstance(raw_case_id, str) else ""
    if not case_id or re.fullmatch(ID_PATTERN, case_id) is None:
        hints.append("请先填写有效的用例 ID 后再请求检查建议。")
        return []
    raw_binding = content.get("binding")
    binding = raw_binding if raw_binding in ("steps", "external_sources") else ""
    legacy_assistant = binding == "external_sources" and _legacy_assistant_discovery_sources_shape(
        content.get("sources")
    )
    columns = _discovery_columns(content)
    evidence: list[dict[str, Any]] = []
    steps_meta: list[dict[str, Any]] = []
    if binding == "steps":
        raw_steps = content.get("steps")
        valid_steps: list[dict[str, Any]] = []
        seen_steps: set[str] = set()
        if isinstance(raw_steps, list):
            for step_index, raw_step in enumerate(raw_steps):
                if not isinstance(raw_step, dict):
                    continue
                step_id = raw_step.get("id")
                action = raw_step.get("action")
                if (
                    not isinstance(step_id, str)
                    or re.fullmatch(ID_PATTERN, step_id) is None
                    or step_id in seen_steps
                    or action not in BROWSER_SUGGESTION_ACTIONS
                ):
                    continue
                seen_steps.add(step_id)
                valid_steps.append(
                    {
                        "id": step_id,
                        "uses": f"browser.{action}@1",
                        "index": step_index,
                        "action": action,
                    }
                )
        first_is_open = bool(valid_steps) and valid_steps[0]["action"] == "open"
        seen_open = False
        for step in valid_steps:
            has_prior_open = seen_open
            if step["action"] == "open":
                seen_open = True
            steps_meta.append({"id": step["id"], "uses": step["uses"], "index": step["index"]})
            if step["action"] == "read":
                order_valid = first_is_open and has_prior_open
                evidence.append(
                    {
                        "ref": f"facts.{step['id']}.text",
                        "kind": "step",
                        "type": "text",
                        "label": f"读取步骤 {step['id']} 的文字",
                        "step_id": step["id"],
                        "step_index": step["index"],
                        "order_valid": order_valid,
                    }
                )
        if not evidence:
            hints.append("先在步骤中添加浏览器读取动作并确认要读取的控件，再请求检查建议。")
    elif binding == "external_sources":
        raw_sources = content.get("sources")
        if isinstance(raw_sources, list):
            for source in raw_sources:
                if not isinstance(source, dict):
                    continue
                source_name = source.get("name")
                fields = source.get("fields")
                if (
                    not isinstance(source_name, str)
                    or FACT_ID_PATTERN.fullmatch(source_name) is None
                    or not isinstance(fields, list)
                ):
                    continue
                seen_fields: set[str] = set()
                for field in fields:
                    if not isinstance(field, dict):
                        continue
                    field_name = field.get("name")
                    field_type = field.get("type")
                    if (
                        not isinstance(field_name, str)
                        or FACT_ID_PATTERN.fullmatch(field_name) is None
                        or field_type not in FACT_TYPES
                        or field_name in seen_fields
                    ):
                        continue
                    seen_fields.add(field_name)
                    evidence.append(
                        {
                            "ref": f"facts.{source_name}.{field_name}",
                            "kind": "source",
                            "type": _normalize_evidence_type(field_type),
                            "label": f"来源 {source_name} 的字段 {field_name}",
                        }
                    )
        if not evidence:
            hints.append("先在取证来源中声明来源和字段，再请求检查建议。")
    else:
        hints.append("请先选择受信任执行绑定（步骤或外部事实来源）后再请求检查建议。")
    cases = [
        {
            "case_id": case_id,
            "binding": binding,
            "browser_read_only": binding == "steps",
            "columns": columns,
            "evidence": evidence,
            "steps": steps_meta,
            "checks": _discovery_checks(content, legacy_assistant=legacy_assistant),
        }
    ]
    return cases


def build_suggestion_context(kind: str, content: dict[str, Any]) -> dict[str, Any]:
    hints: list[str] = []
    if kind == "manual":
        cases = _manual_context_cases(content, hints)
    elif kind == "discovery":
        cases = _discovery_context_cases(content, hints)
    else:
        raise SuggestionSemanticError("该草稿类型不支持检查建议")
    return {"cases": cases, "hints": hints}


def _suggestion_bounded_text(
    value: Any, limit: int, label: str, *, allow_empty: bool = False
) -> str:
    if not isinstance(value, str):
        raise SuggestionSemanticError(f"{label}必须是文本")
    if any((ord(ch) < 0x20 and ch not in "\n\t") or ord(ch) == 0x7F for ch in value):
        raise SuggestionSemanticError(f"{label}包含无效字符")
    trimmed = value.strip()
    if not allow_empty and not trimmed:
        raise SuggestionSemanticError(f"{label}不能为空")
    if len(value) > limit:
        raise SuggestionSemanticError(f"{label}超过长度上限")
    return value


def _parse_int_literal(raw: str, label: str) -> int:
    trimmed = raw.strip()
    if re.fullmatch(r"-?\d+", trimmed) is None:
        raise SuggestionSemanticError(f"{label}必须是整数")
    parsed = int(trimmed)
    if abs(parsed) > MAX_SAFE_INTEGER:
        raise SuggestionSemanticError(f"{label}超出安全整数范围")
    return parsed


def _zero_passes(op: str, expected: int) -> bool:
    if op == "eq":
        return 0 == expected
    if op == "gte":
        return 0 >= expected
    return 0 <= expected


def _count_term(op: str, expected: int) -> str:
    if expected == 1:
        if op == "eq":
            return "恰好一次"
        if op == "lte":
            return "至多一次"
        return "至少一次"
    if op == "eq":
        return f"等于 {expected} 条"
    if op == "lte":
        return f"至多 {expected} 条"
    return f"至少 {expected} 条"


def _describe_zero(op: str, expected: int) -> tuple[str, str]:
    outcome = "通过" if _zero_passes(op, expected) else "失败"
    return f"{_count_term(op, expected)}（零条判{outcome}）", outcome


def _zero_count_text(
    old: dict[str, Any] | None, suggested: dict[str, Any], evidence: dict[str, Any]
) -> str:
    if evidence["type"] != "int":
        return "非数量检查：不按 0 条与 1 条比较。"
    new_source = suggested["expected_source"]
    new_literal = suggested["expected_literal"]
    if new_source == "literal" and new_literal.strip() != "":
        new_expected = _parse_int_literal(new_literal, "建议预期")
        new_label, new_outcome = _describe_zero(suggested["op"], new_expected)
        parts = [f"零条（0 条）时：建议值「{new_label}」"]
        if (
            old is not None
            and old["expected_source"] == "literal"
            and old["expected_literal"].strip() != ""
        ):
            old_expected = _parse_int_literal(old["expected_literal"], "旧预期")
            old_label, old_outcome = _describe_zero(old["op"], old_expected)
            if old_label != new_label or old_outcome != new_outcome:
                parts = [f"零条（0 条）时：旧值「{old_label}」，建议值「{new_label}」"]
        parts.append("。恰好一次要求恰好 1 条（零条判失败）；至多一次允许零条（判通过）。")
        return "".join(parts)
    return (
        "预期由样例字段或人工确认提供；恰好一次要求恰好 1 条（零条判失败），"
        "至多一次允许零条（判通过）。"
    )


def _find_evidence(case: dict[str, Any], path: str) -> dict[str, Any] | None:
    for evidence in case.get("evidence", []):
        if evidence.get("ref") == path:
            return evidence
    return None


def validate_check_suggestions(
    raw_suggestions: list[dict[str, Any]],
    context: dict[str, Any],
) -> list[dict[str, Any]]:
    cases_by_id = {case["case_id"]: case for case in context.get("cases", [])}
    used_new_ids: dict[str, set[str]] = {
        case_id: {check["id"] for check in case.get("checks", [])}
        for case_id, case in cases_by_id.items()
    }
    results: list[dict[str, Any]] = []
    for index, raw in enumerate(raw_suggestions, start=1):
        prefix = f"第 {index} 条检查建议"
        case_id = raw.get("case_id")
        if not isinstance(case_id, str):
            raise SuggestionSemanticError(f"{prefix}引用了不存在的用例")
        case = cases_by_id.get(case_id)
        if case is None:
            raise SuggestionSemanticError(f"{prefix}引用了不存在的用例")
        action = raw.get("action")
        if action not in ("add", "update"):
            raise SuggestionSemanticError(f"{prefix}的操作类型无效")
        path = raw.get("actual")
        if not isinstance(path, str):
            raise SuggestionSemanticError(f"{prefix}缺少证据路径")
        evidence = _find_evidence(case, path)
        if evidence is None:
            raise SuggestionSemanticError(f"{prefix}引用了不存在的证据路径：{path}")
        if case["binding"] == "steps" and not evidence.get("order_valid", True):
            raise SuggestionSemanticError(f"{prefix}引用的步骤顺序无效")
        if case["browser_read_only"] and (evidence["kind"] != "step" or evidence["type"] != "text"):
            raise SuggestionSemanticError(f"{prefix}只能引用确认步骤的读取文字")
        op = raw.get("op")
        if op not in SUGGESTION_OPS:
            raise SuggestionSemanticError(f"{prefix}的判断方式无效")
        expected_source = raw.get("expected_source")
        if expected_source not in SUGGESTION_EXPECTED_SOURCES:
            raise SuggestionSemanticError(f"{prefix}的预期来源无效")
        expected_type = raw.get("expected_type")
        if expected_type not in SUGGESTION_EXPECTED_TYPES:
            raise SuggestionSemanticError(f"{prefix}的预期类型无效")
        block = raw.get("block")
        if type(block) is not bool:
            raise SuggestionSemanticError(f"{prefix}的关键项标记无效")
        raw_window = raw.get("depends_on_window")
        if raw_window is not None and type(raw_window) is not bool:
            raise SuggestionSemanticError(f"{prefix}的观察窗口标记无效")
        business_meaning = _suggestion_bounded_text(
            raw.get("business_meaning"), 500, f"{prefix}的业务含义"
        ).strip()
        limits = _suggestion_bounded_text(raw.get("limits"), 500, f"{prefix}的局限").strip()

        old_check: dict[str, Any] | None = None
        old_value: dict[str, Any] | None = None
        existing_checks = {check["id"]: check for check in case.get("checks", [])}
        raw_check_id = raw.get("check_id")
        if not isinstance(raw_check_id, str):
            raise SuggestionSemanticError(f"{prefix}缺少检查项编号")
        raw_check_id = raw_check_id.strip()
        if action == "update":
            old_check = existing_checks.get(raw_check_id)
            if old_check is None:
                raise SuggestionSemanticError(f"{prefix}更新的检查项不存在")
            check_id = raw_check_id
            if old_check["block"] and not block:
                raise SuggestionSemanticError(f"{prefix}不得自动削弱关键项")
            old_window = (
                old_check.get("depends_on_window") is True
                or old_check.get("window_protected") is True
            )
            if old_window and raw_window is False:
                raise SuggestionSemanticError(f"{prefix}不得放宽观察窗口")
            old_value = {
                "id": old_check["id"],
                "actual": old_check["actual"],
                "op": old_check["op"],
                "expected_source": old_check["expected_source"],
                "expected_literal": old_check["expected_literal"],
                "expected_type": old_check["expected_type"],
                "expected_row_key": old_check["expected_row_key"],
                "block": old_check["block"],
                "depends_on_window": old_check.get("depends_on_window"),
            }
            depends_on_window = True if raw_window is None and old_window else raw_window
        else:
            if raw_check_id:
                if re.fullmatch(ID_PATTERN, raw_check_id) is None or raw_check_id.startswith(
                    "sys_"
                ):
                    raise SuggestionSemanticError(f"{prefix}的检查项编号无效")
                check_id = raw_check_id
            else:
                suffix = 1
                while f"check-{suffix}" in used_new_ids[case_id]:
                    suffix += 1
                check_id = f"check-{suffix}"
            if check_id in used_new_ids[case_id]:
                raise SuggestionSemanticError(f"{prefix}的检查项编号已存在")
            used_new_ids[case_id].add(check_id)
            depends_on_window = raw_window

        expected_literal = raw.get("expected_literal", "")
        expected_row_key = raw.get("expected_row_key", "")
        if not isinstance(expected_literal, str) or not isinstance(expected_row_key, str):
            raise SuggestionSemanticError(f"{prefix}的预期格式无效")
        expected_literal = _suggestion_bounded_text(
            expected_literal, 1000, f"{prefix}的预期值", allow_empty=True
        )
        if expected_row_key.strip() and len(expected_row_key.strip()) > 64:
            raise SuggestionSemanticError(f"{prefix}的样例字段名超过长度上限")
        expected_row_key = expected_row_key.strip()
        constraint = _expected_type_constraint(evidence["type"])
        if expected_source == "unconfirmed":
            if expected_literal.strip() or expected_row_key:
                raise SuggestionSemanticError(f"{prefix}未确认预期时不应填写预期值")
            expected_literal = ""
            expected_row_key = ""
            gaps: list[str] = [UNCONFIRMED_EXPECTATION_GAP]
        else:
            gaps = []
        if expected_source == "row":
            columns = {column["key"]: column["type"] for column in case.get("columns", [])}
            column_type = columns.get(expected_row_key)
            if column_type is None:
                raise SuggestionSemanticError(f"{prefix}引用了不存在的样例字段")
            if expected_type != column_type:
                raise SuggestionSemanticError(f"{prefix}的预期类型与样例字段不一致")
            if op != "eq" and column_type != "int":
                raise SuggestionSemanticError(f"{prefix}的大小比较只支持整数预期")
            if constraint is not None and column_type != constraint:
                raise SuggestionSemanticError(f"{prefix}的预期类型与证据字段不一致")
            if evidence["kind"] == "source" and op != "eq" and evidence["type"] != "int":
                raise SuggestionSemanticError(f"{prefix}的大小比较只支持整数来源字段")
        elif expected_source == "literal":
            if constraint is not None and expected_type != constraint:
                raise SuggestionSemanticError(f"{prefix}的预期类型与证据字段不一致")
            if op != "eq" and expected_type != "int":
                raise SuggestionSemanticError(f"{prefix}的大小比较只支持整数预期")
            if evidence["kind"] == "source" and op != "eq" and evidence["type"] != "int":
                raise SuggestionSemanticError(f"{prefix}的大小比较只支持整数来源字段")
            if expected_type == "int":
                expected_literal = expected_literal.strip()
                if expected_literal:
                    _parse_int_literal(expected_literal, f"{prefix}的预期值")
                elif UNCONFIRMED_EXPECTATION_GAP not in gaps:
                    gaps.append(UNCONFIRMED_EXPECTATION_GAP)
            elif expected_type == "bool":
                expected_literal = expected_literal.strip()
                if expected_literal not in ("true", "false"):
                    raise SuggestionSemanticError(f"{prefix}的预期值必须是 true 或 false")
            else:
                if not expected_literal.strip() and UNCONFIRMED_EXPECTATION_GAP not in gaps:
                    gaps.append(UNCONFIRMED_EXPECTATION_GAP)
        if case["browser_read_only"] and (op != "eq" or expected_type != "text"):
            raise SuggestionSemanticError(f"{prefix}的浏览器读取检查只支持文本等于")
        if depends_on_window is True and "依赖完整观察窗口，需确认采集覆盖完整窗口" not in gaps:
            gaps.append("依赖完整观察窗口，需确认采集覆盖完整窗口")
        suggested: dict[str, Any] = {
            "id": check_id,
            "actual": path,
            "op": op,
            "expected_source": expected_source,
            "expected_literal": expected_literal,
            "expected_type": expected_type,
            "expected_row_key": expected_row_key,
            "block": block,
            "depends_on_window": depends_on_window,
        }
        results.append(
            {
                "case_id": case_id,
                "action": action,
                "check_id": check_id,
                "old_value": old_value,
                "suggested_value": suggested,
                "evidence": {
                    "case_id": case_id,
                    "kind": evidence["kind"],
                    "path": evidence["ref"],
                    "label": evidence["label"][:160],
                    "type": evidence["type"],
                },
                "business_meaning": business_meaning,
                "limits": limits,
                "zero_count": _zero_count_text(old_value, suggested, evidence),
                "gaps": gaps[:8],
            }
        )
    return results
