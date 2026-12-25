"""Suite definition and API models."""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import Field, StrictBool, StrictInt, StringConstraints, model_validator

from test_lens.shared.evidence import Evidence
from test_lens.shared.schemas import IdStr, JsonScalar, PathStr, StrictModel, UsesStr


class Row(StrictModel):
    id: IdStr
    values: dict[str, JsonScalar]


class When(StrictModel):
    path: PathStr
    equals: JsonScalar


class VarRef(StrictModel):
    ref: PathStr = Field(alias="$")

    model_config = StrictModel.model_config | {"populate_by_name": True}


class Step(StrictModel):
    id: IdStr
    uses: UsesStr
    role: IdStr
    args: dict[str, VarRef | JsonScalar]
    timeout_ms: StrictInt = Field(ge=100, le=120_000)
    when: When | None = Field(default=None, exclude_if=lambda value: value is None)

    @model_validator(mode="before")
    @classmethod
    def _reject_null_when(cls, data: Any) -> Any:
        if isinstance(data, dict) and "when" in data and data["when"] is None:
            raise ValueError("when 不能为 null")
        return data


class ValueCheck(StrictModel):
    id: IdStr
    actual: PathStr
    op: Literal["eq", "gte", "lte"]
    expected: VarRef | JsonScalar
    block: bool
    depends_on_window: StrictBool | None = Field(
        default=None, exclude_if=lambda value: value is None
    )


class ScoreCheck(StrictModel):
    id: IdStr
    actual: PathStr
    op: Literal["score"]


Check = Annotated[ValueCheck | ScoreCheck, Field(discriminator="op")]


