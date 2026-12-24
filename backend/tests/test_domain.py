import copy
from typing import Any

import pytest
from conftest import fixture

from test_lens.catalog.service import BuildSnapshot, EnvironmentSnapshot, SystemSnapshot
from test_lens.evaluation.results import evaluate, summarize
from test_lens.execution.adapters import get_adapter
from test_lens.execution.plan import (
    CompilePolicy,
    ParentInfo,
    SelectionInput,
    SourceInput,
    SuiteVersionData,
    compile_plan,
)
from test_lens.reporting.comparison import compare_items, regression_count
from test_lens.reporting.gate import GateConclusion, GateInputs, decide
from test_lens.shared.errors import CompileError
from test_lens.suites.registry import AdapterCapabilities, registry
from test_lens.suites.schemas import SuiteDefinition
from test_lens.suites.validation import validate_suite


def _suite_spec(name: str) -> dict:
    return SuiteDefinition.model_validate(fixture(name)).model_dump(mode="json", by_alias=True)


def _system() -> SystemSnapshot:
    return SystemSnapshot(id="test-lens", name="见微", description="")


def _build(build: str = "v2") -> BuildSnapshot:
    return BuildSnapshot(id=f"bld_{build}", system_id="test-lens", build=build)


def _environment() -> EnvironmentSnapshot:
    return EnvironmentSnapshot(id="sandbox", name="Sandbox", adapter="sandbox", config={})


def _capabilities() -> AdapterCapabilities:
    return AdapterCapabilities(operations=registry.uses(), allowed_connections=("sandbox",))


def _suite() -> SuiteVersionData:
    spec = _suite_spec("build-suite")
    return SuiteVersionData(id="metadata", version=1, name=spec["name"], spec=spec)


def _metadata_items(commit: str) -> list[dict[str, Any]]:
    case = fixture("build-suite")["cases"][0]
    items: list[dict[str, Any]] = []
    fields = {"system_id": "test-lens", "build": "dev", "commit": commit}
    for row in case["rows"]:
        text = fields[row["id"]]
        facts = {"inspect": {"present": bool(text), "length": len(text)}}
        verdict, _, result = evaluate(case, row, facts)
        items.append(
            {
                "case_id": case["id"],
                "row_id": row["id"],
                "rep": 1,
                "verdict": verdict,
                "result": result,
            }
        )
    return items


def test_metadata_evaluation_summary_and_gate() -> None:
    case = fixture("build-suite")["cases"][0]
    before, after = _metadata_items(""), _metadata_items("abc1234")
    bad = summarize("run_B", before, [case])
    assert bad["totals"]["passed"] == 2
    assert bad["totals"]["blocked"] == 1
    assert {t["row_id"] for t in before if t["verdict"] == "FAIL"} == {"commit"}
    assert bad["metric_version"] == "v1"

    blocked = decide(
        "v1",
        GateInputs(
            blocked=bad["totals"]["blocked"],
            failed=bad["totals"]["failed"],
            unknown=bad["totals"]["unknown"],
            cancelled=False,
        ),
    )
    assert blocked == GateConclusion.BLOCKED

    full = summarize("run_C", after, [case])
    assert full["totals"]["passed"] == 3
    changes = compare_items(after, before)
    assert changes == [
        {
            "case_id": "metadata",
            "row_id": "commit",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 1, "passed": 0, "failed": 1, "unknown": 0},
            "after_counts": {"planned": 1, "passed": 1, "failed": 0, "unknown": 0},
        }
    ]
    assert regression_count(changes) == 0
    clear = decide(
        "v1",
        GateInputs(
            blocked=full["totals"]["blocked"],
            failed=full["totals"]["failed"],
            unknown=full["totals"]["unknown"],
            cancelled=False,
            regressions=regression_count(changes),
        ),
    )
    assert clear == GateConclusion.CLEAR
    assert (
        decide(
            "v1",
            GateInputs(blocked=0, failed=1, unknown=0, cancelled=False),
        )
        == GateConclusion.FAILED
    )
    assert (
        decide(
            "v1",
            GateInputs(blocked=0, failed=0, unknown=0, cancelled=False, partial_scope=True),
        )
        == GateConclusion.INCOMPLETE
    )
    assert (
        decide(
            "v1",
            GateInputs(blocked=1, failed=0, unknown=2, cancelled=False, baseline_incomplete=True),
        )
        == GateConclusion.BLOCKED
    )


