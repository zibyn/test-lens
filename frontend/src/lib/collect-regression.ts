import type { components } from '@/api/schema'

type SuiteVersion = components['schemas']['SuiteVersion']
type SuiteDefinition = components['schemas']['SuiteDefinition']
type CaseDefinition = components['schemas']['Case']
type CheckDefinition = components['schemas']['ValueCheck'] | components['schemas']['ScoreCheck']
type StepDefinition = components['schemas']['Step']
type VersionSource = components['schemas']['VersionSource']

export type RegressionBinding = 'steps' | 'external_sources'
export type RegressionColumnType = 'text' | 'int' | 'bool'

export interface RegressionOrigin {
  run_id: string
  trial_id: string
  finding_id?: string | null
  check_id: string
  case_id: string
  row_id: string
  suite_id: string
  suite_version: number
  rep?: number
  system_id?: string
  build_id?: string
  repeats?: number
  source_kind?: 'live' | 'imported'
}

export interface RegressionSourceLink {
  run_id: string
  trial_id: string
  finding_id: string | null
  check_id: string
  case_id: string
  row_id: string
  suite_id: string
  suite_version: number
  rep?: number
}

export interface RegressionColumn {
  key: string
  type: RegressionColumnType
}

export interface RegressionCandidate {
  origin: RegressionOrigin
  sourceLink: RegressionSourceLink
  suiteId: string
  suiteVersion: number
  suiteName: string
  goal: string | null
  binding: RegressionBinding
  caseId: string
  caseName: string
  rowId: string
  rowValues: Record<string, unknown>
  columns: RegressionColumn[]
  targetCheckId: string
  checks: CheckDefinition[]
  steps: StepDefinition[]
  sources: Record<string, Record<string, string>>
  caseDef: CaseDefinition
  spec: SuiteDefinition
  sourceVersion: VersionSource | null
  retestLink: string
  explorationLink: string | null
}

export type RegressionCollectErrorCode =
  | 'VERSION_MISMATCH'
  | 'CASE_NOT_FOUND'
  | 'ROW_NOT_FOUND'
  | 'CHECK_NOT_FOUND'
  | 'INVALID_SOURCE'

export class RegressionCollectError extends Error {
  readonly code: RegressionCollectErrorCode

  constructor(code: RegressionCollectErrorCode, message: string) {
    super(message)
    this.name = 'RegressionCollectError'
    this.code = code
  }
}

export interface BuildRegressionCandidateInput {
  frozen: SuiteVersion
  latest?: SuiteVersion
  origin: RegressionOrigin
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function collectRowRefs(value: unknown, refs: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectRowRefs(item, refs)
    return
  }
  if (!isRecord(value)) return
  if (Object.keys(value).length === 1 && typeof value.$ === 'string') {
    if (value.$.startsWith('row.')) refs.add(value.$.slice(4))
    return
  }
  for (const item of Object.values(value)) collectRowRefs(item, refs)
}

function inferColumnType(value: unknown): RegressionColumnType {
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return 'int'
  return 'text'
}

function candidateColumns(caseDef: CaseDefinition, row: CaseDefinition['rows'][number]): RegressionColumn[] {
  const refs = new Set<string>()
  for (const key of Object.keys(row.values ?? {})) refs.add(key)
  const allRefs = new Set<string>()
  for (const step of caseDef.steps ?? []) {
    collectRowRefs(step, allRefs)
    const when = (step as { when?: unknown }).when
    if (isRecord(when) && typeof when.path === 'string' && when.path.startsWith('row.')) {
      allRefs.add(when.path.slice(4))
    }
  }
  for (const check of caseDef.checks ?? []) {
    if ('expected' in check) collectRowRefs(check.expected, allRefs)
  }
  for (const key of allRefs) refs.add(key)
  const columns: RegressionColumn[] = []
  for (const key of refs) {
    const hasValue = Object.hasOwn(row.values ?? {}, key)
    if (hasValue) {
      columns.push({ key, type: inferColumnType(row.values[key]) })
      continue
    }
    const numeric = (caseDef.checks ?? []).some(
      (check) =>
        'expected' in check &&
        check.op !== 'eq' &&
        isRecord(check.expected) &&
        check.expected.$ === `row.${key}`,
    )
    columns.push({ key, type: numeric ? 'int' : 'text' })
  }
  return columns
}

