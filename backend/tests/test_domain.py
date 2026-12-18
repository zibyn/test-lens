import copy
from typing import Any

import pytest
from conftest import fixture

from test_lens.domain.compiler import (
    CompilePolicy,
    ParentInfo,
    Revision,
    Revisions,
    compile_run,
    validate_suite,
)
from test_lens.domain.errors import CompileError
from test_lens.domain.evaluation import evaluate, summarize
from test_lens.domain.registry import registry


def _suite_spec(name: str) -> dict:
    from test_lens.schemas import Suite

    return Suite.model_validate(fixture(name)["spec"]).model_dump(mode="json", by_alias=True)


def test_approval_evaluation_and_summary_match_reference() -> None:
    case = fixture("approval-suite")["spec"]["cases"][0]

    def run(build: int) -> list[dict]:
        items = []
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

    before, after = run(2), run(3)
    bad = summarize("run_B", before, [case])
    assert bad["totals"]["passed"] == 2
    assert bad["totals"]["blocked"] == 1
    assert bad["decision"] == "BLOCKED"
    assert {t["row_id"] for t in before if t["verdict"] == "FAIL"} == {"edge"}

    full = summarize("run_C", after, [case], "run_B", before)
    assert full["decision"] == "CLEAR"
    assert full["totals"]["passed"] == 3
    assert full["changes"] == [
        {"case_id": "approval", "row_id": "edge", "before": "UNSTABLE", "after": "STABLE"}
    ]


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
    assert summarize("r", items, [agent_case])["decision"] == "INCOMPLETE"

    score_case = copy.deepcopy(agent_case)
    for check in score_case["checks"]:
        if check["id"] == "answer":
            check["block"] = False
    items = []
    for row in case["rows"]:
        verdict, _, result = evaluate(case, row, bad)
        items.append(
            {
                "case_id": case["id"],
                "row_id": row["id"],
                "rep": 1,
                "verdict": verdict,
                "result": result,
            }
        )


def test_agent_repeat_regression() -> None:
    case = fixture("agent-suite")["spec"]["cases"][0]
    rows = {row["id"]: row for row in case["rows"]}

    def items(version: int) -> list[dict]:
        data = []
        for obs in fixture(f"agent-import-v{version}")["observations"]:
            verdict, _, result = evaluate(case, rows[obs["row_id"]], obs["facts"], obs["source_id"])
            data.append(
                {
                    "case_id": case["id"],
                    "row_id": obs["row_id"],
                    "rep": obs["rep"],
                    "verdict": verdict,
                    "result": result,
                }
            )
        return data

    a, b = items(1), items(2)
    summary = summarize("run_agent_B", b, [case], "run_agent_A", a)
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
    assert summary["decision"] == "BLOCKED"
    assert summary["scores"][0]["count"] == 9
    assert {t["row_id"] for t in b if t["verdict"] == "FAIL"} == {"ask"}
    with pytest.raises(ValueError):
        summarize("partial", b[:3], [case], "run_agent_A", a)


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

    target = Revision(id="checkout", rev=2, spec=fixture("approval-target-v2")["spec"])
    suite = Revision(id="approval", rev=1, spec=spec)
    request: dict[str, Any] = {
        "target": {"id": "checkout", "rev": 2},
        "suite": {"id": "approval", "rev": 1},
        "repeats": 1,
        "mode": "live",
        "scope": "all",
    }
    compiled = compile_run(request, Revisions(target=target, suite=suite))
    assert len(compiled.trials) == 3
    assert compiled.manifest["operations"] == [
        "refund.audit@1",
        "refund.submit@1",
    ]
    assert compiled.manifest["target"]["spec"]["build"] == "v2"

    # Target revision/build changes are comparison variables, not the fingerprint.
    compiled_v3 = compile_run(
        request,
        Revisions(
            target=Revision(id="checkout", rev=3, spec=fixture("approval-target-v3")["spec"]),
            suite=suite,
        ),
    )
    assert compiled_v3.comparison_sha == compiled.comparison_sha

    # A selected subset has a different comparison fingerprint.
    subset = copy.deepcopy(request)
    subset.update(scope="selected", selection=[{"case_id": "approval", "row_id": "edge"}])
    compiled_subset = compile_run(subset, Revisions(target=target, suite=suite))
    assert compiled_subset.comparison_sha != compiled.comparison_sha

    # Failed scope expands only parent FAIL rows and validates parent compatibility.
    parent = ParentInfo(
        id="run_B",
        state="FINISHED",
        target_id="checkout",
        suite_id="approval",
        suite_rev=1,
        mode="live",
        repeats=1,
        failed_rows=(("approval", "edge"),),
    )
    retest_request = copy.deepcopy(request)
    retest_request.update(scope="failed", parent_id="run_B")
    retest = compile_run(
        retest_request,
        Revisions(target=target, suite=suite, parent=parent),
        policy=CompilePolicy(),
    )
    assert [(t.row_id, t.rep) for t in retest.trials] == [("edge", 1)]

    wrong_parent = ParentInfo(
        id=parent.id,
        state=parent.state,
        target_id=parent.target_id,
        suite_id=parent.suite_id,
        suite_rev=parent.suite_rev,
        mode="import",
        repeats=parent.repeats,
        failed_rows=parent.failed_rows,
    )
    with pytest.raises(CompileError) as exc:
        compile_run(
            retest_request,
            Revisions(target=target, suite=suite, parent=wrong_parent),
        )
    assert exc.value.code == "VALIDATION_ERROR"

    no_failures = ParentInfo(
        id=parent.id,
        state=parent.state,
        target_id=parent.target_id,
        suite_id=parent.suite_id,
        suite_rev=parent.suite_rev,
        mode=parent.mode,
        repeats=parent.repeats,
        failed_rows=(),
    )
    with pytest.raises(CompileError) as exc:
        compile_run(
            retest_request,
            Revisions(target=target, suite=suite, parent=no_failures),
        )
    assert exc.value.code == "EMPTY_SCOPE"


def test_registry_has_required_operations() -> None:
    for uses in (
        "refund.submit@1",
        "refund.audit@1",
        "refund.review@1",
        "assistant.chat@1",
        "support.judge@1",
    ):
        assert registry.get(uses) is not None