def test_error_priority_score_and_missing() -> None:
    case = fixture("build-suite")["cases"][0]
    row = case["rows"][1]
    good = {"inspect": {"present": True, "length": 7}}
    bad = {"inspect": {"present": True, "length": 6}}
    assert evaluate(case, row, good, required_errors=("STEP_ERROR",))[0] == "UNKNOWN"
    assert evaluate(case, row, bad, required_errors=("STEP_ERROR",))[0] == "FAIL"

    score_case = fixture("score-suite")["cases"][0]
    score_row = score_case["rows"][0]
    verdict, _, result = evaluate(
        score_case,
        score_row,
        {"sample": {"value": 0}},
    )
    assert verdict == "PASS"
    assert result["checks"][-1]["status"] == "UNSCORED"
    passed_items = [
        {
            "case_id": score_case["id"],
            "row_id": score_row["id"],
            "rep": 1,
            "verdict": verdict,
            "result": result,
        }
    ]
    passed_summary = summarize("r", passed_items, [score_case])
    assert passed_summary["totals"]["passed"] == 1
    assert passed_summary["totals"]["failed"] == 0
    assert passed_summary["totals"]["unknown"] == 0
    assert passed_summary["totals"]["blocked"] == 0
    assert passed_summary["scores"] == [
        {
            "case_id": "scores",
            "check_id": "rating",
            "mean": None,
            "count": 0,
            "missing": 1,
        }
    ]
    assert (
        decide(
            "v1",
            GateInputs(
                blocked=passed_summary["totals"]["blocked"],
                failed=passed_summary["totals"]["failed"],
                unknown=passed_summary["totals"]["unknown"],
                cancelled=False,
            ),
        )
        == GateConclusion.CLEAR
    )
    items = [
        {
            "case_id": score_case["id"],
            "row_id": score_row["id"],
            "rep": 1,
            "verdict": "UNKNOWN",
            "result": result,
        }
    ]
    summary = summarize("r", items, [score_case])
    assert summary["totals"]["unknown"] == 1
    assert (
        decide(
            "v1",
            GateInputs(blocked=0, failed=0, unknown=1, cancelled=False),
        )
        == GateConclusion.INCOMPLETE
    )


def test_repeat_regression_with_scores() -> None:
    case = fixture("score-suite")["cases"][0]
    rows = {row["id"]: row for row in case["rows"]}
    observations = {
        1: {
            ("a", 1): 0,
            ("a", 2): 0,
            ("a", 3): 0,
            ("b", 1): 1,
            ("b", 2): 1,
            ("b", 3): 0,
            ("c", 1): 0,
            ("c", 2): 1,
            ("c", 3): 1,
        },
        2: {
            ("a", 1): 1,
            ("a", 2): 0,
            ("a", 3): 1,
            ("b", 1): 1,
            ("b", 2): 1,
            ("b", 3): 1,
            ("c", 1): 0,
            ("c", 2): 0,
            ("c", 3): 0,
        },
    }

    def items(version: int) -> list[dict[str, Any]]:
        data: list[dict[str, Any]] = []
        for (row_id, rep), count in observations[version].items():
            facts = {"sample": {"value": count, "score": rep / 3}}
            verdict, _, result = evaluate(
                case, rows[row_id], facts, source_id=f"v{version}-{row_id}-{rep}"
            )
            data.append(
                {
                    "case_id": case["id"],
                    "row_id": row_id,
                    "rep": rep,
                    "verdict": verdict,
                    "result": result,
                }
            )
        return data

    a, b = items(1), items(2)
    summary = summarize("run_B", b, [case])
    assert sum(t["verdict"] == "PASS" for t in a) == 6
    assert summary["totals"] == {
        "planned": 9,
        "passed": 7,
        "failed": 2,
        "unknown": 0,
        "blocked": 2,
        "stable": 2,
        "rows": 3,
    }
    assert summary["scores"][0]["count"] == 9
    assert {t["row_id"] for t in b if t["verdict"] == "FAIL"} == {"a"}
    changes = compare_items(b, a)
    assert changes == [
        {
            "case_id": "scores",
            "row_id": "a",
            "before": "STABLE",
            "after": "UNSTABLE",
            "before_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 1, "failed": 2, "unknown": 0},
        },
        {
            "case_id": "scores",
            "row_id": "b",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 3, "passed": 2, "failed": 1, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
        },
        {
            "case_id": "scores",
            "row_id": "c",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 3, "passed": 1, "failed": 2, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
        },
    ]
    with pytest.raises(CompileError):
        compare_items(b[:3], a)


