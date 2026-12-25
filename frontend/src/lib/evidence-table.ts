export type TableFieldType = 'str' | 'bool' | 'int' | 'number'
export type WindowCompleteness = 'complete' | 'incomplete' | 'unknown'
export type WindowCompletenessInput = '' | WindowCompleteness
export type EvidenceSourceStatus = 'unset' | 'recorded' | 'missing' | 'attachment_missing'

const TABLE_FIELD_TYPES = new Set<string>(['str', 'bool', 'int', 'number'])
const WINDOW_VALUES = new Set<WindowCompleteness>(['complete', 'incomplete', 'unknown'])

export interface EvidenceSuiteRow {
  id: string
  values: Record<string, unknown>
}

export interface EvidenceSuiteCase {
  id: string
  name: string
  rows: ReadonlyArray<EvidenceSuiteRow>
  sources?: Readonly<Record<string, Readonly<Record<string, string>>>>
  steps?: ReadonlyArray<unknown>
}

export interface EvidenceSuiteSpec {
  cases: ReadonlyArray<EvidenceSuiteCase>
}

export interface EvidenceTableSourceField {
  name: string
  type: TableFieldType
}

export interface EvidenceTableSource {
  name: string
  fields: EvidenceTableSourceField[]
}

export interface EvidenceTableCase {
  id: string
  name: string
  rows: Array<{ id: string; values: Record<string, unknown> }>
  sources: EvidenceTableSource[]
}

export interface EvidencePlanRow {
  caseId: string
  caseName: string
  rowId: string
  rep: number
  values: Record<string, unknown>
  sources: EvidenceTableSource[]
}

export interface EvidenceTablePlan {
  tableAvailable: boolean
  reason: string | null
  cases: EvidenceTableCase[]
  rows: EvidencePlanRow[]
}

export interface EvidenceFieldDraft {
  state: 'unset' | 'recorded' | 'missing'
  value: string
}

export interface EvidenceSourceDraft {
  status: EvidenceSourceStatus
  fields: Record<string, EvidenceFieldDraft>
  step: string
  object: string
  observedAt: string
  missingReason: string
  windowCompleteness: WindowCompletenessInput
}

export interface ObservationDraftRow {
  caseId: string
  rowId: string
  rep: number
  sourceId: string
  sources: Record<string, EvidenceSourceDraft>
}

export interface EvidenceIssue {
  caseId: string
  rowId: string
  rep: number
  source: string | null
  field: string
  message: string
}

export type FactValue = string | boolean | number

export interface EvidencePayload {
  source: string
  step: number
  object: string
  observed_at_ms: number
  facts: Record<string, FactValue>
  missing_reason?: string
  missing_target?: 'fact' | 'attachment'
  missing_fact_fields?: string[]
  window_completeness?: WindowCompleteness
}

export interface ObservationPayload {
  case_id: string
  row_id: string
  rep: number
  source_id?: string
  evidence: EvidencePayload[]
}

