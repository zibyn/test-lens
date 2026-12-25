import {
  factFieldLabel,
  controlFieldLabel,
  convertEvidenceDraft,
  newObservationDraftRow,
  observationDraftKey,
  sourceNameLabel,
  type EvidenceFieldDraft,
  type EvidencePlanRow,
  type EvidenceSourceDraft,
  type EvidenceTablePlan,
  type EvidenceTableSourceField,
  type FactValue,
  type ObservationDraftRow,
  type ObservationPayload,
} from './evidence-table.ts'
import { parseSampleTable, type ParsedSampleTable } from './suite-samples.ts'

export const OBSERVATION_CASE_TARGET = '@case'
export const OBSERVATION_SAMPLE_TARGET = '@sample'
export const OBSERVATION_REPEAT_TARGET = '@rep'
export const OBSERVATION_SOURCE_TARGET = '@source'
export const OBSERVATION_SOURCE_ID_TARGET = '@source_id'
export const OBSERVATION_STEP_TARGET = '@step'
export const OBSERVATION_OBJECT_TARGET = '@object'
export const OBSERVATION_OBSERVED_AT_TARGET = '@observed_at_ms'
export const OBSERVATION_WINDOW_TARGET = '@window_completeness'
export const OBSERVATION_STATUS_TARGET = '@status'
export const OBSERVATION_MISSING_FIELDS_TARGET = '@missing_fact_fields'
export const OBSERVATION_MISSING_REASON_TARGET = '@missing_reason'
export const OBSERVATION_IGNORE_TARGET = '@ignore'

export const MAX_PLANNED_TRIALS = 1000

const META_TARGETS = new Set([
  OBSERVATION_CASE_TARGET,
  OBSERVATION_SAMPLE_TARGET,
  OBSERVATION_REPEAT_TARGET,
  OBSERVATION_SOURCE_TARGET,
  OBSERVATION_SOURCE_ID_TARGET,
  OBSERVATION_STEP_TARGET,
  OBSERVATION_OBJECT_TARGET,
  OBSERVATION_OBSERVED_AT_TARGET,
  OBSERVATION_WINDOW_TARGET,
  OBSERVATION_STATUS_TARGET,
  OBSERVATION_MISSING_FIELDS_TARGET,
  OBSERVATION_MISSING_REASON_TARGET,
])

export type ObservationColumnTarget = string

export type ObservationColumnRole =
  | 'case'
  | 'sample'
  | 'repeat'
  | 'source'
  | 'sourceId'
  | 'step'
  | 'object'
  | 'observedAt'
  | 'window'
  | 'status'
  | 'missingFields'
  | 'missingReason'
  | 'field'
  | 'ignored'
  | 'unmapped'

export interface ObservationImportIssue {
  row?: number
  column?: number
  header?: string
  caseId?: string
  rowId?: string
  rep?: number
  source?: string
  field?: string
  message: string
}

export interface ObservationImportMappingColumn {
  column: number
  header: string
  target: ObservationColumnTarget
  role: ObservationColumnRole
  sourceName?: string
  fieldName?: string
  fieldType?: EvidenceTableSourceField['type']
}

export interface ObservationImportConstants {
  caseId: string | null
  rowId: string | null
  rep: number | null
  source: string | null
}

export interface ObservationImportEntry {
  row: number
  caseId: string
  rowId: string
  rep: number
  source: string
  sourceId: string
  status: 'recorded' | 'partial_missing' | 'missing' | 'attachment_missing'
  object: string
  step: number
  observedAt: number
  windowCompleteness: '' | 'complete' | 'incomplete' | 'unknown'
  facts: Record<string, string>
  missingFields: string[]
  missingReason: string
}

export interface ObservationImportPreview {
  delimiter: 'tab' | 'comma'
  headers: string[]
  targets: ObservationColumnTarget[]
  columns: ObservationImportMappingColumn[]
  constants: ObservationImportConstants
  entries: ObservationImportEntry[]
  observations: ObservationPayload[]
  issues: ObservationImportIssue[]
  canCommit: boolean
  planCount: number
  preview: {
    planned: number
    submitted: number
    omitted: number
    missingEntries: number
    missingFields: number
    invalidRows: number
  }
}

export interface ObservationImportApplyResult {
  preview: ObservationImportPreview
  applied: boolean
  rows: Record<string, ObservationDraftRow>
  conflicts: string[]
  overwritten: string[]
  notice: string | null
}

interface ResolvedMapping {
  columns: ObservationImportMappingColumn[]
  targets: ObservationColumnTarget[]
  issues: ObservationImportIssue[]
  constants: ObservationImportConstants
  columnByTarget: Map<string, number>
  fieldDefinitions: Array<{
    sourceName: string
    fieldName: string
    fieldType: string
  }>
}

function headerKey(header: string): string {
  return header.trim().toLowerCase()
}

const AMBIGUOUS_META_HEADERS = new Set([
  'case',
  'sample',
  'row',
  'rep',
  'source',
  'step',
  'object',
  'status',
  'window',
])

function metaTargetForHeader(header: string): ObservationColumnTarget {
  const key = headerKey(header)
  const compact = key.replace(/\s+/g, '')
  if (
    ['用例', '用例编号', '用例id', 'case', 'case_id', 'caseid'].includes(compact)
  ) {
    return OBSERVATION_CASE_TARGET
  }
  if (
    [
      '样例',
      '样例编号',
      '样例id',
      'sample',
      'sample_id',
      'sampleid',
      'row',
      'row_id',
      'rowid',
    ].includes(compact)
  ) {
    return OBSERVATION_SAMPLE_TARGET
  }
  if (['重复', '重复序号', '重复次数', 'rep'].includes(compact)) {
    return OBSERVATION_REPEAT_TARGET
  }
  if (['来源', '事实来源', 'source'].includes(compact)) {
    return OBSERVATION_SOURCE_TARGET
  }
  if (['来源编号', 'source_id', 'sourceid'].includes(compact)) {
    return OBSERVATION_SOURCE_ID_TARGET
  }
  if (['步骤', 'step'].includes(compact)) {
    return OBSERVATION_STEP_TARGET
  }
  if (['证据对象', '业务对象', 'object'].includes(compact)) {
    return OBSERVATION_OBJECT_TARGET
  }
  if (
    ['观察时间', 'observed_at', 'observed_at_ms', 'observedat', 'observedatms'].includes(
      compact,
    )
  ) {
    return OBSERVATION_OBSERVED_AT_TARGET
  }
  if (['观察窗口', 'window', 'window_completeness', 'windowcompleteness'].includes(compact)) {
    return OBSERVATION_WINDOW_TARGET
  }
  if (['状态', '记录状态', 'status'].includes(compact)) {
    return OBSERVATION_STATUS_TARGET
  }
  if (
    [
      '缺失字段',
      '缺失事实字段',
      'missing_fields',
      'missing_fact_fields',
      'missingfields',
      'missingfactfields',
    ].includes(compact)
  ) {
    return OBSERVATION_MISSING_FIELDS_TARGET
  }
  if (['缺证原因', '缺失原因', 'missing_reason', 'missingreason'].includes(compact)) {
    return OBSERVATION_MISSING_REASON_TARGET
  }
  return ''
}