function deriveBinding(caseDef: CaseDefinition): RegressionBinding | null {
  const hasSources = Object.keys(caseDef.sources ?? {}).length > 0
  const hasSteps = (caseDef.steps ?? []).length > 0
  if (hasSources && hasSteps) return null
  if (hasSources) return 'external_sources'
  if (hasSteps) return 'steps'
  return null
}

function buildRetestLink(origin: RegressionOrigin): string {
  const params = new URLSearchParams()
  params.set('suiteId', origin.suite_id)
  params.set('suiteVersion', String(origin.suite_version))
  params.set('selectionKind', 'selected')
  params.set('caseId', origin.case_id)
  params.set('rowId', origin.row_id)
  if (origin.system_id) params.set('systemId', origin.system_id)
  if (origin.build_id) params.set('buildId', origin.build_id)
  if (origin.repeats !== undefined) params.set('repeats', String(origin.repeats))
  const base = origin.source_kind === 'imported' ? '/runs/import' : '/runs'
  return `${base}?${params.toString()}`
}

function sourceLinkOf(origin: RegressionOrigin): RegressionSourceLink {
  return {
    run_id: origin.run_id,
    trial_id: origin.trial_id,
    finding_id: origin.finding_id ?? null,
    check_id: origin.check_id,
    case_id: origin.case_id,
    row_id: origin.row_id,
    suite_id: origin.suite_id,
    suite_version: origin.suite_version,
    ...(origin.rep === undefined ? {} : { rep: origin.rep }),
  }
}

export function buildRegressionCandidate({
  frozen,
  origin,
}: BuildRegressionCandidateInput): RegressionCandidate {
  if (!frozen || frozen.id !== origin.suite_id || frozen.version !== origin.suite_version) {
    throw new RegressionCollectError(
      'VERSION_MISMATCH',
      `冻结测试集版本与原运行不一致：需要 ${origin.suite_id} v${origin.suite_version}，实际读取 ${frozen?.id ?? '未知'} v${frozen?.version ?? '未知'}。`,
    )
  }
  const spec = frozen.spec
  const caseDef = spec?.cases?.find((item) => item.id === origin.case_id)
  if (!caseDef) {
    throw new RegressionCollectError(
      'CASE_NOT_FOUND',
      `原测试集版本 ${origin.suite_id} v${origin.suite_version} 中不存在用例 ${origin.case_id}。`,
    )
  }
  const row = caseDef.rows?.find((item) => item.id === origin.row_id)
  if (!row) {
    throw new RegressionCollectError(
      'ROW_NOT_FOUND',
      `用例 ${origin.case_id} 中不存在样例 ${origin.row_id}。`,
    )
  }
  const targetCheck = caseDef.checks?.find((item) => item.id === origin.check_id)
  if (!targetCheck) {
    throw new RegressionCollectError(
      'CHECK_NOT_FOUND',
      `用例 ${origin.case_id} 中不存在目标检查项 ${origin.check_id}。`,
    )
  }
  const derived = deriveBinding(caseDef)
  if (derived === null) {
    throw new RegressionCollectError(
      'INVALID_SOURCE',
      '原用例的步骤与外部事实来源无法组成可执行的单一执行方式。',
    )
  }
  const explicitBinding = spec.execution_binding
  if (explicitBinding && explicitBinding !== derived) {
    throw new RegressionCollectError(
      'INVALID_SOURCE',
      `原用例与测试集执行方式（${explicitBinding}）不一致，不能复制为可运行草稿。`,
    )
  }
  const selectedCase = structuredClone(caseDef)
  selectedCase.rows = [structuredClone(row)]
  const candidateSpec: SuiteDefinition = {
    ...structuredClone(spec),
    execution_binding: derived,
    cases: [structuredClone(selectedCase)],
  }
  const columns = candidateColumns(selectedCase, selectedCase.rows[0])
  const explorationLink = frozen.source
    ? `/explorations/${encodeURIComponent(frozen.source.exploration_id)}`
    : null
  return {
    origin,
    sourceLink: sourceLinkOf(origin),
    suiteId: frozen.id,
    suiteVersion: frozen.version,
    suiteName: spec.name,
    goal: spec.goal ?? null,
    binding: derived,
    caseId: caseDef.id,
    caseName: caseDef.name,
    rowId: row.id,
    rowValues: structuredClone(row.values) as Record<string, unknown>,
    columns,
    targetCheckId: origin.check_id,
    checks: structuredClone(caseDef.checks),
    steps: structuredClone(caseDef.steps ?? []),
    sources: structuredClone(caseDef.sources ?? {}),
    caseDef: selectedCase,
    spec: candidateSpec,
    sourceVersion: frozen.source ?? null,
    retestLink: buildRetestLink(origin),
    explorationLink,
  }
}