export interface EvidenceConversionResult {
  observations: ObservationPayload[]
  issues: EvidenceIssue[]
  preview: {
    planned: number
    submitted: number
    omitted: number
    missingEntries: number
    invalidRows: number
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function caseSources(raw: EvidenceSuiteCase): EvidenceTableSource[] {
  const sources = raw.sources ?? {}
  return Object.entries(sources).map(([name, fields]) => ({
    name,
    fields: Object.entries(fields ?? {}).map(([fieldName, type]) => ({
      name: fieldName,
      type: type as TableFieldType,
    })),
  }))
}

function incompatibility(raw: EvidenceSuiteCase): string | null {
  if ((raw.steps ?? []).length > 0) {
    return `用例 ${raw.id} 使用步骤，表格无法表示步骤事实，请使用 JSON 数组。`
  }
  const sources = caseSources(raw)
  if (sources.length === 0) {
    return `用例 ${raw.id} 未声明外部来源，请使用 JSON 数组。`
  }
  for (const source of sources) {
    if (source.fields.length === 0) {
      return `用例 ${raw.id} 的来源 ${source.name} 未声明字段，请使用 JSON 数组。`
    }
    for (const field of source.fields) {
      if (!TABLE_FIELD_TYPES.has(field.type)) {
        return `用例 ${raw.id} 的来源 ${source.name}.${field.name} 字段类型 ${field.type} 暂不支持在表格中无损填写，请使用 JSON 数组。`
      }
    }
  }
  return null
}

function tableCase(raw: EvidenceSuiteCase): EvidenceTableCase {
  return {
    id: raw.id,
    name: raw.name,
    rows: raw.rows.map((row) => ({ id: row.id, values: { ...row.values } })),
    sources: caseSources(raw),
  }
}

export function buildEvidenceTablePlan(input: {
  spec: EvidenceSuiteSpec | null | undefined
  pairs?: ReadonlyArray<{ case_id: string; row_id: string }>
  repeats: number | string
}): EvidenceTablePlan {
  const spec = input.spec
  if (!spec) {
    return { tableAvailable: false, reason: '尚未读取测试集定义', cases: [], rows: [] }
  }
  const rawCases = spec.cases ?? []
  if (rawCases.length === 0) {
    return { tableAvailable: false, reason: '当前测试集版本没有用例', cases: [], rows: [] }
  }
  const pairs = input.pairs
  const selectedPairs =
    pairs === undefined
      ? rawCases.flatMap((testCase) =>
          testCase.rows.map((row) => ({ case_id: testCase.id, row_id: row.id })),
        )
      : pairs
  const caseById = new Map(rawCases.map((testCase) => [testCase.id, testCase]))
  const relevantCases: EvidenceSuiteCase[] = []
  const seenCaseIds = new Set<string>()
  if (selectedPairs.length === 0) {
    relevantCases.push(...rawCases)
  } else {
    for (const pair of selectedPairs) {
      const testCase = caseById.get(pair.case_id)
      if (!testCase) {
        return {
          tableAvailable: false,
          reason: `所选样例 ${pair.case_id}/${pair.row_id} 不在当前测试集定义中`,
          cases: [],
          rows: [],
        }
      }
      if (!seenCaseIds.has(testCase.id)) {
        seenCaseIds.add(testCase.id)
        relevantCases.push(testCase)
      }
    }
  }
  for (const testCase of relevantCases) {
    const reason = incompatibility(testCase)
    if (reason !== null) {
      return { tableAvailable: false, reason, cases: [], rows: [] }
    }
  }
  const cases = rawCases
    .filter((testCase) => incompatibility(testCase) === null)
    .map(tableCase)
  const repeats = Number(input.repeats)
  const validRepeats = Number.isInteger(repeats) && repeats >= 1 && repeats <= 10
  const rows: EvidencePlanRow[] = []
  if (validRepeats) {
    for (const pair of selectedPairs) {
      const testCase = caseById.get(pair.case_id)
      if (!testCase) continue
      const row = testCase.rows.find((item) => item.id === pair.row_id)
      if (!row) continue
      const sources = caseSources(testCase)
      for (let rep = 1; rep <= repeats; rep += 1) {
        rows.push({
          caseId: testCase.id,
          caseName: testCase.name,
          rowId: row.id,
          rep,
          values: { ...row.values },
          sources,
        })
      }
    }
  }
  return { tableAvailable: true, reason: null, cases, rows }
}

export function observationDraftKey(
  row: Pick<ObservationDraftRow, 'caseId' | 'rowId' | 'rep'>,
): string {
  return `${row.caseId}/${row.rowId}/${row.rep}`
}

export function newObservationDraftRow(row: EvidencePlanRow): ObservationDraftRow {
  const initialObject = typeof row.values.object === 'string' ? row.values.object : ''
  const sources: Record<string, EvidenceSourceDraft> = {}
  for (const source of row.sources) {
    const fields: Record<string, EvidenceFieldDraft> = {}
    for (const field of source.fields) {
      fields[field.name] = { state: 'unset', value: '' }
    }
    sources[source.name] = {
      status: 'unset',
      fields,
      step: '',
      object: initialObject,
      observedAt: '',
      missingReason: '',
      windowCompleteness: '',
    }
  }
  return {
    caseId: row.caseId,
    rowId: row.rowId,
    rep: row.rep,
    sourceId: '',
    sources,
  }
}

function parseStep(value: string, push: (field: string, message: string) => void): number | null {
  const text = value.trim()
  if (text === '') {
    push('step', '请填写步骤')
    return null
  }
  if (!/^\d+$/.test(text) || Number(text) > 100_000) {
    push('step', '步骤必须是 0 到 100000 之间的整数')
    return null
  }
  return Number(text)
}

function parseObservedAt(
  value: string,
  push: (field: string, message: string) => void,
): number | null {
  const text = value.trim()
  if (text === '') {
    push('observed_at_ms', '请填写观察时间（毫秒时间戳）')
    return null
  }
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
    push('observed_at_ms', '观察时间必须是毫秒时间戳整数')
    return null
  }
  return Number(text)
}

function parseFieldValue(
  type: TableFieldType,
  raw: string,
  push: (field: string, message: string) => void,
  fieldName: string,
): FactValue | null {
  if (type === 'str') return raw
  if (type === 'bool') {
    if (raw === 'true') return true
    if (raw === 'false') return false
    push(fieldName, '请选择是或否')
    return null
  }
  const text = raw.trim()
  if (type === 'int') {
    if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
      push(fieldName, '必须是整数')
      return null
    }
    return Number(text)
  }
  const numberPattern = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/
  if (!numberPattern.test(text) || !Number.isFinite(Number(text))) {
    push(fieldName, '必须是有限数值')
    return null
  }
  return Number(text)
}