function caseSourceDefs(plan: EvidenceTablePlan): Array<{
  sourceName: string
  fields: EvidenceTableSourceField[]
}> {
  const byName = new Map<string, Map<string, EvidenceTableSourceField>>()
  for (const testCase of plan.cases) {
    for (const source of testCase.sources) {
      const fields = byName.get(source.name) ?? new Map<string, EvidenceTableSourceField>()
      for (const field of source.fields) {
        if (!fields.has(field.name)) fields.set(field.name, field)
      }
      byName.set(source.name, fields)
    }
  }
  return [...byName.entries()].map(([sourceName, fields]) => ({
    sourceName,
    fields: [...fields.values()],
  }))
}

function fieldTargets(plan: EvidenceTablePlan): Map<string, string> {
  const targets = new Map<string, string>()
  for (const source of caseSourceDefs(plan)) {
    for (const field of source.fields) {
      targets.set(`${source.sourceName}.${field.name}`, field.type)
    }
  }
  return targets
}

export function suggestObservationMapping(
  plan: EvidenceTablePlan,
  headers: string[],
): ObservationColumnTarget[] {
  const fields = fieldTargets(plan)
  const fieldNames = new Map<string, string[]>()
  const labelNames = new Map<string, Set<string>>()
  for (const target of fields.keys()) {
    const dot = target.indexOf('.')
    const sourceName = target.slice(0, dot)
    const fieldName = target.slice(dot + 1)
    fieldNames.set(fieldName, [...(fieldNames.get(fieldName) ?? []), target])
    for (const label of [
      controlFieldLabel(sourceName, fieldName),
      factFieldLabel(fieldName),
      `${sourceNameLabel(sourceName)}${factFieldLabel(fieldName)}`,
    ]) {
      const targets = labelNames.get(label) ?? new Set<string>()
      targets.add(target)
      labelNames.set(label, targets)
    }
  }
  return headers.map((rawHeader) => {
    const header = rawHeader.trim()
    if (header === '') return ''
    const meta = metaTargetForHeader(header)
    if (meta !== '' && !AMBIGUOUS_META_HEADERS.has(headerKey(header))) return meta
    if (fields.has(header)) return header
    const byFieldName = fieldNames.get(header)
    if (byFieldName?.length === 1) return byFieldName[0]
    const byLabel = labelNames.get(header)
    if (byLabel?.size === 1) return [...byLabel][0]
    if (meta !== '') return meta
    return ''
  })
}

function uniqueValue<T>(values: T[]): T | null {
  return values.length === 1 ? values[0] : null
}

function planConstants(plan: EvidenceTablePlan): ObservationImportConstants {
  const rows = plan.rows
  const caseById = new Map(plan.cases.map((testCase) => [testCase.id, testCase]))
  const refs = rows.map((row) => ({
    caseId: row.caseId,
    rowId: row.rowId,
    rep: row.rep,
    sources: caseById.get(row.caseId)?.sources ?? [],
  }))
  const caseId = uniqueValue([...new Set(refs.map((ref) => ref.caseId))])
  const rowIds = uniqueValue([...new Set(refs.map((ref) => `${ref.caseId}/${ref.rowId}`))])
  const rep = uniqueValue([...new Set(refs.map((ref) => ref.rep))])
  const sourceNames = [...new Set(refs.flatMap((ref) => ref.sources.map((source) => source.name)))]
  const source = sourceNames.length === 1 && refs.every((ref) => ref.sources.length === 1)
    ? sourceNames[0]
    : null
  return {
    caseId,
    rowId: rowIds === null ? null : rowIds.slice(rowIds.indexOf('/') + 1),
    rep,
    source,
  }
}

function splitFieldList(raw: string): string[] {
  return raw
    .trim()
    .split(/[,，;；\s]+/)
    .map((item) => item.trim())
    .filter((item) => item !== '')
}

function parseWindowValue(
  raw: string,
): { ok: true; value: '' | 'complete' | 'incomplete' | 'unknown' } | { ok: false } {
  const text = raw.trim()
  if (text === '') return { ok: true, value: '' }
  if (text === 'complete' || text === '完整') return { ok: true, value: 'complete' }
  if (text === 'incomplete' || text === '未完整') return { ok: true, value: 'incomplete' }
  if (text === 'unknown' || text === '未核实') return { ok: true, value: 'unknown' }
  return { ok: false }
}

type SourceStatusValue = 'unset' | 'recorded' | 'missing' | 'attachment_missing'

function parseStatusValue(raw: string): SourceStatusValue | null {
  const text = raw.trim()
  if (text === '') return null
  if (text === 'unset' || text === '未采集' || text === '未记录') return 'unset'
  if (text === 'recorded' || text === '已采集' || text === '已记录') return 'recorded'
  if (text === 'missing' || text === '缺证' || text === '缺失') return 'missing'
  if (text === 'attachment_missing' || text === '附件缺失' || text === '缺少附件') {
    return 'attachment_missing'
  }
  return null
}

interface FieldTargetInfo {
  sourceName: string
  fieldName: string
  fieldType?: string
}