class Case(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    rows: list[Row] = Field(min_length=1, max_length=1000)
    steps: list[Step] = Field(
        default_factory=list, max_length=30, exclude_if=lambda value: not value
    )
    sources: dict[str, dict[str, str]] = Field(
        default_factory=dict, exclude_if=lambda value: not value
    )
    checks: list[Check] = Field(min_length=1, max_length=50)


class ExecutionBinding(StrEnum):
    STEPS = "steps"
    EXTERNAL_SOURCES = "external_sources"


class VersionSource(StrictModel):
    exploration_id: IdStr
    review_id: IdStr


class SuiteDefinition(StrictModel):
    name: str = Field(min_length=1)
    goal: str | None = Field(
        default=None,
        min_length=1,
        max_length=4000,
        exclude_if=lambda value: value is None,
    )
    execution_binding: ExecutionBinding | None = Field(
        default=None, exclude_if=lambda value: value is None
    )
    cases: list[Case] = Field(min_length=1, max_length=1000)


class SaveSuiteVersion(StrictModel):
    expected_version: int = Field(ge=0)
    spec: SuiteDefinition
    source: VersionSource | None = None


class SuiteVersionRef(StrictModel):
    id: IdStr
    version: int = Field(ge=1)


class SuiteListItem(StrictModel):
    id: IdStr
    name: str = Field(min_length=1)
    latest_version: int = Field(ge=1)
    created_ms: int = Field(ge=0)


class SuiteList(StrictModel):
    items: list[SuiteListItem]
    total: int = Field(ge=0)


class SuiteVersionSummary(StrictModel):
    version: int = Field(ge=1)
    name: str = Field(min_length=1)
    created_ms: int = Field(ge=0)
    case_count: int = Field(ge=0)
    source: VersionSource | None = None


class SuiteDetail(StrictModel):
    id: IdStr
    created_ms: int = Field(ge=0)
    name: str = Field(min_length=1)
    latest_version: int = Field(ge=1)
    versions: list[SuiteVersionSummary]


class SuiteVersion(StrictModel):
    id: IdStr
    version: int = Field(ge=1)
    spec: SuiteDefinition
    source: VersionSource | None = None
    created_ms: int = Field(ge=0)


class DraftKind(StrEnum):
    CHECKLIST = "checklist"
    DISCOVERY = "discovery"
    MANUAL = "manual"


BoundedText = Annotated[str, StringConstraints(strict=True, max_length=4000)]
ShortText = Annotated[str, StringConstraints(strict=True, max_length=200)]
TargetIdText = Annotated[str, StringConstraints(strict=True, max_length=64)]


class ChecklistSampleDraft(StrictModel):
    id: ShortText = ""
    systemId: ShortText = ""
    buildId: ShortText = ""
    expectedBuild: ShortText = ""


class ChecklistDraftContent(StrictModel):
    name: BoundedText = ""
    goal: BoundedText = ""
    samples: list[ChecklistSampleDraft] = Field(default_factory=list, max_length=1000)


class DiscoveryInputFieldDraft(StrictModel):
    key: ShortText = ""
    type: Literal["text", "int", "bool"]
    value: BoundedText = ""


class DiscoveryRowDraft(StrictModel):
    id: ShortText = ""
    fields: list[DiscoveryInputFieldDraft] = Field(default_factory=list, max_length=100)


class DiscoverySourceFieldDraft(StrictModel):
    name: ShortText = ""
    type: Literal["int", "str", "bool", "number", "scalar", "json"]


class DiscoverySourceDraft(StrictModel):
    name: ShortText = ""
    fields: list[DiscoverySourceFieldDraft] = Field(default_factory=list, max_length=100)


class DiscoveryCheckDraft(StrictModel):
    id: ShortText = ""
    actual: BoundedText = ""
    op: Literal["eq", "gte", "lte"]
    expectedMode: Literal["literal", "row"]
    expectedLiteral: BoundedText = ""
    expectedType: Literal["text", "int", "bool"]
    expectedRowKey: ShortText = ""
    block: StrictBool
    dependsOnWindow: StrictBool | None = Field(default=None, exclude_if=lambda value: value is None)


class DiscoveryStepDraft(StrictModel):
    id: ShortText = ""
    action: Literal[
        "", "open", "click", "read", "fill", "press", "select", "check", "hover", "wait"
    ] = ""
    path: BoundedText = ""
    locatorMode: Literal["", "role", "testid", "label", "placeholder"] = ""
    role: ShortText = ""
    name: ShortText = ""
    testid: ShortText = ""
    label: ShortText = Field(default="", exclude_if=lambda value: value == "")
    placeholder: ShortText = Field(default="", exclude_if=lambda value: value == "")
    nth: StrictInt | None = Field(
        default=None, ge=0, le=9999, exclude_if=lambda value: value is None
    )
    valueMode: Literal["", "literal", "row"] = Field(
        default="", exclude_if=lambda value: value == ""
    )
    value: BoundedText = Field(default="", exclude_if=lambda value: value == "")
    valueRowKey: ShortText = Field(default="", exclude_if=lambda value: value == "")
    key: ShortText = Field(default="", exclude_if=lambda value: value == "")
    optionType: Literal["", "value", "label"] = Field(
        default="", exclude_if=lambda value: value == ""
    )
    waitMode: Literal["", "target", "path"] = Field(
        default="", exclude_if=lambda value: value == ""
    )
    observedText: BoundedText = ""


class DiscoveryDraftContent(StrictModel):
    suiteId: ShortText = ""
    name: BoundedText = ""
    goal: BoundedText = ""
    caseId: ShortText = ""
    caseName: ShortText = ""
    binding: Literal["", "external_sources", "steps"] = ""
    rows: list[DiscoveryRowDraft] = Field(default_factory=list, max_length=100)
    sources: list[DiscoverySourceDraft] = Field(default_factory=list, max_length=100)
    steps: list[DiscoveryStepDraft] = Field(
        default_factory=list, max_length=30, exclude_if=lambda value: not value
    )
    checks: list[DiscoveryCheckDraft] = Field(default_factory=list, max_length=100)


class ManualDraftContent(StrictModel):
    """Opaque editor state for a suite built from reference templates.

    ``spec`` follows SuiteDefinition and is validated when the draft is
    published; ``ui`` keeps editor-only metadata such as column types.
    """

    spec: dict[str, Any]
    ui: dict[str, Any] = Field(default_factory=dict)


class ChecklistDraftCreate(StrictModel):
    kind: Literal["checklist"]
    target_suite_id: TargetIdText = ""
    base_version: StrictInt = Field(default=0, ge=0)
    content: ChecklistDraftContent
    source: VersionSource | None = None


class DiscoveryDraftCreate(StrictModel):
    kind: Literal["discovery"]
    target_suite_id: TargetIdText = ""
    base_version: StrictInt = Field(default=0, ge=0)
    content: DiscoveryDraftContent
    source: VersionSource


class ManualDraftCreate(StrictModel):
    kind: Literal["manual"]
    target_suite_id: TargetIdText = ""
    base_version: StrictInt = Field(default=0, ge=0)
    content: ManualDraftContent
    source: VersionSource | None = None


CreateSuiteDraft = Annotated[
    ChecklistDraftCreate | DiscoveryDraftCreate | ManualDraftCreate,
    Field(discriminator="kind"),
]


class UpdateSuiteDraft(StrictModel):
    expected_revision: StrictInt = Field(ge=1)
    target_suite_id: TargetIdText = ""
    base_version: StrictInt = Field(default=0, ge=0)
    content: ChecklistDraftContent | DiscoveryDraftContent | ManualDraftContent
    source: VersionSource | None = None


class PublishSuiteDraft(StrictModel):
    expected_revision: StrictInt = Field(ge=1)
    expected_version: StrictInt = Field(ge=0)


class SuiteDraftBase(StrictModel):
    id: IdStr
    target_suite_id: str
    base_version: int = Field(ge=0)
    revision: int = Field(ge=1)
    source: VersionSource | None = None
    published: SuiteVersionRef | None = None
    created_ms: int = Field(ge=0)
    updated_ms: int = Field(ge=0)


class ChecklistSuiteDraft(SuiteDraftBase):
    kind: Literal["checklist"]
    content: ChecklistDraftContent


class DiscoverySuiteDraft(SuiteDraftBase):
    kind: Literal["discovery"]
    content: DiscoveryDraftContent


class ManualSuiteDraft(SuiteDraftBase):
    kind: Literal["manual"]
    content: ManualDraftContent


SuiteDraft = Annotated[
    ChecklistSuiteDraft | DiscoverySuiteDraft | ManualSuiteDraft,
    Field(discriminator="kind"),
]


class SuiteDraftList(StrictModel):
    items: list[SuiteDraft]
    total: int = Field(ge=0)


class PreviewObservation(StrictModel):
    case_id: IdStr | None = None
    row_id: IdStr | None = None
    rep: StrictInt = Field(default=1, ge=1, le=10)
    source_id: str | None = Field(default=None, min_length=1)
    facts: dict[str, Any] = Field(default_factory=dict)
    evidence: list[Evidence] | None = Field(default=None, max_length=100)
    execution_failed: StrictBool = Field(default_factory=bool)

    @model_validator(mode="after")
    def _source_shape(self) -> PreviewObservation:
        if self.evidence is None:
            if self.source_id is None:
                raise ValueError("观测必须提供 source_id 或 evidence")
        elif self.facts:
            raise ValueError("evidence 与 facts 不能同时提供")
        return self


class PreviewSuiteDraft(StrictModel):
    expected_revision: StrictInt = Field(ge=1)
    case_id: IdStr
    row_id: IdStr
    observation: PreviewObservation

    @model_validator(mode="after")
    def _selection(self) -> PreviewSuiteDraft:
        if self.observation.case_id is not None and self.observation.case_id != self.case_id:
            raise ValueError("观测用例与选中用例不一致")
        if self.observation.row_id is not None and self.observation.row_id != self.row_id:
            raise ValueError("观测样例与选中样例不一致")
        if self.observation.rep != 1:
            raise ValueError("试判固定使用第 1 次重复")
        return self


class PreviewCheck(StrictModel):
    id: str
    status: Literal["PASS", "FAIL", "UNKNOWN", "SCORED", "UNSCORED"]
    reason: str | None
    actual: Any | None
    expected: Any | None
    block: StrictBool


class PreviewGap(StrictModel):
    code: str
    message: str
    check_id: str | None = None


class SuiteDraftPreview(StrictModel):
    revision: int = Field(ge=1)
    case_id: IdStr
    row_id: IdStr
    rep: Literal[1]
    values: dict[str, Any]
    sources: dict[str, dict[str, str]] = Field(default_factory=dict)
    checks: list[PreviewCheck]
    verdict: Literal["PASS", "FAIL", "UNKNOWN"]
    reason: str | None
    blocked: StrictBool
    gaps: list[PreviewGap]
    publish_ready: StrictBool