export function convertEvidenceDraft(input: {
  plan: EvidenceTablePlan
  rows: ObservationDraftRow[]
}): EvidenceConversionResult {
  const planRowByKey = new Map<string, EvidencePlanRow>()
  for (const row of input.plan.rows) {
    planRowByKey.set(`${row.caseId}/${row.rowId}/${row.rep}`, row)
  }
  const observations: ObservationPayload[] = []
  const issues: EvidenceIssue[] = []
  const seenObservations = new Set<string>()
  const seenSourceIds = new Set<string>()
  let missingEntries = 0
  let invalidRows = 0

  for (const row of input.rows) {
    const key = observationDraftKey(row)
    const planRow = planRowByKey.get(key)
    if (!planRow) continue
    const activeSources = planRow.sources.filter(
      (source) => (row.sources[source.name]?.status ?? 'unset') !== 'unset',
    )
    if (activeSources.length === 0) continue

    const rowIssues: EvidenceIssue[] = []
    const addIssue = (source: string | null, field: string, message: string) => {
      rowIssues.push({
        caseId: row.caseId,
        rowId: row.rowId,
        rep: row.rep,
        source,
        field,
        message,
      })
    }
    const expectedObject =
      typeof planRow.values.object === 'string' ? planRow.values.object : null
    const evidence: EvidencePayload[] = []
    const activeObjects: Array<{ source: string; object: string }> = []
    let rowMissingEntries = 0

    for (const sourceDef of activeSources) {
      const draft = row.sources[sourceDef.name]
      if (!draft) continue
      const push = (field: string, message: string) => addIssue(sourceDef.name, field, message)
      const step = parseStep(draft.step, push)
      const observedAt = parseObservedAt(draft.observedAt, push)
      const windowCompleteness = draft.windowCompleteness ?? ''
      if (windowCompleteness !== '' && !WINDOW_VALUES.has(windowCompleteness)) {
        push('window_completeness', '观察窗口只能是完整、未完整或未核实')
      }
      if (draft.object.trim() === '') {
        push('object', '请填写证据对象')
      } else if (expectedObject !== null && draft.object !== expectedObject) {
        push(
          'object',
          `来源 ${sourceDef.name} 的证据对象与样例业务对象不符（应为 ${expectedObject}）`,
        )
      }
      activeObjects.push({ source: sourceDef.name, object: draft.object })
      const trimmedReason = draft.missingReason.trim()
      if (trimmedReason.length > 500) {
        push('missing_reason', '缺证原因不能超过 500 字')
      }

      const facts: Record<string, FactValue> = {}
      const missingFields: string[] = []
      let fieldAttempted = false
      for (const fieldDef of sourceDef.fields) {
        const fieldDraft = draft.fields[fieldDef.name] ?? { state: 'unset', value: '' }
        let state = fieldDraft.state
        if (draft.status === 'missing' && state === 'unset') state = 'missing'
        if (draft.status === 'attachment_missing' && state === 'missing') {
          push(fieldDef.name, '附件缺失声明不能同时声明字段缺证')
          fieldAttempted = true
          continue
        }
        if (draft.status === 'recorded' && state === 'unset') continue
        if (state === 'missing') {
          fieldAttempted = true
          missingFields.push(fieldDef.name)
          continue
        }
        if (state === 'recorded') {
          fieldAttempted = true
          const parsed = parseFieldValue(fieldDef.type, fieldDraft.value, push, fieldDef.name)
          if (parsed !== null) facts[fieldDef.name] = parsed
        }
      }
      if (draft.status === 'recorded' && !fieldAttempted) {
        const firstField = sourceDef.fields[0]
        if (firstField) push(firstField.name, '请填写字段值；未取得记录请标记缺证')
      }

      if (step === null || observedAt === null) continue
      const missingTarget =
        draft.status === 'attachment_missing'
          ? 'attachment'
          : missingFields.length > 0 || draft.status === 'missing'
            ? 'fact'
            : undefined
      if (missingTarget === 'fact' && missingFields.length === 0) continue
      if (missingTarget === undefined && Object.keys(facts).length === 0) continue
      const item: EvidencePayload = {
        source: sourceDef.name,
        step,
        object: draft.object,
        observed_at_ms: observedAt,
        facts,
      }
      if (missingTarget === 'fact') {
        item.missing_target = 'fact'
        item.missing_fact_fields = missingFields
      } else if (missingTarget === 'attachment') {
        item.missing_target = 'attachment'
      }
      if (trimmedReason !== '') item.missing_reason = trimmedReason
      if (windowCompleteness !== '') item.window_completeness = windowCompleteness
      if (missingTarget !== undefined) rowMissingEntries += 1
      evidence.push(item)
    }

    if (expectedObject === null && activeObjects.length > 1) {
      const firstObject = activeObjects[0].object
      for (const entry of activeObjects.slice(1)) {
        if (entry.object !== firstObject && entry.object.trim() !== '') {
          addIssue(entry.source, 'object', '同一观测内的证据对象不一致')
        }
      }
    }

    if (rowIssues.length > 0) {
      issues.push(...rowIssues)
      invalidRows += 1
      continue
    }
    if (evidence.length === 0) continue
    if (seenObservations.has(key)) {
      issues.push({
        caseId: row.caseId,
        rowId: row.rowId,
        rep: row.rep,
        source: null,
        field: 'rep',
        message: `重复的观测：用例 ${row.caseId} 样例 ${row.rowId} · 第 ${row.rep} 次`,
      })
      invalidRows += 1
      continue
    }
    if (row.sourceId !== '' && seenSourceIds.has(row.sourceId)) {
      issues.push({
        caseId: row.caseId,
        rowId: row.rowId,
        rep: row.rep,
        source: null,
        field: 'source_id',
        message: `重复的来源编号：${row.sourceId}`,
      })
      invalidRows += 1
      continue
    }
    seenObservations.add(key)
    if (row.sourceId !== '') seenSourceIds.add(row.sourceId)
    missingEntries += rowMissingEntries
    const observation: ObservationPayload = {
      case_id: row.caseId,
      row_id: row.rowId,
      rep: row.rep,
      evidence,
    }
    if (row.sourceId !== '') observation.source_id = row.sourceId
    observations.push(observation)
  }

  const planned = input.plan.rows.length
  return {
    observations,
    issues,
    preview: {
      planned,
      submitted: observations.length,
      omitted: planned - observations.length,
      missingEntries,
      invalidRows,
    },
  }
}