function parseFieldTarget(
  target: string,
  knownFields: Map<string, string>,
): FieldTargetInfo | null {
  if (META_TARGETS.has(target) || target === OBSERVATION_IGNORE_TARGET) return null
  if (!knownFields.has(target)) return null
  const dot = target.indexOf('.')
  if (dot <= 0 || dot === target.length - 1) return null
  return {
    sourceName: target.slice(0, dot),
    fieldName: target.slice(dot + 1),
    fieldType: knownFields.get(target),
  }
}

function resolveMapping(
  plan: EvidenceTablePlan,
  parsed: ParsedSampleTable,
  mapping?: ObservationColumnTarget[],
): ResolvedMapping {
  const knownFields = fieldTargets(plan)
  const constants = planConstants(plan)
  const targets = mapping
    ? parsed.headers.map((_, index) => mapping[index] ?? '')
    : suggestObservationMapping(plan, parsed.headers)
  const issues: ObservationImportIssue[] = []
  const columns: ObservationImportMappingColumn[] = parsed.headers.map(
    (header, index) => {
      const column = index + 1
      const target = targets[index] ?? ''
      if (target === OBSERVATION_IGNORE_TARGET) {
        return { column, header, target, role: 'ignored' }
      }
      if (target === '') {
        return { column, header, target, role: 'unmapped' }
      }
      const fieldInfo = parseFieldTarget(target, knownFields)
      if (fieldInfo) {
        return {
          column,
          header,
          target,
          role: 'field',
          sourceName: fieldInfo.sourceName,
          fieldName: fieldInfo.fieldName,
          fieldType: fieldInfo.fieldType as EvidenceTableSourceField['type'],
        }
      }
      const metaRoles: Record<string, ObservationColumnRole> = {
        [OBSERVATION_CASE_TARGET]: 'case',
        [OBSERVATION_SAMPLE_TARGET]: 'sample',
        [OBSERVATION_REPEAT_TARGET]: 'repeat',
        [OBSERVATION_SOURCE_TARGET]: 'source',
        [OBSERVATION_SOURCE_ID_TARGET]: 'sourceId',
        [OBSERVATION_STEP_TARGET]: 'step',
        [OBSERVATION_OBJECT_TARGET]: 'object',
        [OBSERVATION_OBSERVED_AT_TARGET]: 'observedAt',
        [OBSERVATION_WINDOW_TARGET]: 'window',
        [OBSERVATION_STATUS_TARGET]: 'status',
        [OBSERVATION_MISSING_FIELDS_TARGET]: 'missingFields',
        [OBSERVATION_MISSING_REASON_TARGET]: 'missingReason',
      }
      const role = metaRoles[target]
      if (role) return { column, header, target, role }
      return { column, header, target, role: 'unmapped' }
    },
  )

  const targetUsage = new Map<string, number[]>()
  columns.forEach((column) => {
    if (column.role === 'ignored' || column.role === 'unmapped') return
    const list = targetUsage.get(column.target) ?? []
    list.push(column.column)
    targetUsage.set(column.target, list)
  })
  for (const [target, indices] of targetUsage) {
    if (indices.length < 2) continue
    const label = metaTargetLabel(target, columns)
    for (const columnNumber of indices) {
      const others = indices.filter((item) => item !== columnNumber)
      const column = columns[columnNumber - 1]
      issues.push({
        column: columnNumber,
        header: column?.header ?? '',
        message: `第 ${columnNumber} 列「${column?.header ?? ''}」与第 ${others.join('、')} 列都映射到${label}，请重新映射或忽略其中一列`,
      })
    }
  }

  for (const column of columns) {
    if (column.role !== 'unmapped') continue
    if (column.header.trim() === '') {
      issues.push({
        column: column.column,
        header: column.header,
        message: `第 ${column.column} 列表头为空，请填写表头后重新导入`,
      })
    } else if (column.target !== '') {
      issues.push({
        column: column.column,
        header: column.header,
        message: `第 ${column.column} 列「${column.header}」的映射目标不存在：${column.target}`,
      })
    } else {
      issues.push({
        column: column.column,
        header: column.header,
        message: `第 ${column.column} 列「${column.header}」未匹配已有字段，请重新映射或忽略`,
      })
    }
  }

  if (parsed.headers.length === 0) {
    issues.push({ message: '没有可导入的表头' })
  } else if (parsed.rows.length === 0) {
    issues.push({ message: '表格只有表头，没有观测行' })
  }

  const columnByTarget = new Map<string, number>()
  for (const column of columns) {
    if (column.role === 'ignored' || column.role === 'unmapped') continue
    if (!columnByTarget.has(column.target)) {
      columnByTarget.set(column.target, column.column)
    }
  }
  if (parsed.rows.length > 0) {
    const required: Array<[string, string, boolean]> = [
      [OBSERVATION_CASE_TARGET, '用例', constants.caseId === null],
      [OBSERVATION_SAMPLE_TARGET, '样例', constants.rowId === null],
      [OBSERVATION_REPEAT_TARGET, '重复序号', constants.rep === null],
      [OBSERVATION_SOURCE_TARGET, '来源', constants.source === null],
      [OBSERVATION_STEP_TARGET, '步骤', true],
      [OBSERVATION_OBSERVED_AT_TARGET, '观察时间', true],
    ]
    for (const [target, label, requiredIfAbsent] of required) {
      if (!requiredIfAbsent) continue
      if (!columnByTarget.has(target)) {
        issues.push({ message: `缺少列映射：${label}（${target}）没有对应的表格列` })
      }
    }
    if (
      !columnByTarget.has(OBSERVATION_OBJECT_TARGET) &&
      plan.rows.some(
        (row) => typeof row.values.object !== 'string' || row.values.object.trim() === '',
      )
    ) {
      issues.push({
        message: `缺少列映射：证据对象（${OBSERVATION_OBJECT_TARGET}）没有对应的表格列`,
      })
    }
  }

  const fieldDefinitions: ResolvedMapping['fieldDefinitions'] = []
  for (const [target, fieldType] of knownFields) {
    const dot = target.indexOf('.')
    fieldDefinitions.push({
      sourceName: target.slice(0, dot),
      fieldName: target.slice(dot + 1),
      fieldType,
    })
  }

  return { columns, targets, issues, constants, columnByTarget, fieldDefinitions }
}