export interface RegressionDraftContent {
  spec: SuiteDefinition
  ui: Record<string, unknown>
}

export interface RegressionTargetDraft {
  id: string
  revision: number
  target_suite_id: string
  base_version: number
  published?: unknown
  content: {
    spec: unknown
    ui?: unknown
  }
}

export interface RegressionVariant {
  enabled?: boolean
  rowId?: string
  values?: Record<string, unknown>
}

export type RegressionCollectionStatus = 'collectable' | 'duplicate' | 'incompatible' | 'blocked'

export interface RegressionCreatePayload {
  kind: 'manual'
  target_suite_id: string
  base_version: number
  content: RegressionDraftContent
  source: null
}

export interface RegressionUpdatePayload {
  expected_revision: number
  target_suite_id: string
  base_version: number
  content: RegressionDraftContent
  source: null
}

export type RegressionPreviewTarget =
  | { kind: 'new'; suiteId: string; baseVersion: number }
  | {
      kind: 'existing'
      draftId: string
      revision: number
      targetSuiteId: string
      baseVersion: number
    }

export interface RegressionCollectionPreview {
  candidate: RegressionCandidate
  status: RegressionCollectionStatus
  duplicate: boolean
  canCommit: boolean
  blockedReason: string | null
  incompatibility: string | null
  target: RegressionPreviewTarget
  targetLabel: string
  caseAction: 'new-draft' | 'append-row' | 'add-case' | 'none'
  resolvedCaseId: string
  resolvedRowId: string
  rowIdConflict: boolean
  caseIdConflict: boolean
  nextContent: RegressionDraftContent | null
  createPayload: RegressionCreatePayload | null
  updatePayload: RegressionUpdatePayload | null
  conflicts: string[]
  variant: boolean
  sourceLink: RegressionSourceLink
  retestLink: string
  explorationLink: string | null
}