export type EvidenceDecodeResult =
  | { ok: true; rows: ObservationDraftRow[] }
  | { ok: false; reason: string }

const OBSERVATION_KEYS = new Set([
  'case_id',
  'row_id',
  'rep',
  'source_id',
  'evidence',
  'facts',
  'execution_failed',
])
const EVIDENCE_KEYS = new Set([
  'source',
  'step',
  'object',
  'observed_at_ms',
  'facts',
  'missing_reason',
  'missing_target',
  'missing_fact_fields',
  'window_completeness',
])

function decodeFactValue(
  type: TableFieldType,
  value: unknown,
  path: string,
): { ok: true; text: string } | { ok: false; reason: string } {
  if (type === 'bool') {
    return typeof value === 'boolean'
      ? { ok: true, text: value ? 'true' : 'false' }
      : { ok: false, reason: `${path} 不是布尔值` }
  }
  if (type === 'str') {
    return typeof value === 'string'
      ? { ok: true, text: value }
      : { ok: false, reason: `${path} 不是文本` }
  }
  if (type === 'int') {
    return typeof value === 'number' && Number.isSafeInteger(value)
      ? { ok: true, text: String(value) }
      : { ok: false, reason: `${path} 不是整数` }
  }
  return typeof value === 'number' && Number.isFinite(value)
    ? { ok: true, text: String(value) }
    : { ok: false, reason: `${path} 不是有限数值` }
}