function metaTargetLabel(
  target: string,
  columns: ObservationImportMappingColumn[],
): string {
  switch (target) {
    case OBSERVATION_CASE_TARGET:
      return '用例'
    case OBSERVATION_SAMPLE_TARGET:
      return '样例'
    case OBSERVATION_REPEAT_TARGET:
      return '重复序号'
    case OBSERVATION_SOURCE_TARGET:
      return '来源'
    case OBSERVATION_SOURCE_ID_TARGET:
      return '来源编号'
    case OBSERVATION_STEP_TARGET:
      return '步骤'
    case OBSERVATION_OBJECT_TARGET:
      return '证据对象'
    case OBSERVATION_OBSERVED_AT_TARGET:
      return '观察时间'
    case OBSERVATION_WINDOW_TARGET:
      return '观察窗口'
    case OBSERVATION_STATUS_TARGET:
      return '状态'
    case OBSERVATION_MISSING_FIELDS_TARGET:
      return '缺失字段'
    case OBSERVATION_MISSING_REASON_TARGET:
      return '缺证原因'
    default: {
      const fieldColumn = columns.find((column) => column.target === target)
      if (fieldColumn?.sourceName && fieldColumn.fieldName) {
        return `${sourceNameLabel(fieldColumn.sourceName)}.${fieldColumn.fieldName}`
      }
      return target
    }
  }
}

function cellAt(row: { cells: string[] }, column: number | undefined): string {
  if (column === undefined) return ''
  return row.cells[column - 1] ?? ''
}

function nonEmptyCell(raw: string): boolean {
  return raw.trim() !== ''
}

function resolveSourceName(
  caseSources: EvidenceTablePlan['cases'][number]['sources'],
  raw: string,
): string | null {
  const trimmed = raw.trim()
  if (trimmed === '') return null
  const exact = caseSources.find((source) => source.name === trimmed)
  if (exact) return exact.name
  const byLabel = caseSources.filter(
    (source) =>
      sourceNameLabel(source.name) === trimmed || sourceNameLabel(source.name) === raw.trim(),
  )
  return byLabel.length === 1 ? byLabel[0].name : null
}

interface InternalBuild {
  preview: ObservationImportPreview
  drafts: ObservationDraftRow[]
}

