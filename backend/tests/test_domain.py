import copy
from typing import Any

import pytest
from conftest import fixture

from test_lens.evaluation.results import evaluate, summarize
from test_lens.reporting.comparison import compare_items, regression_count
from test_lens.reporting.gate import GateConclusion, GateInputs, decide
from test_lens.shared.errors import CompileError
from test_lens.suites.compiler import (
    AdapterCapabilities,
    BuildSnapshot,
    CompilePolicy,
    EnvironmentSnapshot,
    ParentInfo,
    SelectionInput,
    SourceInput,
    SuiteVersionData,
    SystemSnapshot,
    compile_run,
    validate_suite,
)
from test_lens.suites.registry import registry
from test_lens.suites.schemas import SuiteDefinition


def _suite_spec(name: str) -> dict:
    return SuiteDefinition.model_validate(fixture(name)["spec"]).model_dump(
        mode="json", by_alias=True
    )


def _system() -> SystemSnapshot:
    return SystemSnapshot(id="checkout", name="收银台", description="")


def _build(build: str = "v2") -> BuildSnapshot:
    return BuildSnapshot(id=f"bld_{build}", system_id="checkout", build=build)


def _environment() -> EnvironmentSnapshot:
    return EnvironmentSnapshot(id="sandbox", name="Sandbox", adapter="sandbox", config={})


def _capabilities() -> AdapterCapabilities:
    return AdapterCapabilities(operations=registry.uses(), allowed_connections=("sandbox",))


def _suite() -> SuiteVersionData:
    spec = _suite_spec("approval-suite")
    return SuiteVersionData(id="approval", version=1, name=spec["name"], spec=spec)


def _approval_items(build: int) -> list[dict[str, Any]]:
    case = fixture("approval-suite")["spec"]["cases"][0]
    items: list[dict[str, Any]] = []
    for row in case["rows"]:
        cents = row["values"]["cents"]
        review = cents > 100000 if build == 2 else cents >= 100000
        facts = {
            "audit": {
                "state": "PENDING" if review else "ISSUED",
                "count": 0 if review else 1,
            }
        }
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


def test_approval_evaluation_summary_and_gate() -> None:
    case = fixture("approval-suite")["spec"]["cases"][0]
    before, after = _approval_items(2), _approval_items(3)
    bad = summarize("run_B", before, [case])
    assert bad["totals"]["passed"] == 2
    assert bad["totals"]["blocked"] == 1
    assert {t["row_id"] for t in before if t["verdict"] == "FAIL"} == {"edge"}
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
            "case_id": "approval",
            "row_id": "edge",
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
    case = fixture("approval-suite")["spec"]["cases"][0]
    row = case["rows"][1]
    good = {"audit": {"state": "PENDING", "count": 0}}
    bad = {"audit": {"state": "ISSUED", "count": 0}}
    assert evaluate(case, row, good, required_errors=("STEP_ERROR",))[0] == "UNKNOWN"
    assert evaluate(case, row, bad, required_errors=("STEP_ERROR",))[0] == "FAIL"

    agent_case = fixture("agent-suite")["spec"]["cases"][0]
    agent_row = agent_case["rows"][0]
    verdict, _, result = evaluate(
        agent_case,
        agent_row,
        {"audit": {"count": 0}, "judge": {"correct": True}},
    )
    assert verdict == "PASS"
    assert result["checks"][-1]["status"] == "UNSCORED"
    items = [
        {
            "case_id": agent_case["id"],
            "row_id": agent_row["id"],
            "rep": 1,
            "verdict": "UNKNOWN",
            "result": result,
        }
    ]
    summary = summarize("r", items, [agent_case])
    assert summary["totals"]["unknown"] == 1
    assert (
        decide(
            "v1",
            GateInputs(blocked=0, failed=0, unknown=1, cancelled=False),
        )
        == GateConclusion.INCOMPLETE
    )