export function decodeEvidenceRows(input: {
  text: string
  plan: EvidenceTablePlan
}): EvidenceDecodeResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(input.text)
  } catch (error) {
    return {
      ok: false,
      reason: `观测记录不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (!Array.isArray(parsed)) return { ok: false, reason: '观测记录必须是 JSON 数组' }
  const caseById = new Map(input.plan.cases.map((testCase) => [testCase.id, testCase]))
  const rows: ObservationDraftRow[] = []
  const seenKeys = new Set<string>()
  for (const [index, item] of parsed.entries()) {
    const prefix = `观测记录[${index}]`
    if (!isRecord(item)) return { ok: false, reason: `${prefix} 必须是对象` }
    for (const key of Object.keys(item)) {
      if (!OBSERVATION_KEYS.has(key)) {
        return { ok: false, reason: `${prefix} 包含表格无法表示的内容：${key}` }
      }
    }
    if (item.facts !== undefined) {
      if (!isRecord(item.facts) || Object.keys(item.facts).length > 0) {
        return { ok: false, reason: `${prefix}.facts 无法在表格中无损表示` }
      }
    }
    if (item.execution_failed !== undefined && item.execution_failed !== false) {
      return { ok: false, reason: `${prefix}.execution_failed 无法在表格中表示` }
    }
    if (typeof item.case_id !== 'string') {
      return { ok: false, reason: `${prefix}.case_id 无效` }
    }
    const testCase = caseById.get(item.case_id)
    if (!testCase) {
      return { ok: false, reason: `${prefix}.case_id 不在当前可表格表示的用例中` }
    }
    if (typeof item.row_id !== 'string') {
      return { ok: false, reason: `${prefix}.row_id 无效` }
    }
    const rowDef = testCase.rows.find((row) => row.id === item.row_id)
    if (!rowDef) {
      return { ok: false, reason: `${prefix}.row_id 不在当前测试集版本的样例中` }
    }
    if (
      typeof item.rep !== 'number' ||
      !Number.isInteger(item.rep) ||
      item.rep < 1 ||
      item.rep > 10
    ) {
      return { ok: false, reason: `${prefix}.rep 无效` }
    }
    if (item.source_id !== undefined) {
      if (typeof item.source_id !== 'string' || item.source_id.length === 0) {
        return { ok: false, reason: `${prefix}.source_id 无效` }
      }
    }
    if (!Array.isArray(item.evidence) || item.evidence.length === 0) {
      return { ok: false, reason: `${prefix}.evidence 无法用表格表示` }
    }
    const key = `${item.case_id}/${item.row_id}/${item.rep}`
    if (seenKeys.has(key)) {
      return {
        ok: false,
        reason: `存在重复的观测编号：用例 ${item.case_id} 样例 ${item.row_id} · 第 ${item.rep} 次`,
      }
    }
    seenKeys.add(key)
    const draftRow = newObservationDraftRow({
      caseId: testCase.id,
      caseName: testCase.name,
      rowId: rowDef.id,
      rep: item.rep,
      values: rowDef.values,
      sources: testCase.sources,
    })
    draftRow.sourceId = typeof item.source_id === 'string' ? item.source_id : ''
    const seenSources = new Set<string>()
    for (const [evIndex, rawEvidence] of item.evidence.entries()) {
      const efield = `${prefix}.evidence[${evIndex}]`
      if (!isRecord(rawEvidence)) return { ok: false, reason: `${efield} 必须是对象` }
      if (Object.hasOwn(rawEvidence, 'attachment_ref')) {
        return { ok: false, reason: `${efield}.attachment_ref 无法在表格中无损表示` }
      }
      for (const keyName of Object.keys(rawEvidence)) {
        if (!EVIDENCE_KEYS.has(keyName)) {
          return { ok: false, reason: `${efield} 包含表格无法表示的内容：${keyName}` }
        }
      }
      const source = rawEvidence.source
      if (typeof source !== 'string') {
        return { ok: false, reason: `${efield}.source 无效` }
      }
      const sourceDef = testCase.sources.find((entry) => entry.name === source)
      if (!sourceDef) {
        return { ok: false, reason: `${efield}.source 不是当前用例声明的来源：${source}` }
      }
      if (seenSources.has(source)) {
        return { ok: false, reason: `${efield}.source 重复：${source}` }
      }
      seenSources.add(source)
      if (
        typeof rawEvidence.step !== 'number' ||
        !Number.isInteger(rawEvidence.step) ||
        rawEvidence.step < 0 ||
        rawEvidence.step > 100_000
      ) {
        return { ok: false, reason: `${efield}.step 无法用表格表示` }
      }
      if (
        typeof rawEvidence.observed_at_ms !== 'number' ||
        !Number.isInteger(rawEvidence.observed_at_ms) ||
        rawEvidence.observed_at_ms < 0 ||
        !Number.isSafeInteger(rawEvidence.observed_at_ms)
      ) {
        return { ok: false, reason: `${efield}.observed_at_ms 无法用表格表示` }
      }
      if (typeof rawEvidence.object !== 'string' || rawEvidence.object.trim() === '') {
        return { ok: false, reason: `${efield}.object 无效` }
      }
      if (
        rawEvidence.missing_reason !== undefined &&
        (typeof rawEvidence.missing_reason !== 'string' ||
          rawEvidence.missing_reason.length === 0 ||
          rawEvidence.missing_reason.length > 500)
      ) {
        return { ok: false, reason: `${efield}.missing_reason 无法用表格表示` }
      }
      let windowCompleteness: WindowCompletenessInput = ''
      if (rawEvidence.window_completeness !== undefined) {
        if (
          typeof rawEvidence.window_completeness !== 'string' ||
          !WINDOW_VALUES.has(rawEvidence.window_completeness as WindowCompleteness)
        ) {
          return { ok: false, reason: `${efield}.window_completeness 无法用表格表示` }
        }
        windowCompleteness = rawEvidence.window_completeness as WindowCompleteness
      }
      let missingTarget: 'fact' | 'attachment' | undefined
      if (rawEvidence.missing_target !== undefined) {
        if (rawEvidence.missing_target !== 'fact' && rawEvidence.missing_target !== 'attachment') {
          return { ok: false, reason: `${efield}.missing_target 无法用表格表示` }
        }
        missingTarget = rawEvidence.missing_target
      }
      const rawFacts = rawEvidence.facts
      if (rawFacts !== undefined && !isRecord(rawFacts)) {
        return { ok: false, reason: `${efield}.facts 无法用表格表示` }
      }
      const factsRecord = isRecord(rawFacts) ? rawFacts : {}
      const fieldByName = new Map(sourceDef.fields.map((field) => [field.name, field]))
      const decodedFields: Record<string, string> = {}
      for (const [fieldName, value] of Object.entries(factsRecord)) {
        const fieldDef = fieldByName.get(fieldName)
        if (!fieldDef) {
          return {
            ok: false,
            reason: `${efield}.facts 包含表格无法表示的事实字段：${fieldName}`,
          }
        }
        const decoded = decodeFactValue(
          fieldDef.type,
          value,
          `${efield}.facts.${fieldName}`,
        )
        if (!decoded.ok) return decoded
        decodedFields[fieldName] = decoded.text
      }
      let missingFields: string[] = []
      if (rawEvidence.missing_fact_fields !== undefined) {
        if (
          !Array.isArray(rawEvidence.missing_fact_fields) ||
          rawEvidence.missing_fact_fields.length === 0 ||
          rawEvidence.missing_fact_fields.length > 50
        ) {
          return { ok: false, reason: `${efield}.missing_fact_fields 无法用表格表示` }
        }
        const seenFields = new Set<string>()
        for (const fieldName of rawEvidence.missing_fact_fields) {
          if (
            typeof fieldName !== 'string' ||
            fieldName.length === 0 ||
            fieldName.length > 64 ||
            !fieldByName.has(fieldName)
          ) {
            return {
              ok: false,
              reason: `${efield}.missing_fact_fields 包含未声明字段：${String(fieldName)}`,
            }
          }
          if (seenFields.has(fieldName)) {
            return { ok: false, reason: `${efield}.missing_fact_fields 包含重复字段` }
          }
          if (Object.hasOwn(decodedFields, fieldName)) {
            return {
              ok: false,
              reason: `${efield}.missing_fact_fields 包含已给出值的事实字段，与缺失声明矛盾：${fieldName}`,
            }
          }
          seenFields.add(fieldName)
        }
        missingFields = [...rawEvidence.missing_fact_fields]
        if (missingTarget === undefined) missingTarget = 'fact'
      }
      if (missingTarget === 'attachment' && missingFields.length > 0) {
        return {
          ok: false,
          reason: `${efield} 同时声明缺失附件与缺失事实字段，表格无法无损表示`,
        }
      }
      if (missingTarget === 'fact' && missingFields.length === 0) {
        return {
          ok: false,
          reason: `${efield} 声明缺失事实但未指明字段，表格无法无损表示`,
        }
      }
      const factCount = Object.keys(decodedFields).length
      if (
        missingTarget === undefined &&
        factCount === 0 &&
        missingFields.length === 0
      ) {
        return {
          ok: false,
          reason: `${efield} 既无事实也无缺证声明，表格无法无损表示`,
        }
      }
      const sourceDraft = draftRow.sources[source]
      sourceDraft.step = String(rawEvidence.step)
      sourceDraft.observedAt = String(rawEvidence.observed_at_ms)
      sourceDraft.object = rawEvidence.object
      sourceDraft.missingReason =
        typeof rawEvidence.missing_reason === 'string' ? rawEvidence.missing_reason : ''
      sourceDraft.windowCompleteness = windowCompleteness
      for (const fieldDef of sourceDef.fields) {
        if (Object.hasOwn(decodedFields, fieldDef.name)) {
          sourceDraft.fields[fieldDef.name] = {
            state: 'recorded',
            value: decodedFields[fieldDef.name],
          }
        } else if (missingFields.includes(fieldDef.name)) {
          sourceDraft.fields[fieldDef.name] = { state: 'missing', value: '' }
        } else {
          sourceDraft.fields[fieldDef.name] = { state: 'unset', value: '' }
        }
      }
      if (missingTarget === 'attachment') {
        sourceDraft.status = 'attachment_missing'
      } else if (
        factCount === 0 &&
        missingFields.length === sourceDef.fields.length &&
        missingFields.length > 0
      ) {
        sourceDraft.status = 'missing'
      } else {
        sourceDraft.status = 'recorded'
      }
    }
    rows.push(draftRow)
  }
  return { ok: true, rows }
}

export function sourceNameLabel(source: string | null | undefined): string {
  if (source === 'assistant') return '助手'
  if (source === 'business') return '业务'
  return source ?? ''
}

export function factFieldLabel(field: string): string {
  switch (field) {
    case 'claim_created':
      return '答复'
    case 'issued_count':
      return '创建数量'
    case 'count':
      return '数量'
    case 'status':
      return '状态'
    default:
      return field
  }
}

function joinSourceField(source: string | null | undefined, field: string): string {
  const sourceText = sourceNameLabel(source)
  if (sourceText === '助手' || sourceText === '业务') return `${sourceText}${field}`
  return sourceText ? `${sourceText} ${field}` : field
}

export function evidenceFieldLabel(source: string | null, field: string): string {
  const sourceText = sourceNameLabel(source)
  switch (field) {
    case 'object':
      return '证据对象'
    case 'source_id':
      return '来源编号'
    case 'rep':
      return '重复序号'
    case 'step':
      return `${sourceText}步骤`
    case 'observed_at_ms':
      return `${sourceText}观察时间`
    case 'missing_reason':
      return `${sourceText}缺证原因`
    case 'window_completeness':
      return `${sourceText}观察窗口`
    case 'claim_created':
      return source === 'assistant' ? '助手答复' : joinSourceField(source, '答复')
    case 'issued_count':
      return source === 'business' ? '业务创建数量' : joinSourceField(source, '创建数量')
    default:
      return joinSourceField(source, factFieldLabel(field))
  }
}

export function controlFieldLabel(source: string, field: string): string {
  if (source === 'assistant' && field === 'claim_created') return '助手答复'
  if (source === 'business' && field === 'issued_count') return '业务创建数量'
  return joinSourceField(source, factFieldLabel(field))
}

export function filterObservationsToPlan<T>(
  observations: readonly T[],
  pairs: ReadonlyArray<{ case_id: string; row_id: string }>,
  repeats: number,
): T[] {
  const plannedRows = new Set(pairs.map((pair) => `${pair.case_id}/${pair.row_id}`))
  return observations.filter((item) => {
    if (!isRecord(item)) return true
    if (typeof item.case_id !== 'string' || typeof item.row_id !== 'string') return true
    const rep = item.rep
    if (typeof rep !== 'number' || !Number.isInteger(rep)) return true
    return rep >= 1 && rep <= repeats && plannedRows.has(`${item.case_id}/${item.row_id}`)
  })
}

export function draftHasUnsetEdits(row: ObservationDraftRow, plan: EvidenceTablePlan): boolean {
  const testCase = plan.cases.find((item) => item.id === row.caseId)
  const rowDef = testCase?.rows.find((item) => item.id === row.rowId)
  if (!testCase || !rowDef) return row.sourceId !== ''
  const drafts = Object.values(row.sources)
  if (drafts.some((source) => source.status !== 'unset')) return false
  if (row.sourceId !== '') return true
  const defaultObject = typeof rowDef.values.object === 'string' ? rowDef.values.object : ''
  return drafts.some(
    (source) =>
      source.object !== defaultObject ||
      source.step !== '' ||
      source.observedAt !== '' ||
      source.missingReason !== '' ||
      source.windowCompleteness !== '' ||
      Object.values(source.fields).some(
        (field) => field.state !== 'unset' || field.value !== '',
      ),
  )
}