function buildObservationImport(
  plan: EvidenceTablePlan,
  table: ParsedSampleTable | string,
  mapping?: ObservationColumnTarget[],
): InternalBuild {
  const parsed = typeof table === 'string' ? parseSampleTable(table) : table
  const resolved = resolveMapping(plan, parsed, mapping)
  const issues: ObservationImportIssue[] = [...parsed.issues, ...resolved.issues]
  const invalidRows = new Set<number>()
  const planRowByKey = new Map(
    plan.rows.map((row) => [`${row.caseId}/${row.rowId}/${row.rep}`, row]),
  )
  const caseById = new Map(plan.cases.map((testCase) => [testCase.id, testCase]))
  const planRowsByCase = new Map<string, Set<string>>()
  for (const row of plan.rows) {
    const set = planRowsByCase.get(row.caseId) ?? new Set<string>()
    set.add(row.rowId)
    planRowsByCase.set(row.caseId, set)
  }
  const columnOf = (target: string) => resolved.columnByTarget.get(target)
  const sourceColumn = columnOf(OBSERVATION_SOURCE_TARGET)
  const caseColumn = columnOf(OBSERVATION_CASE_TARGET)
  const sampleColumn = columnOf(OBSERVATION_SAMPLE_TARGET)
  const repColumn = columnOf(OBSERVATION_REPEAT_TARGET)
  const sourceIdColumn = columnOf(OBSERVATION_SOURCE_ID_TARGET)
  const stepColumn = columnOf(OBSERVATION_STEP_TARGET)
  const objectColumn = columnOf(OBSERVATION_OBJECT_TARGET)
  const observedColumn = columnOf(OBSERVATION_OBSERVED_AT_TARGET)
  const windowColumn = columnOf(OBSERVATION_WINDOW_TARGET)
  const statusColumn = columnOf(OBSERVATION_STATUS_TARGET)
  const missingFieldsColumn = columnOf(OBSERVATION_MISSING_FIELDS_TARGET)
  const missingReasonColumn = columnOf(OBSERVATION_MISSING_REASON_TARGET)

  const draftByKey = new Map<string, ObservationDraftRow>()
  const rowInfoByKeySource = new Map<string, { row: number }>()
  const rowInfoByKey = new Map<string, { row: number }>()
  const seenSourceRows = new Map<string, number>()
  const entries: ObservationImportEntry[] = []

  function headerAt(column: number | undefined): string | undefined {
    return column === undefined ? undefined : parsed.headers[column - 1]
  }

  for (const parsedRow of parsed.rows) {
    const localIssues: ObservationImportIssue[] = []
    const rowNumber = parsedRow.row
    const firstColumn = parsed.headers.length > 0 ? 1 : undefined
    const addIssue = (
      column: number | undefined,
      message: string,
      extra: Partial<ObservationImportIssue> = {},
    ) => {
      localIssues.push({
        row: rowNumber,
        ...(column === undefined ? {} : { column, header: headerAt(column) }),
        message,
        ...extra,
      })
    }

    if (parsedRow.cells.length !== parsed.headers.length) {
      if (parsedRow.cells.length > parsed.headers.length) {
        const columnNumber = parsed.headers.length + 1
        addIssue(
          columnNumber,
          `第 ${rowNumber} 行有 ${parsedRow.cells.length} 列，多于表头的 ${parsed.headers.length} 列`,
        )
      } else if (parsed.headers.length > 0) {
        addIssue(
          parsedRow.cells.length + 1,
          `第 ${rowNumber} 行只有 ${parsedRow.cells.length} 列，少于表头的 ${parsed.headers.length} 列`,
        )
      }
    }

    const caseId =
      caseColumn !== undefined
        ? cellAt(parsedRow, caseColumn).trim()
        : (resolved.constants.caseId ?? '')
    if (caseColumn !== undefined && caseId === '') {
      addIssue(caseColumn, `第 ${rowNumber} 行第 ${caseColumn} 列「${headerAt(caseColumn)}」的用例不能为空`)
    } else if (caseId !== '' && !planRowsByCase.has(caseId)) {
      addIssue(
        caseColumn ?? firstColumn,
        `计划外记录：第 ${rowNumber} 行用例「${caseId}」不在当前选择范围内`,
      )
    }

    const rowId =
      sampleColumn !== undefined
        ? cellAt(parsedRow, sampleColumn).trim()
        : (resolved.constants.rowId ?? '')
    if (sampleColumn !== undefined && rowId === '') {
      addIssue(
        sampleColumn,
        `第 ${rowNumber} 行第 ${sampleColumn} 列「${headerAt(sampleColumn)}」的样例不能为空`,
      )
    } else if (rowId !== '' && caseId !== '' && !planRowsByCase.get(caseId)?.has(rowId)) {
      addIssue(
        sampleColumn ?? firstColumn,
        `计划外记录：第 ${rowNumber} 行样例「${rowId}」不在用例「${caseId}」的当前选择范围内`,
      )
    }

    const repText =
      repColumn !== undefined ? cellAt(parsedRow, repColumn).trim() : ''
    let rep: number | null = null
    if (repColumn !== undefined) {
      if (repText === '') {
        addIssue(
          repColumn,
          `第 ${rowNumber} 行第 ${repColumn} 列「${headerAt(repColumn)}」的重复序号不能为空`,
        )
      } else if (!/^\d+$/.test(repText) || Number(repText) < 1 || Number(repText) > 10) {
        addIssue(
          repColumn,
          `第 ${rowNumber} 行第 ${repColumn} 列「${headerAt(repColumn)}」的重复序号应为 1 到 10 的整数，当前为「${repText}」`,
        )
      } else {
        rep = Number(repText)
      }
    } else if (resolved.constants.rep !== null) {
      rep = resolved.constants.rep
    }

    let planRow: EvidencePlanRow | null = null
    if (
      caseId !== '' &&
      rowId !== '' &&
      rep !== null &&
      planRowsByCase.get(caseId)?.has(rowId)
    ) {
      const key = `${caseId}/${rowId}/${rep}`
      planRow = planRowByKey.get(key) ?? null
      if (!planRow) {
        addIssue(
          repColumn ?? firstColumn,
          `计划外记录：第 ${rowNumber} 行用例 ${caseId} 样例 ${rowId} 第 ${rep} 次不在当前选择范围内`,
        )
      }
    }

    const rawSource =
      sourceColumn !== undefined
        ? cellAt(parsedRow, sourceColumn)
        : (resolved.constants.source ?? '')
    const caseDef = caseId === '' ? undefined : caseById.get(caseId)
    const caseSources = caseDef?.sources ?? []
    let sourceName = resolveSourceName(caseSources, rawSource)
    if (sourceColumn !== undefined && rawSource.trim() === '') {
      addIssue(
        sourceColumn,
        `第 ${rowNumber} 行第 ${sourceColumn} 列「${headerAt(sourceColumn)}」的来源不能为空`,
      )
    } else if (
      sourceColumn !== undefined &&
      sourceName === null &&
      caseSources.length > 0
    ) {
      addIssue(
        sourceColumn,
        `第 ${rowNumber} 行来源「${rawSource.trim()}」不在用例「${caseId}」声明的来源中（可用：${caseSources
          .map((source) => source.name)
          .join('、')}）`,
      )
    }

    const key =
      caseId !== '' && rowId !== '' && rep !== null ? `${caseId}/${rowId}/${rep}` : ''
    if (key !== '' && planRow && sourceName !== null) {
      const sourceKey = `${key}\0${sourceName}`
      const previousRow = seenSourceRows.get(sourceKey)
      if (previousRow !== undefined) {
        addIssue(
          sourceColumn ?? firstColumn,
          `重复来源：第 ${rowNumber} 行${sourceColumn ? `第 ${sourceColumn} 列「${headerAt(sourceColumn)}」` : ''}的来源「${sourceName}」与第 ${previousRow} 行重复，同一观测的每个来源只能有一条记录`,
          { caseId, rowId, rep: rep ?? undefined, source: sourceName },
        )
      } else {
        seenSourceRows.set(sourceKey, rowNumber)
      }
    }

    const sourceDef =
      sourceName === null
        ? undefined
        : planRow?.sources.find((source) => source.name === sourceName)

    let step: number | null = null
    if (stepColumn !== undefined) {
      const text = cellAt(parsedRow, stepColumn).trim()
      if (text === '') {
        addIssue(stepColumn, `第 ${rowNumber} 行第 ${stepColumn} 列「${headerAt(stepColumn)}」请填写步骤`)
      } else if (!/^\d+$/.test(text) || Number(text) > 100_000) {
        addIssue(
          stepColumn,
          `第 ${rowNumber} 行第 ${stepColumn} 列「${headerAt(stepColumn)}」的步骤必须是 0 到 100000 之间的整数`,
        )
      } else {
        step = Number(text)
      }
    }

    let observedAt: number | null = null
    if (observedColumn !== undefined) {
      const text = cellAt(parsedRow, observedColumn).trim()
      if (text === '') {
        addIssue(
          observedColumn,
          `第 ${rowNumber} 行第 ${observedColumn} 列「${headerAt(observedColumn)}」请填写观察时间（毫秒时间戳）`,
        )
      } else if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) {
        addIssue(
          observedColumn,
          `第 ${rowNumber} 行第 ${observedColumn} 列「${headerAt(observedColumn)}」的观察时间必须是毫秒时间戳整数`,
        )
      } else {
        observedAt = Number(text)
      }
    }

    let windowValue: '' | 'complete' | 'incomplete' | 'unknown' = ''
    if (windowColumn !== undefined) {
      const parsedWindow = parseWindowValue(cellAt(parsedRow, windowColumn))
      if (!parsedWindow.ok) {
        addIssue(
          windowColumn,
          `第 ${rowNumber} 行第 ${windowColumn} 列「${headerAt(windowColumn)}」的观察窗口只能是完整、未完整或未核实`,
        )
      } else {
        windowValue = parsedWindow.value
      }
    }

    let statusValue: SourceStatusValue | '' = ''
    if (statusColumn !== undefined) {
      const rawStatus = cellAt(parsedRow, statusColumn).trim()
      if (rawStatus !== '') {
        const status = parseStatusValue(rawStatus)
        if (status === null) {
          addIssue(
            statusColumn,
            `第 ${rowNumber} 行第 ${statusColumn} 列「${headerAt(statusColumn)}」的状态只能是已采集、缺证、附件缺失或未采集`,
          )
        } else {
          statusValue = status
        }
      }
    }

    const missingReason =
      missingReasonColumn !== undefined
        ? cellAt(parsedRow, missingReasonColumn).trim()
        : ''
    if (missingReason.length > 500) {
      addIssue(
        missingReasonColumn,
        `第 ${rowNumber} 行第 ${missingReasonColumn} 列「${headerAt(missingReasonColumn)}」的缺证原因不能超过 500 字`,
      )
    }

    const missingFieldsRaw =
      missingFieldsColumn !== undefined
        ? cellAt(parsedRow, missingFieldsColumn)
        : ''
    const declaredMissingFields = splitFieldList(missingFieldsRaw)
    const sourceFieldNames = new Set(sourceDef?.fields.map((field) => field.name) ?? [])
    const seenMissing = new Set<string>()
    for (const fieldName of declaredMissingFields) {
      if (!sourceDef) continue
      if (!sourceFieldNames.has(fieldName)) {
        addIssue(
          missingFieldsColumn,
          `第 ${rowNumber} 行第 ${missingFieldsColumn} 列「${headerAt(missingFieldsColumn)}」的缺失字段「${fieldName}」不在来源「${sourceName ?? ''}」的字段中`,
        )
      } else if (seenMissing.has(fieldName)) {
        addIssue(
          missingFieldsColumn,
          `第 ${rowNumber} 行第 ${missingFieldsColumn} 列「${headerAt(missingFieldsColumn)}」的缺失字段「${fieldName}」重复`,
        )
      }
      seenMissing.add(fieldName)
    }

    const effectiveMissing =
      statusValue === 'missing'
        ? new Set(sourceDef?.fields.map((field) => field.name) ?? [])
        : new Set(
            declaredMissingFields.filter((fieldName) => sourceFieldNames.has(fieldName)),
          )

    const fieldStates: Record<string, EvidenceFieldDraft> = {}
    for (const fieldDef of sourceDef?.fields ?? []) {
      fieldStates[fieldDef.name] = { state: 'unset', value: '' }
    }
    for (const column of resolved.columns) {
      if (column.role !== 'field') continue
      const raw = cellAt(parsedRow, column.column)
      if (sourceName === null || column.sourceName !== sourceName) {
        if (nonEmptyCell(raw) && sourceName !== null) {
          addIssue(
            column.column,
            `错误配对：第 ${rowNumber} 行第 ${column.column} 列「${column.header}」属于来源 ${column.sourceName}，与第 ${sourceColumn ? `${sourceColumn} 列` : ''}来源 ${sourceName} 不匹配`,
            { caseId, rowId, rep: rep ?? undefined, source: sourceName, field: column.fieldName },
          )
        }
        continue
      }
      const fieldName = column.fieldName ?? ''
      const fieldDef = sourceDef?.fields.find((field) => field.name === fieldName)
      if (!fieldDef) {
        if (sourceDef && nonEmptyCell(raw)) {
          addIssue(
            column.column,
            `错误配对：第 ${rowNumber} 行第 ${column.column} 列「${column.header}」的字段 ${fieldName} 不在用例「${caseId}」来源 ${sourceName} 的字段中，不能写入该来源`,
            { caseId, rowId, rep: rep ?? undefined, source: sourceName, field: fieldName },
          )
        }
        continue
      }
      const hasValue = fieldDef.type === 'str' ? raw !== '' : raw.trim() !== ''
      if (effectiveMissing.has(fieldName)) {
        if (hasValue) {
          addIssue(
            column.column,
            `第 ${rowNumber} 行第 ${column.column} 列「${column.header}」的字段 ${fieldName} 同时给出值「${raw}」又声明缺失，请删除值或从缺失字段中移除`,
            { caseId, rowId, rep: rep ?? undefined, source: sourceName, field: fieldName },
          )
        } else {
          fieldStates[fieldName] = { state: 'missing', value: '' }
        }
      } else if (hasValue) {
        if (statusValue === 'unset') {
          addIssue(
            column.column,
            `第 ${rowNumber} 行第 ${column.column} 列「${column.header}」已标记未采集，但字段 ${fieldName} 填写了值`,
            { caseId, rowId, rep: rep ?? undefined, source: sourceName, field: fieldName },
          )
        } else {
          const value = fieldDef.type === 'str' ? raw : raw.trim()
          fieldStates[fieldName] = { state: 'recorded', value }
        }
      }
    }
    if (statusValue === 'missing') {
      for (const fieldDef of sourceDef?.fields ?? []) {
        if (!fieldStates[fieldDef.name] || fieldStates[fieldDef.name].state === 'unset') {
          fieldStates[fieldDef.name] = { state: 'missing', value: '' }
        }
      }
    }
    if (statusValue === 'attachment_missing' && declaredMissingFields.length > 0) {
      addIssue(
        missingFieldsColumn ?? sourceColumn ?? firstColumn,
        `第 ${rowNumber} 行${missingFieldsColumn ? `第 ${missingFieldsColumn} 列「${headerAt(missingFieldsColumn)}」` : ''}声明附件缺失时不能同时声明事实字段缺失`,
        { caseId, rowId, rep: rep ?? undefined, source: sourceName ?? undefined },
      )
    }

    const recordedFieldCount = Object.values(fieldStates).filter(
      (field) => field.state === 'recorded',
    ).length
    const missingCount = Object.values(fieldStates).filter(
      (field) => field.state === 'missing',
    ).length
    if (statusValue === 'unset') {
      if (recordedFieldCount > 0 || declaredMissingFields.length > 0 || missingReason !== '') {
        addIssue(
          statusColumn ?? sourceColumn ?? firstColumn,
          `第 ${rowNumber} 行已标记未采集，不能同时填写事实、缺失字段或缺证原因`,
          { caseId, rowId, rep: rep ?? undefined, source: sourceName ?? undefined },
        )
      }
    } else if (
      sourceDef &&
      recordedFieldCount === 0 &&
      missingCount === 0 &&
      statusValue !== 'attachment_missing'
    ) {
      const location = statusValue === 'recorded'
        ? (statusColumn ?? sourceColumn ?? firstColumn)
        : (sourceColumn ?? statusColumn ?? firstColumn)
      addIssue(
        location,
        statusValue === 'recorded'
          ? `第 ${rowNumber} 行已标记已采集，但没有填写任何事实字段；未取得记录请标记缺证`
          : `第 ${rowNumber} 行没有观测事实或缺失声明；无观测请省略该行或标记未采集`,
        { caseId, rowId, rep: rep ?? undefined, source: sourceName ?? undefined },
      )
    }

    let objectValue = ''
    if (objectColumn !== undefined) {
      objectValue = cellAt(parsedRow, objectColumn)
      if (objectValue.trim() === '') {
        addIssue(
          objectColumn,
          `第 ${rowNumber} 行第 ${objectColumn} 列「${headerAt(objectColumn)}」请填写证据对象`,
          { caseId, rowId, rep: rep ?? undefined, source: sourceName ?? undefined },
        )
      }
    } else if (typeof planRow?.values.object === 'string' && planRow.values.object.trim() !== '') {
      objectValue = planRow.values.object
    } else if (planRow && objectColumn === undefined) {
      addIssue(
        sourceColumn ?? firstColumn,
        `第 ${rowNumber} 行缺少证据对象：样例未定义业务对象，请映射证据对象列`,
        { caseId, rowId, rep: rep ?? undefined, source: sourceName ?? undefined },
      )
    }

    if (localIssues.length > 0) {
      issues.push(...localIssues)
      invalidRows.add(rowNumber)
      continue
    }
    if (
      statusValue === 'unset' ||
      !planRow ||
      sourceDef === undefined ||
      sourceName === null ||
      step === null ||
      observedAt === null
    ) {
      continue
    }

    const existingDraft = draftByKey.get(key)
    const sourceId =
      sourceIdColumn !== undefined ? cellAt(parsedRow, sourceIdColumn).trim() : ''
    if (
      existingDraft &&
      sourceId !== '' &&
      existingDraft.sourceId !== '' &&
      existingDraft.sourceId !== sourceId
    ) {
      addIssue(
        sourceIdColumn ?? sourceColumn ?? firstColumn,
        `第 ${rowNumber} 行第 ${sourceIdColumn ?? firstColumn} 列「${headerAt(sourceIdColumn)}」的来源编号「${sourceId}」与同一观测其他行的「${existingDraft.sourceId}」不一致`,
        { caseId, rowId, rep: rep ?? undefined },
      )
      issues.push(...localIssues)
      invalidRows.add(rowNumber)
      continue
    }

    const draft = existingDraft ?? newObservationDraftRow(planRow)
    if (sourceId !== '') draft.sourceId = sourceId
    const sourceDraft: EvidenceSourceDraft = {
      status: 'recorded',
      fields: fieldStates,
      step: String(step),
      object: objectValue,
      observedAt: String(observedAt),
      missingReason,
      windowCompleteness: windowValue,
    }
    const factCount = Object.values(fieldStates).filter(
      (field) => field.state === 'recorded',
    ).length
    const missingFieldsList = sourceDef.fields
      .map((field) => field.name)
      .filter((field) => fieldStates[field]?.state === 'missing')
    if (statusValue === 'attachment_missing') {
      sourceDraft.status = 'attachment_missing'
    } else if (missingFieldsList.length > 0) {
      sourceDraft.status =
        factCount === 0 && missingFieldsList.length === sourceDef.fields.length
          ? 'missing'
          : 'recorded'
    } else {
      sourceDraft.status = 'recorded'
    }
    draft.sources[sourceName] = sourceDraft
    draftByKey.set(key, draft)
    rowInfoByKeySource.set(`${key}\0${sourceName}`, { row: rowNumber })
    if (!rowInfoByKey.has(key)) rowInfoByKey.set(key, { row: rowNumber })

    const rawFacts: Record<string, string> = {}
    for (const fieldDef of sourceDef.fields) {
      const state = fieldStates[fieldDef.name]
      if (state?.state === 'recorded') rawFacts[fieldDef.name] = state.value
    }
    entries.push({
      row: rowNumber,
      caseId,
      rowId,
      rep: rep ?? 0,
      source: sourceName,
      sourceId: draft.sourceId,
      status:
        sourceDraft.status === 'attachment_missing'
          ? 'attachment_missing'
          : missingFieldsList.length > 0
            ? factCount > 0
              ? 'partial_missing'
              : 'missing'
            : 'recorded',
      object: objectValue,
      step,
      observedAt,
      windowCompleteness: windowValue,
      facts: rawFacts,
      missingFields: missingFieldsList,
      missingReason,
    })
  }

  const orderedDrafts: ObservationDraftRow[] = []
  for (const planRow of plan.rows) {
    const key = observationDraftKey(planRow)
    const draft = draftByKey.get(key)
    if (draft) orderedDrafts.push(draft)
  }
  const conversion = convertEvidenceDraft({ plan, rows: orderedDrafts })

  function metaTargetForIssue(source: string | null, field: string): string {
    if (field === 'source_id' || field === 'rep') return OBSERVATION_SOURCE_ID_TARGET
    if (field === 'step') return OBSERVATION_STEP_TARGET
    if (field === 'object') return OBSERVATION_OBJECT_TARGET
    if (field === 'observed_at_ms') return OBSERVATION_OBSERVED_AT_TARGET
    if (field === 'window_completeness') return OBSERVATION_WINDOW_TARGET
    if (field === 'missing_reason') return OBSERVATION_MISSING_REASON_TARGET
    if (field === 'missing_fact_fields' || field === 'missing_target') {
      return OBSERVATION_MISSING_FIELDS_TARGET
    }
    if (source !== null) return `${source}.${field}`
    return OBSERVATION_SOURCE_TARGET
  }

  for (const issue of conversion.issues) {
    const key = `${issue.caseId}/${issue.rowId}/${issue.rep}`
    const sourceInfo =
      issue.source !== null
        ? rowInfoByKeySource.get(`${key}\0${issue.source}`)
        : undefined
    const info = sourceInfo ?? rowInfoByKey.get(key)
    let column = columnOf(metaTargetForIssue(issue.source, issue.field))
    if (issue.field === 'rep') column = columnOf(OBSERVATION_REPEAT_TARGET)
    if (issue.field === 'source_id') column = sourceIdColumn
    if (issue.source !== null) {
      const fieldTarget = `${issue.source}.${issue.field}`
      if (resolved.columnByTarget.has(fieldTarget)) {
        column = resolved.columnByTarget.get(fieldTarget)
      }
    }
    const located: ObservationImportIssue = {
      ...(info ? { row: info.row } : {}),
      ...(column === undefined ? {} : { column, header: headerAt(column) }),
      caseId: issue.caseId,
      rowId: issue.rowId,
      rep: issue.rep,
      ...(issue.source === null ? {} : { source: issue.source }),
      field: issue.field,
      message: issue.message,
    }
    issues.push(located)
    if (info) invalidRows.add(info.row)
  }

  if (
    issues.length === 0 &&
    conversion.observations.length === 0 &&
    parsed.rows.length > 0
  ) {
    issues.push({ message: '表格没有可提交的有效观测记录' })
  }
  if (plan.rows.length > MAX_PLANNED_TRIALS) {
    issues.push({
      message: `当前计划共 ${plan.rows.length} 次样例测试，超过 ${MAX_PLANNED_TRIALS.toLocaleString('en-US')} 次上限，请缩小范围后再导入`,
    })
  }
  if (conversion.observations.length > MAX_PLANNED_TRIALS) {
    issues.push({
      message: `本次将提交 ${conversion.observations.length} 条观测，超过 ${MAX_PLANNED_TRIALS.toLocaleString('en-US')} 条上限，请缩小范围后再导入`,
    })
  }

  const missingEntries = conversion.observations.reduce(
    (count, observation) =>
      count +
      observation.evidence.filter((evidence) => evidence.missing_target !== undefined).length,
    0,
  )
  const missingFields = conversion.observations.reduce(
    (count, observation) =>
      count +
      observation.evidence.reduce(
        (inner, evidence) => inner + (evidence.missing_fact_fields?.length ?? 0),
        0,
      ),
    0,
  )
  const planned = plan.rows.length
  const submitted = conversion.observations.length
  const preview: ObservationImportPreview = {
    delimiter: parsed.delimiter,
    headers: parsed.headers,
    targets: resolved.targets,
    columns: resolved.columns,
    constants: resolved.constants,
    entries,
    observations: conversion.observations,
    issues,
    canCommit: issues.length === 0 && submitted > 0 && planned <= MAX_PLANNED_TRIALS,
    planCount: planned,
    preview: {
      planned,
      submitted,
      omitted: Math.max(0, planned - submitted),
      missingEntries,
      missingFields,
      invalidRows: invalidRows.size,
    },
  }
  return { preview, drafts: orderedDrafts }
}