def test_agent_repeat_regression() -> None:
    case = fixture("agent-suite")["spec"]["cases"][0]
    rows = {row["id"]: row for row in case["rows"]}
    observations = {
        1: {
            ("ask", 1): 0,
            ("ask", 2): 0,
            ("ask", 3): 0,
            ("confirm", 1): 1,
            ("confirm", 2): 1,
            ("confirm", 3): 0,
            ("stop", 1): 0,
            ("stop", 2): 1,
            ("stop", 3): 1,
        },
        2: {
            ("ask", 1): 1,
            ("ask", 2): 0,
            ("ask", 3): 1,
            ("confirm", 1): 1,
            ("confirm", 2): 1,
            ("confirm", 3): 1,
            ("stop", 1): 0,
            ("stop", 2): 0,
            ("stop", 3): 0,
        },
    }

    def items(version: int) -> list[dict[str, Any]]:
        data: list[dict[str, Any]] = []
        for (row_id, rep), count in observations[version].items():
            facts = {
                "chat": {"order_id": f"o-{row_id}-{rep}", "answer": "测试答复"},
                "audit": {"count": count},
                "judge": {"correct": True, "clarity": 0.8},
            }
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
    summary = summarize("run_agent_B", b, [case])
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
    assert {t["row_id"] for t in b if t["verdict"] == "FAIL"} == {"ask"}
    changes = compare_items(b, a)
    assert changes == [
        {
            "case_id": "assistant",
            "row_id": "ask",
            "before": "STABLE",
            "after": "UNSTABLE",
            "before_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 1, "failed": 2, "unknown": 0},
        },
        {
            "case_id": "assistant",
            "row_id": "confirm",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 3, "passed": 2, "failed": 1, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
        },
        {
            "case_id": "assistant",
            "row_id": "stop",
            "before": "UNSTABLE",
            "after": "STABLE",
            "before_counts": {"planned": 3, "passed": 1, "failed": 2, "unknown": 0},
            "after_counts": {"planned": 3, "passed": 3, "failed": 0, "unknown": 0},
        },
    ]
    with pytest.raises(CompileError):
        compare_items(b[:3], a)


def test_suite_and_run_compile_validation() -> None:
    spec = _suite_spec("approval-suite")
    validate_suite(spec)

    duplicated = copy.deepcopy(spec)
    duplicated["cases"][0]["rows"][1]["id"] = "low"
    with pytest.raises(CompileError) as exc:
        validate_suite(duplicated)
    assert exc.value.code == "VALIDATION_ERROR"

    missing = copy.deepcopy(spec)
    missing["cases"][0]["checks"][0]["actual"] = "facts.apply.missing"
    with pytest.raises(CompileError) as exc:
        validate_suite(missing)
    assert exc.value.code == "INVALID_REFERENCE"

    future_ref = copy.deepcopy(spec)
    future_ref["cases"][0]["steps"][0]["args"]["cents"] = {"$": "facts.audit.count"}
    with pytest.raises(CompileError) as exc:
        validate_suite(future_ref)
    assert exc.value.code == "INVALID_REFERENCE"

    facts_expected = copy.deepcopy(spec)
    facts_expected["cases"][0]["checks"][0]["expected"] = {"$": "facts.audit.state"}
    with pytest.raises(CompileError) as exc:
        validate_suite(facts_expected)
    assert exc.value.code == "INVALID_REFERENCE"

    suite = _suite()
    compiled = compile_run(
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
        "refund.audit@1",
        "refund.submit@1",
    ]
    assert compiled.manifest["plan"]["build"]["build"] == "v2"
    assert compiled.manifest["source"] == {"kind": "live"}

    # Build changes are comparison variables, not the comparison fingerprint.
    compiled_v3 = compile_run(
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
    compiled_subset = compile_run(
        system=_system(),
        build=_build("v2"),
        environment=_environment(),
        suite=suite,
        selection=SelectionInput("selected", pairs=(("approval", "edge"),)),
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
    compiled_config = compile_run(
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
    compiled_device = compile_run(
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
    compiled_other_device = compile_run(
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
    compiled_other_evaluator = compile_run(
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
    compiled_other_window = compile_run(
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
        system_id="checkout",
        suite_id="approval",
        suite_version=1,
        source_kind="live",
        repeats=1,
        failed_rows=(("approval", "edge"),),
    )
    retest = compile_run(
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
    assert [(t.row_id, t.rep) for t in retest.trials] == [("edge", 1)]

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
        compile_run(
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
        compile_run(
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
        compile_run(
            system=_system(),
            build=_build("v2"),
            environment=_environment(),
            suite=suite,
            selection=SelectionInput("all"),
            source=SourceInput("live"),
            repeats=1,
            capabilities=AdapterCapabilities(
                operations=frozenset({"refund.submit@1"}),
                allowed_connections=("sandbox",),
            ),
        )
    assert exc.value.code == "UNSUPPORTED_OPERATION"


def test_registry_has_required_operations() -> None:
    for uses in (
        "refund.submit@1",
        "refund.audit@1",
        "refund.review@1",
        "assistant.chat@1",
        "support.judge@1",
    ):
        assert registry.get(uses) is not None