def test_suite_and_run_compile_validation() -> None:
    spec = _suite_spec("build-suite")
    validate_suite(spec)

    duplicated = copy.deepcopy(spec)
    duplicated["cases"][0]["rows"][1]["id"] = "system_id"
    with pytest.raises(CompileError) as exc:
        validate_suite(duplicated)
    assert exc.value.code == "VALIDATION_ERROR"

    missing = copy.deepcopy(spec)
    missing["cases"][0]["checks"][0]["actual"] = "facts.read.missing"
    with pytest.raises(CompileError) as exc:
        validate_suite(missing)
    assert exc.value.code == "INVALID_REFERENCE"

    future_ref = copy.deepcopy(spec)
    future_ref["cases"][0]["steps"][0]["args"]["field"] = {"$": "facts.inspect.length"}
    with pytest.raises(CompileError) as exc:
        validate_suite(future_ref)
    assert exc.value.code == "INVALID_REFERENCE"

    facts_expected = copy.deepcopy(spec)
    facts_expected["cases"][0]["checks"][0]["expected"] = {"$": "facts.inspect.present"}
    with pytest.raises(CompileError) as exc:
        validate_suite(facts_expected)
    assert exc.value.code == "INVALID_REFERENCE"

    suite = _suite()
    compiled = compile_plan(
        system=_system(),
        build=_build("v2"),
        environment=_environment(),
        suite=suite,
        selection=SelectionInput("all"),
        source=SourceInput("live"),
        repeats=1,
        capabilities=_capabilities(),
        policy=CompilePolicy(),
    )
    assert len(compiled.trials) == 3
    assert compiled.manifest["operations"] == [
        "build.field@1",
        "text.inspect@1",
    ]
    assert compiled.manifest["plan"]["build"]["build"] == "v2"
    assert compiled.manifest["source"] == {"kind": "live"}

    # Build changes are comparison variables, not the comparison fingerprint.
    compiled_v3 = compile_plan(
        system=_system(),
        build=_build("v3"),
        environment=_environment(),
        suite=suite,
        selection=SelectionInput("all"),
        source=SourceInput("live"),
        repeats=1,
        capabilities=_capabilities(),
        policy=CompilePolicy(),
    )
    assert compiled_v3.comparison_sha == compiled.comparison_sha

    # A selected subset has a different comparison fingerprint.
    compiled_subset = compile_plan(
        system=_system(),
        build=_build("v2"),
        environment=_environment(),
        suite=suite,
        selection=SelectionInput("selected", pairs=(("metadata", "commit"),)),
        source=SourceInput("live"),
        repeats=1,
        capabilities=_capabilities(),
        policy=CompilePolicy(),
    )
    assert compiled_subset.comparison_sha != compiled.comparison_sha

    # Execution conditions are part of the comparison fingerprint; the build is not.
    config_env = EnvironmentSnapshot(
        id="sandbox", name="Sandbox", adapter="sandbox", config={"device": "desktop"}
    )
    compiled_config = compile_plan(
        system=_system(),
        build=_build("v2"),
        environment=config_env,
        suite=suite,
        selection=SelectionInput("all"),
        source=SourceInput("live"),
        repeats=1,
        capabilities=_capabilities(),
        policy=CompilePolicy(),
    )
    assert compiled_config.comparison_sha != compiled.comparison_sha
    compiled_device = compile_plan(
        system=_system(),
        build=_build("v2"),
        environment=config_env,
        suite=suite,
        selection=SelectionInput("all"),
        source=SourceInput("live"),
        repeats=1,
        capabilities=_capabilities(),
        policy=CompilePolicy(device="desktop"),
    )
    compiled_other_device = compile_plan(
        system=_system(),
        build=_build("v2"),
        environment=config_env,
        suite=suite,
        selection=SelectionInput("all"),
        source=SourceInput("live"),
        repeats=1,
        capabilities=_capabilities(),
        policy=CompilePolicy(device="mobile"),
    )
    assert compiled_device.comparison_sha != compiled_other_device.comparison_sha
    compiled_other_evaluator = compile_plan(
        system=_system(),
        build=_build("v2"),
        environment=_environment(),
        suite=suite,
        selection=SelectionInput("all"),
        source=SourceInput("live"),
        repeats=1,
        capabilities=_capabilities(),
        policy=CompilePolicy(evaluator_version="v2"),
    )
    assert compiled_other_evaluator.comparison_sha != compiled.comparison_sha
    compiled_other_window = compile_plan(
        system=_system(),
        build=_build("v2"),
        environment=_environment(),
        suite=suite,
        selection=SelectionInput("all"),
        source=SourceInput("live"),
        repeats=1,
        capabilities=_capabilities(),
        policy=CompilePolicy(trial_timeout_ms=90_000),
    )
    assert compiled_other_window.comparison_sha != compiled.comparison_sha

    # Failed scope expands only parent FAIL rows and validates parent compatibility.
    parent = ParentInfo(
        id="run_B",
        state="FINISHED",
        system_id="test-lens",
        suite_id="metadata",
        suite_version=1,
        source_kind="live",
        repeats=1,
        failed_rows=(("metadata", "commit"),),
    )
    retest = compile_plan(
        system=_system(),
        build=_build("v3"),
        environment=_environment(),
        suite=suite,
        selection=SelectionInput("failed", parent_run_id="run_B"),
        source=SourceInput("live"),
        repeats=1,
        parent=parent,
        capabilities=_capabilities(),
        policy=CompilePolicy(),
    )
    assert [(t.row_id, t.rep) for t in retest.trials] == [("commit", 1)]

    wrong_parent = ParentInfo(
        id=parent.id,
        state=parent.state,
        system_id=parent.system_id,
        suite_id=parent.suite_id,
        suite_version=parent.suite_version,
        source_kind="imported",
        repeats=parent.repeats,
        failed_rows=parent.failed_rows,
    )
    with pytest.raises(CompileError) as exc:
        compile_plan(
            system=_system(),
            build=_build("v3"),
            environment=_environment(),
            suite=suite,
            selection=SelectionInput("failed", parent_run_id="run_B"),
            source=SourceInput("live"),
            repeats=1,
            parent=wrong_parent,
            capabilities=_capabilities(),
        )
    assert exc.value.code == "VALIDATION_ERROR"

    no_failures = ParentInfo(
        id=parent.id,
        state=parent.state,
        system_id=parent.system_id,
        suite_id=parent.suite_id,
        suite_version=parent.suite_version,
        source_kind=parent.source_kind,
        repeats=parent.repeats,
        failed_rows=(),
    )
    with pytest.raises(CompileError) as exc:
        compile_plan(
            system=_system(),
            build=_build("v3"),
            environment=_environment(),
            suite=suite,
            selection=SelectionInput("failed", parent_run_id="run_B"),
            source=SourceInput("live"),
            repeats=1,
            parent=no_failures,
            capabilities=_capabilities(),
        )
    assert exc.value.code == "EMPTY_SCOPE"

    # Environment capability mismatch is rejected during compilation.
    with pytest.raises(CompileError) as exc:
        compile_plan(
            system=_system(),
            build=_build("v2"),
            environment=_environment(),
            suite=suite,
            selection=SelectionInput("all"),
            source=SourceInput("live"),
            repeats=1,
            capabilities=AdapterCapabilities(
                operations=frozenset({"build.field@1"}),
                allowed_connections=("sandbox",),
            ),
        )
    assert exc.value.code == "UNSUPPORTED_OPERATION"


def test_sandbox_exposes_only_read_only_metadata_operations() -> None:
    sandbox = get_adapter("sandbox")
    assert sandbox is not None
    assert sandbox.capabilities().operations == {"build.field@1", "text.inspect@1"}
    write_operations = (
        "browser.click@1",
        "browser.fill@1",
        "browser.press@1",
        "browser.select@1",
        "browser.check@1",
    )
    assert all(op.read_only for op in registry.all() if op.uses not in write_operations)
    for uses in write_operations:
        op = registry.get(uses)
        assert op is not None and op.read_only is False
    for uses in ("browser.hover@1", "browser.wait@1"):
        op = registry.get(uses)
        assert op is not None and op.read_only is True