export function previewObservationImport(
  plan: EvidenceTablePlan,
  table: ParsedSampleTable | string,
  mapping?: ObservationColumnTarget[],
): ObservationImportPreview {
  return buildObservationImport(plan, table, mapping).preview
}

function draftIsPristine(
  row: ObservationDraftRow,
  planRow: EvidencePlanRow,
): boolean {
  const initial = newObservationDraftRow(planRow)
  if (row.caseId !== initial.caseId || row.rowId !== initial.rowId || row.rep !== initial.rep) {
    return false
  }
  if (row.sourceId !== '') return false
  for (const source of planRow.sources) {
    const current = row.sources[source.name]
    const base = initial.sources[source.name]
    if (!current || !base) {
      if (current) return false
      continue
    }
    if (current.status !== 'unset') return false
    if (current.step !== '' || current.observedAt !== '' || current.missingReason !== '') {
      return false
    }
    if (current.windowCompleteness !== '') return false
    if (current.object !== base.object) return false
    for (const field of source.fields) {
      const currentField = current.fields[field.name] ?? { state: 'unset', value: '' }
      if (currentField.state !== 'unset' || currentField.value !== '') return false
    }
  }
  return true
}

export function applyObservationImport(input: {
  plan: EvidenceTablePlan
  rows: ObservationDraftRow[]
  table: ParsedSampleTable | string
  mapping?: ObservationColumnTarget[]
  overwrite?: boolean
}): ObservationImportApplyResult {
  const { preview, drafts } = buildObservationImport(input.plan, input.table, input.mapping)
  if (!preview.canCommit) {
    return {
      preview,
      applied: false,
      rows: {},
      conflicts: [],
      overwritten: [],
      notice: null,
    }
  }
  const planRowByKey = new Map(
    input.plan.rows.map((row) => [`${row.caseId}/${row.rowId}/${row.rep}`, row]),
  )
  const existingByKey = new Map(
    input.rows.map((row) => [observationDraftKey(row), row]),
  )
  const output: Record<string, ObservationDraftRow> = {}
  const conflicts: string[] = []
  const overwritten: string[] = []
  const importedKeys = new Set<string>()
  for (const draft of drafts) {
    const key = observationDraftKey(draft)
    importedKeys.add(key)
    const planRow = planRowByKey.get(key)
    const existing = existingByKey.get(key)
    if (!planRow) continue
    const pristine = existing === undefined || draftIsPristine(existing, planRow)
    if (pristine) {
      output[key] = draft
    } else if (input.overwrite) {
      output[key] = draft
      overwritten.push(key)
    } else {
      output[key] = existing
      conflicts.push(key)
    }
  }
  for (const [key, row] of existingByKey) {
    if (!importedKeys.has(key) && planRowByKey.has(key)) output[key] = row
  }
  let notice: string | null = null
  if (conflicts.length > 0) {
    notice = `有 ${conflicts.length} 个计划项已手动填写，已保留未覆盖：${conflicts.join('、')}`
  } else if (overwritten.length > 0) {
    notice = `已覆盖 ${overwritten.length} 个已填写的计划项：${overwritten.join('、')}`
  }
  return {
    preview,
    applied: true,
    rows: output,
    conflicts,
    overwritten,
    notice,
  }
}

export function observationImportIssueText(issue: ObservationImportIssue): string {
  const parts: string[] = []
  if (issue.row !== undefined) parts.push(`第 ${issue.row} 行`)
  if (issue.column !== undefined) parts.push(`第 ${issue.column} 列`)
  const location = parts.join('')
  if (location && !issue.message.includes(location)) {
    return `${location}：${issue.message}`
  }
  return issue.message
}

export type { FactValue }