export interface PreviewRegressionCollectionInput {
  candidate: RegressionCandidate
  target:
    | { kind: 'new'; suiteId?: string; baseVersion?: number }
    | { kind: 'existing'; draft: RegressionTargetDraft }
  variant?: RegressionVariant
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function rulesSignature(caseDef: CaseDefinition): string {
  const checks = (caseDef.checks ?? []).map((check) => canonicalJson(check)).sort()
  return canonicalJson({
    steps: caseDef.steps ?? [],
    sources: caseDef.sources ?? {},
    checks,
  })
}

function sameRowValues(left: Record<string, unknown>, right: Record<string, unknown>): boolean {
  return canonicalJson(left) === canonicalJson(right)
}

function stableUniqueId(base: string, used: Iterable<string>): string {
  const usedSet = new Set(used)
  const trimmed = base.trim() || 'sample'
  if (!usedSet.has(trimmed)) return trimmed
  const suffixed = trimmed.match(/^(.*)-(\d+)$/)
  const root = suffixed && suffixed[1] ? suffixed[1] : trimmed
  let index = suffixed ? Number(suffixed[2]) + 1 : 2
  while (usedSet.has(`${root}-${index}`)) index += 1
  return `${root}-${index}`
}

function sourceLinkKey(link: RegressionSourceLink): string {
  return canonicalJson(link)
}

function readSourceLinks(ui: Record<string, unknown>): unknown[] {
  return Array.isArray(ui.regressionSources) ? structuredClone(ui.regressionSources) : []
}

function appendSourceLink(ui: Record<string, unknown>, link: RegressionSourceLink): void {
  const links = readSourceLinks(ui)
  if (!links.some((item) => isRecord(item) && sourceLinkKey(item as unknown as RegressionSourceLink) === sourceLinkKey(link))) {
    links.push(structuredClone(link))
  }
  ui.regressionSources = links
}

function targetBindingOf(spec: SuiteDefinition): {
  binding: RegressionBinding | null
  invalid: string | null
} {
  const cases = Array.isArray(spec.cases) ? spec.cases : []
  const explicit = spec.execution_binding
  if (explicit !== undefined && explicit !== null && explicit !== 'steps' && explicit !== 'external_sources') {
    return { binding: null, invalid: '目标草稿的执行方式无效' }
  }
  const modes = new Set<RegressionBinding>()
  for (const testCase of cases) {
    const hasSources = Object.keys(testCase.sources ?? {}).length > 0
    const hasSteps = (testCase.steps ?? []).length > 0
    if (hasSources && hasSteps) {
      return { binding: null, invalid: '目标草稿的用例同时包含步骤和外部事实来源，无法安全合并' }
    }
    if (hasSources) modes.add('external_sources')
    else if (hasSteps) modes.add('steps')
    if (explicit === 'steps' && hasSources) {
      return { binding: null, invalid: '目标草稿的执行方式为步骤，但现有用例声明了外部事实来源' }
    }
    if (explicit === 'external_sources' && hasSteps) {
      return { binding: null, invalid: '目标草稿的执行方式为外部事实来源，但现有用例声明了执行步骤' }
    }
  }
  if (modes.size > 1) {
    return { binding: null, invalid: '目标草稿混合了步骤与外部事实来源用例' }
  }
  const derived = modes.size === 1 ? [...modes][0] : null
  if (explicit && derived && explicit !== derived) {
    return { binding: null, invalid: '目标草稿的用例与执行方式不一致' }
  }
  return { binding: (explicit as RegressionBinding | undefined) ?? derived, invalid: null }
}

function syncColumns(
  existing: RegressionColumn[],
  candidate: RegressionCandidate,
  values: Record<string, unknown>,
): RegressionColumn[] {
  const next = existing.map((column) => ({ ...column }))
  const add = (key: string, type: RegressionColumnType) => {
    if (!next.some((column) => column.key === key)) next.push({ key, type })
  }
  for (const column of candidate.columns) add(column.key, column.type)
  for (const key of Object.keys(values)) {
    if (!next.some((column) => column.key === key)) add(key, inferColumnType(values[key]))
  }
  return next
}

function previewTargetInfo(input: PreviewRegressionCollectionInput): RegressionPreviewTarget {
  if (input.target.kind === 'new') {
    return {
      kind: 'new',
      suiteId: input.target.suiteId ?? input.candidate.suiteId,
      baseVersion: input.target.baseVersion ?? input.candidate.suiteVersion,
    }
  }
  return {
    kind: 'existing',
    draftId: input.target.draft.id,
    revision: input.target.draft.revision,
    targetSuiteId: input.target.draft.target_suite_id,
    baseVersion: input.target.draft.base_version,
  }
}

function targetLabelOf(target: RegressionPreviewTarget): string {
  if (target.kind === 'new') {
    return `新建回归草稿（${target.suiteId}，基准 v${target.baseVersion}）`
  }
  return `已有草稿 ${target.draftId}（r${target.revision}，基准 v${target.baseVersion}）`
}

export function previewRegressionCollection(
  input: PreviewRegressionCollectionInput,
): RegressionCollectionPreview {
  const { candidate } = input
  const target = previewTargetInfo(input)
  const variant = input.variant?.enabled === true
  const effectiveValues: Record<string, unknown> =
    variant && input.variant?.values !== undefined
      ? { ...(structuredClone(candidate.rowValues) as Record<string, unknown>), ...(structuredClone(input.variant.values) as Record<string, unknown>) }
      : (structuredClone(candidate.rowValues) as Record<string, unknown>)
  const desiredRowId = variant
    ? input.variant?.rowId?.trim() || candidate.rowId
    : candidate.rowId
  const base = {
    candidate,
    target,
    targetLabel: targetLabelOf(target),
    variant,
    sourceLink: candidate.sourceLink,
    retestLink: candidate.retestLink,
    explorationLink: candidate.explorationLink,
  }

  if (candidate.sourceVersion !== null) {
    const message = `原用例来自探索复核 ${candidate.sourceVersion.exploration_id} / ${candidate.sourceVersion.review_id}，不能在手工草稿内移除复核约束后复制动作。请优先复测原版本；需要重新编写时回到探索复核。`
    return {
      ...base,
      status: 'blocked',
      duplicate: false,
      canCommit: false,
      blockedReason: message,
      incompatibility: null,
      caseAction: 'none',
      resolvedCaseId: candidate.caseId,
      resolvedRowId: desiredRowId,
      rowIdConflict: false,
      caseIdConflict: false,
      nextContent: null,
      createPayload: null,
      updatePayload: null,
      conflicts: [message],
    }
  }

  if (input.target.kind === 'new') {
    const spec = structuredClone(candidate.spec)
    spec.cases[0].rows = [{ id: desiredRowId, values: structuredClone(effectiveValues) as CaseDefinition['rows'][number]['values'] }]
    const content: RegressionDraftContent = {
      spec,
      ui: {
        mode: 'suite-editor',
        columns: [structuredClone(candidate.columns)],
        regressionSources: [structuredClone(candidate.sourceLink)],
      },
    }
    const createPayload: RegressionCreatePayload = {
      kind: 'manual',
      target_suite_id: target.kind === 'new' ? target.suiteId : candidate.suiteId,
      base_version: target.kind === 'new' ? target.baseVersion : candidate.suiteVersion,
      content,
      source: null,
    }
    return {
      ...base,
      status: 'collectable',
      duplicate: false,
      canCommit: true,
      blockedReason: null,
      incompatibility: null,
      caseAction: 'new-draft',
      resolvedCaseId: candidate.caseId,
      resolvedRowId: desiredRowId,
      rowIdConflict: false,
      caseIdConflict: false,
      nextContent: content,
      createPayload,
      updatePayload: null,
      conflicts: [],
    }
  }

  const draft = input.target.draft
  const incompatible = (message: string): RegressionCollectionPreview => ({
    ...base,
    status: 'incompatible',
    duplicate: false,
    canCommit: false,
    blockedReason: null,
    incompatibility: message,
    caseAction: 'none',
    resolvedCaseId: candidate.caseId,
    resolvedRowId: desiredRowId,
    rowIdConflict: false,
    caseIdConflict: false,
    nextContent: null,
    createPayload: null,
    updatePayload: null,
    conflicts: [message],
  })

  if (draft.published !== undefined && draft.published !== null) {
    return incompatible('目标草稿已发布，不能继续收录，请另建草稿。')
  }
  if (draft.target_suite_id && draft.target_suite_id !== candidate.suiteId) {
    return incompatible(`目标草稿属于测试集 ${draft.target_suite_id}，与原测试集 ${candidate.suiteId} 不同，请另建草稿。`)
  }
  if (!isRecord(draft.content) || !isRecord(draft.content.spec)) {
    return incompatible('目标草稿的内容结构无法识别，请另建草稿。')
  }
  const spec = structuredClone(draft.content.spec) as unknown as SuiteDefinition
  if (!Array.isArray(spec.cases)) {
    return incompatible('目标草稿缺少用例定义，请另建草稿。')
  }
  const bindingInfo = targetBindingOf(spec)
  if (bindingInfo.invalid) return incompatible(`${bindingInfo.invalid}，请另建草稿。`)
  if (bindingInfo.binding !== null && bindingInfo.binding !== candidate.binding) {
    const label = (binding: RegressionBinding) =>
      binding === 'steps' ? '执行步骤' : '外部事实来源'
    return incompatible(
      `执行方式不兼容：目标草稿为${label(bindingInfo.binding)}，原用例为${label(candidate.binding)}。请另建草稿，不会自动修改规则。`,
    )
  }
  const ui: Record<string, unknown> = isRecord(draft.content.ui)
    ? (structuredClone(draft.content.ui) as Record<string, unknown>)
    : {}
  if ('columns' in ui) {
    if (!Array.isArray(ui.columns) || ui.columns.length !== spec.cases.length) {
      return incompatible('目标草稿的列元数据与用例数量不一致，请另建草稿。')
    }
  }

  const signature = rulesSignature(candidate.caseDef)
  const candidateIndexes = spec.cases
    .map((testCase, index) => ({ testCase, index }))
    .filter(({ testCase }) => rulesSignature(testCase) === signature)
  const matching = candidateIndexes.find(({ testCase }) => testCase.id === candidate.caseId) ?? candidateIndexes[0]
  const conflicts: string[] = []

  if (matching) {
    const matchingCase = matching.testCase
    const duplicateRow = matchingCase.rows.find((row) =>
      sameRowValues(row.values as Record<string, unknown>, effectiveValues),
    )
    if (duplicateRow && !variant) {
      const message = `已收录：相同输入、规则和取证已存在于用例 ${matchingCase.id} 的样例 ${duplicateRow.id}。`
      return {
        ...base,
        status: 'duplicate',
        duplicate: true,
        canCommit: false,
        blockedReason: null,
        incompatibility: null,
        caseAction: 'append-row',
        resolvedCaseId: matchingCase.id,
        resolvedRowId: duplicateRow.id,
        rowIdConflict: false,
        caseIdConflict: false,
        nextContent: null,
        createPayload: null,
        updatePayload: null,
        conflicts: [message],
      }
    }
    const usedRowIds = new Set(matchingCase.rows.map((row) => row.id))
    const resolvedRowId = stableUniqueId(desiredRowId, usedRowIds)
    const rowIdConflict = resolvedRowId !== desiredRowId
    if (rowIdConflict) {
      conflicts.push(`样例编号 ${desiredRowId} 已存在，将使用稳定编号 ${resolvedRowId}。`)
    }
    const nextCase = structuredClone(matchingCase)
    nextCase.rows = [
      ...nextCase.rows,
      { id: resolvedRowId, values: structuredClone(effectiveValues) as CaseDefinition['rows'][number]['values'] },
    ]
    const nextSpec = structuredClone(spec)
    nextSpec.cases[matching.index] = nextCase
    if ('columns' in ui) {
      const columns = structuredClone(ui.columns) as unknown[]
      const existingColumns = Array.isArray(columns[matching.index])
        ? (columns[matching.index] as RegressionColumn[])
        : []
      columns[matching.index] = syncColumns(existingColumns, candidate, effectiveValues)
      ui.columns = columns
    }
    appendSourceLink(ui, candidate.sourceLink)
    const content: RegressionDraftContent = { spec: nextSpec, ui }
    return {
      ...base,
      status: 'collectable',
      duplicate: duplicateRow !== undefined,
      canCommit: true,
      blockedReason: null,
      incompatibility: null,
      caseAction: 'append-row',
      resolvedCaseId: matchingCase.id,
      resolvedRowId,
      rowIdConflict,
      caseIdConflict: false,
      nextContent: content,
      createPayload: null,
      updatePayload: {
        expected_revision: draft.revision,
        target_suite_id: draft.target_suite_id,
        base_version: draft.base_version,
        content,
        source: null,
      },
      conflicts,
    }
  }

  const resolvedCaseId = stableUniqueId(
    candidate.caseId,
    spec.cases.map((testCase) => testCase.id),
  )
  const caseIdConflict = resolvedCaseId !== candidate.caseId
  if (caseIdConflict) {
    conflicts.push(`用例编号 ${candidate.caseId} 已存在但规则不同，将使用稳定编号 ${resolvedCaseId}。`)
  }
  const nextCase = structuredClone(candidate.caseDef)
  nextCase.id = resolvedCaseId
  nextCase.rows = [
    { id: desiredRowId, values: structuredClone(effectiveValues) as CaseDefinition['rows'][number]['values'] },
  ]
  const nextSpec = structuredClone(spec)
  nextSpec.cases.push(nextCase)
  if ('columns' in ui) {
    const columns = structuredClone(ui.columns) as unknown[]
    columns.push(structuredClone(candidate.columns))
    ui.columns = columns
  }
  appendSourceLink(ui, candidate.sourceLink)
  const content: RegressionDraftContent = { spec: nextSpec, ui }
  return {
    ...base,
    status: 'collectable',
    duplicate: false,
    canCommit: true,
    blockedReason: null,
    incompatibility: null,
    caseAction: 'add-case',
    resolvedCaseId,
    resolvedRowId: desiredRowId,
    rowIdConflict: false,
    caseIdConflict,
    nextContent: content,
    createPayload: null,
    updatePayload: {
      expected_revision: draft.revision,
      target_suite_id: draft.target_suite_id,
      base_version: draft.base_version,
      content,
      source: null,
    },
    conflicts,
  }
}

export function readRegressionSources(ui: unknown): RegressionSourceLink[] {
  if (!isRecord(ui) || !Array.isArray(ui.regressionSources)) return []
  const links: RegressionSourceLink[] = []
  for (const item of ui.regressionSources) {
    if (!isRecord(item)) continue
    if (
      typeof item.run_id !== 'string' ||
      typeof item.trial_id !== 'string' ||
      typeof item.check_id !== 'string' ||
      typeof item.case_id !== 'string' ||
      typeof item.row_id !== 'string' ||
      typeof item.suite_id !== 'string' ||
      typeof item.suite_version !== 'number'
    ) {
      continue
    }
    if (item.finding_id !== undefined && item.finding_id !== null && typeof item.finding_id !== 'string') {
      continue
    }
    if (item.rep !== undefined && typeof item.rep !== 'number') continue
    links.push({
      run_id: item.run_id,
      trial_id: item.trial_id,
      finding_id: typeof item.finding_id === 'string' ? item.finding_id : null,
      check_id: item.check_id,
      case_id: item.case_id,
      row_id: item.row_id,
      suite_id: item.suite_id,
      suite_version: item.suite_version,
      ...(typeof item.rep === 'number' ? { rep: item.rep } : {}),
    })
  }
  return links
}
