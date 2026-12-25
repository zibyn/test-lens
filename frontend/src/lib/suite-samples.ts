import Papa from 'papaparse'
import type { ColumnType, EditorCase, SuiteEditorState } from './suite-editor.ts'
import {
  columnLabel,
  editorStateToDraftContent,
  LOCAL_ID_PATTERN,
} from './suite-editor.ts'

export const MAX_SAMPLES_PER_CASE = 1000
export const MAX_DRAFT_CONTENT_BYTES = 100_000
export const SAMPLE_ID_TARGET = '@id'
export const SAMPLE_IGNORE_TARGET = '@ignore'

export interface SampleImportIssue {
  row?: number
  column?: number
  header?: string
  message: string
}

export interface SampleTableRow {
  row: number
  cells: string[]
}

export interface ParsedSampleTable {
  delimiter: 'tab' | 'comma'
  headers: string[]
  rows: SampleTableRow[]
  issues: SampleImportIssue[]
}

function normalizeTableText(text: string): string {
  const withoutBom = text.startsWith('\uFEFF') ? text.slice(1) : text
  return withoutBom.replace(/\r\n?/g, '\n')
}

function detectDelimiter(text: string): 'tab' | 'comma' {
  let inQuotes = false
  let tabs = 0
  let commas = 0
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '"') {
      if (inQuotes && text[index + 1] === '"') {
        index += 1
      } else {
        inQuotes = !inQuotes
      }
      continue
    }
    if (inQuotes) continue
    if (char === '\n') break
    if (char === '\t') tabs += 1
    else if (char === ',') commas += 1
  }
  return tabs > commas ? 'tab' : 'comma'
}

export function parseSampleTable(text: string): ParsedSampleTable {
  const normalized = normalizeTableText(text)
  const delimiter = detectDelimiter(normalized)
  const parsed = Papa.parse<string[]>(normalized, {
    delimiter: delimiter === 'tab' ? '\t' : ',',
    header: false,
    dynamicTyping: false,
    skipEmptyLines: true,
  })
  const records = parsed.data.map((record) =>
    record.map((cell) => (cell === null || cell === undefined ? '' : String(cell))),
  )
  if (records.length === 0) {
    return { delimiter, headers: [], rows: [], issues: [] }
  }
  const headers = records[0]
  const rows = records.slice(1).map((cells, index) => ({
    row: index + 2,
    cells,
  }))
  const issues = parsed.errors.map((error) => {
    const row = typeof error.row === 'number' ? error.row + 1 : undefined
    return {
      ...(row === undefined ? {} : { row }),
      message: `表格解析失败：${error.message}`,
    }
  })
  return { delimiter, headers, rows, issues }
}

export type SampleColumnTarget = string

export type SampleColumnRole = 'input' | 'expectation'

export type SampleImportColumnRole =
  | SampleColumnRole
  | 'sampleId'
  | 'ignored'
  | 'unmapped'

export function sampleColumnRole(
  caseItem: EditorCase,
  key: string,
): SampleColumnRole {
  const referencedAsExpected = caseItem.checks.some(
    (check) => check.expectedSource === 'row' && check.expectedRowKey === key,
  )
  return referencedAsExpected ? 'expectation' : 'input'
}

function actualOutputHeader(header: string): boolean {
  return /实际|实测|actual|observed|output/i.test(header)
}

function sampleIdHeader(header: string): boolean {
  const normalized = header.trim().toLowerCase()
  return (
    normalized === 'id' ||
    normalized === 'sample_id' ||
    header.trim() === '样例编号' ||
    normalized === '样例id' ||
    normalized === '样例 id'
  )
}

export function suggestSampleMapping(
  caseItem: EditorCase,
  headers: string[],
): SampleColumnTarget[] {
  const labels = caseItem.columns.map((column) => columnLabel(column.key))
  return headers.map((rawHeader) => {
    const header = rawHeader.trim()
    if (header === '') return ''
    const keyMatch = caseItem.columns.find((column) => column.key === header)
    let target: SampleColumnTarget = ''
    if (keyMatch) {
      target = keyMatch.key
    } else {
      const labelMatches = caseItem.columns.filter(
        (_, index) => labels[index] === header,
      )
      if (labelMatches.length === 1) target = labelMatches[0].key
    }
    if (target !== '') {
      if (
        sampleColumnRole(caseItem, target) === 'expectation' &&
        actualOutputHeader(header)
      ) {
        return ''
      }
      return target
    }
    if (sampleIdHeader(header)) return SAMPLE_ID_TARGET
    return ''
  })
}

export interface SampleImportMappingColumn {
  column: number
  header: string
  target: SampleColumnTarget
  role: SampleImportColumnRole
  targetKey?: string
  targetLabel?: string
  type?: ColumnType
}

export interface SampleImportSample {
  row: number
  id: string
  values: Record<string, string>
  original: string[]
}

export interface SampleImportUnused {
  column: number
  header: string
  values: string[]
}

export interface SampleImportPreview {
  delimiter: 'tab' | 'comma'
  headers: string[]
  targets: SampleColumnTarget[]
  columns: SampleImportMappingColumn[]
  samples: SampleImportSample[]
  unused: SampleImportUnused[]
  issues: SampleImportIssue[]
  canCommit: boolean
  existingCount: number
  resultingCount: number
  draftBytes: number | null
}

export interface SampleImportResult {
  state: SuiteEditorState
  preview: SampleImportPreview
  applied: boolean
}

function isSafeIntegerText(raw: string): boolean {
  const trimmed = raw.trim()
  return /^-?\d+$/.test(trimmed) && Number.isSafeInteger(Number(trimmed))
}

function validateCell(
  raw: string,
  column: { key: string; type: ColumnType },
  row: number,
  columnIndex: number,
  header: string,
  issues: SampleImportIssue[],
): string {
  if (column.type === 'text') {
    if (raw.trim() === '') {
      issues.push({
        row,
        column: columnIndex,
        header,
        message: `第 ${row} 行第 ${columnIndex} 列「${header}」的${columnLabel(column.key)}不能为空`,
      })
    }
    return raw
  }
  if (column.type === 'int') {
    if (!isSafeIntegerText(raw)) {
      issues.push({
        row,
        column: columnIndex,
        header,
        message: `第 ${row} 行第 ${columnIndex} 列「${header}」的${columnLabel(column.key)}应为整数，当前为「${raw}」`,
      })
    }
    return raw
  }
  const normalized = raw.trim()
  if (normalized !== 'true' && normalized !== 'false') {
    issues.push({
      row,
      column: columnIndex,
      header,
      message: `第 ${row} 行第 ${columnIndex} 列「${header}」的${columnLabel(column.key)}应为 true 或 false，当前为「${raw}」`,
    })
    return raw
  }
  return normalized
}

function suggestNextSampleId(used: Set<string>): string {
  let index = 1
  while (used.has(`sample-${index}`)) index += 1
  const id = `sample-${index}`
  used.add(id)
  return id
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length
}

function emptyPreview(
  parsed: ParsedSampleTable,
  targets: SampleColumnTarget[],
  existingCount: number,
  issues: SampleImportIssue[],
): SampleImportPreview {
  return {
    delimiter: parsed.delimiter,
    headers: parsed.headers,
    targets,
    columns: [],
    samples: [],
    unused: [],
    issues,
    canCommit: false,
    existingCount,
    resultingCount: existingCount,
    draftBytes: null,
  }
}

export function previewSampleImport(
  state: SuiteEditorState,
  caseIndex: number,
  table: ParsedSampleTable | string,
  mapping?: SampleColumnTarget[],
): SampleImportPreview {
  const parsed = typeof table === 'string' ? parseSampleTable(table) : table
  const caseItem = state.cases[caseIndex]
  const targetList = mapping
    ? parsed.headers.map((_, index) => mapping[index] ?? '')
    : caseItem
      ? suggestSampleMapping(caseItem, parsed.headers)
      : parsed.headers.map(() => '')
  if (!caseItem) {
    return emptyPreview(parsed, targetList, 0, [
      { message: `用例 ${caseIndex + 1} 不存在` },
    ])
  }
  const issues: SampleImportIssue[] = [...parsed.issues]
  const existingCount = caseItem.rows.length
  if (parsed.headers.length === 0) {
    issues.push({ message: '没有可导入的表头' })
    return emptyPreview(parsed, targetList, existingCount, issues)
  }
  if (parsed.rows.length === 0) {
    issues.push({ message: '表格只有表头，没有样例行' })
  }
  const columnByKey = new Map(
    caseItem.columns.map((column) => [column.key, column]),
  )
  const columns: SampleImportMappingColumn[] = parsed.headers.map(
    (rawHeader, index) => {
      const target = targetList[index] ?? ''
      const columnNumber = index + 1
      if (target === SAMPLE_IGNORE_TARGET) {
        return { column: columnNumber, header: rawHeader, target, role: 'ignored' }
      }
      if (target === SAMPLE_ID_TARGET) {
        return { column: columnNumber, header: rawHeader, target, role: 'sampleId' }
      }
      const matched = target === '' ? undefined : columnByKey.get(target)
      if (!matched) {
        return { column: columnNumber, header: rawHeader, target, role: 'unmapped' }
      }
      return {
        column: columnNumber,
        header: rawHeader,
        target,
        role: sampleColumnRole(caseItem, matched.key),
        targetKey: matched.key,
        targetLabel: columnLabel(matched.key),
        type: matched.type,
      }
    },
  )
  const targets = columns.map((column) => column.target)

  const targetUsage = new Map<string, number[]>()
  columns.forEach((column) => {
    if (
      column.role === 'input' ||
      column.role === 'expectation' ||
      column.role === 'sampleId'
    ) {
      const list = targetUsage.get(column.target) ?? []
      list.push(column.column)
      targetUsage.set(column.target, list)
    }
  })
  for (const [target, indices] of targetUsage) {
    if (indices.length < 2) continue
    const targetLabel =
      target === SAMPLE_ID_TARGET
        ? '样例编号'
        : columnLabel(target)
    for (const columnNumber of indices) {
      const others = indices.filter((item) => item !== columnNumber)
      const header = columns[columnNumber - 1]?.header ?? ''
      issues.push({
        column: columnNumber,
        header,
        message: `第 ${columnNumber} 列「${header}」与第 ${others.join('、')} 列都映射到${targetLabel}，请重新映射或忽略其中一列`,
      })
    }
  }

  columns.forEach((column) => {
    if (column.role === 'unmapped') {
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
  })

  const mappedKeys = new Set(
    columns
      .filter((column) => column.role === 'input' || column.role === 'expectation')
      .map((column) => column.target),
  )
  for (const column of caseItem.columns) {
    if (!mappedKeys.has(column.key)) {
      issues.push({
        header: columnLabel(column.key),
        message: `缺少列映射：用例字段「${columnLabel(column.key)}」（${column.key}）没有对应的表格列`,
      })
    }
  }

  const unused: SampleImportUnused[] = columns
    .filter((column) => column.role === 'ignored')
    .map((column) => ({
      column: column.column,
      header: column.header,
      values: parsed.rows.map((row) => row.cells[column.column - 1] ?? ''),
    }))

  const idColumn = columns.find((column) => column.role === 'sampleId')
  const usedIds = new Set(caseItem.rows.map((row) => row.id))
  const explicitIds = new Map<number, string>()
  if (idColumn) {
    for (const row of parsed.rows) {
      const rawId = (row.cells[idColumn.column - 1] ?? '').trim()
      if (rawId === '') {
        issues.push({
          row: row.row,
          column: idColumn.column,
          header: idColumn.header,
          message: `第 ${row.row} 行第 ${idColumn.column} 列「${idColumn.header}」的样例编号不能为空`,
        })
        continue
      }
      if (!LOCAL_ID_PATTERN.test(rawId)) {
        issues.push({
          row: row.row,
          column: idColumn.column,
          header: idColumn.header,
          message: `第 ${row.row} 行第 ${idColumn.column} 列「${idColumn.header}」的样例编号「${rawId}」格式无效：需以字母开头，仅包含字母、数字、下划线或短横线`,
        })
        continue
      }
      if (usedIds.has(rawId)) {
        issues.push({
          row: row.row,
          column: idColumn.column,
          header: idColumn.header,
          message: `第 ${row.row} 行第 ${idColumn.column} 列「${idColumn.header}」的样例编号「${rawId}」重复`,
        })
        continue
      }
      usedIds.add(rawId)
      explicitIds.set(row.row, rawId)
    }
  }

  const samples: SampleImportSample[] = []
  for (const row of parsed.rows) {
    if (row.cells.length !== parsed.headers.length) {
      if (row.cells.length > parsed.headers.length) {
        const columnNumber = parsed.headers.length + 1
        issues.push({
          row: row.row,
          column: columnNumber,
          message: `第 ${row.row} 行有 ${row.cells.length} 列，多于表头的 ${parsed.headers.length} 列`,
        })
      } else {
        const columnNumber = row.cells.length + 1
        issues.push({
          row: row.row,
          column: columnNumber,
          message: `第 ${row.row} 行只有 ${row.cells.length} 列，少于表头的 ${parsed.headers.length} 列`,
        })
      }
    }
    const values: Record<string, string> = {}
    for (const column of columns) {
      if (column.role !== 'input' && column.role !== 'expectation') continue
      const sourceIndex = column.column - 1
      if (sourceIndex >= row.cells.length) continue
      const matched = columnByKey.get(column.target)
      if (!matched) continue
      const raw = row.cells[sourceIndex] ?? ''
      values[column.target] = validateCell(
        raw,
        matched,
        row.row,
        column.column,
        column.header,
        issues,
      )
    }
    const explicit = explicitIds.get(row.row)
    if (explicit !== undefined) {
      samples.push({
        row: row.row,
        id: explicit,
        values,
        original: row.cells,
      })
      continue
    }
    if (!idColumn) {
      samples.push({
        row: row.row,
        id: suggestNextSampleId(usedIds),
        values,
        original: row.cells,
      })
      continue
    }
    const rawId = (row.cells[idColumn.column - 1] ?? '').trim()
    samples.push({
      row: row.row,
      id: rawId,
      values,
      original: row.cells,
    })
  }

  const resultingCount = existingCount + parsed.rows.length
  if (resultingCount > MAX_SAMPLES_PER_CASE) {
    issues.push({
      message: `追加后样例数将达到 ${resultingCount} 条，超过每个用例 ${MAX_SAMPLES_PER_CASE.toLocaleString('en-US')} 条上限`,
    })
  }

  let draftBytes: number | null = null
  try {
    const nextCase: EditorCase = {
      ...caseItem,
      rows: [
        ...caseItem.rows,
        ...samples.map((sample) => ({
          id: sample.id,
          values: { ...sample.values },
        })),
      ],
    }
    const nextState: SuiteEditorState = {
      ...state,
      cases: state.cases.map((item, index) =>
        index === caseIndex ? nextCase : item,
      ),
    }
    draftBytes = utf8Bytes(canonicalJson(editorStateToDraftContent(nextState)))
    if (draftBytes > MAX_DRAFT_CONTENT_BYTES) {
      issues.push({
        message: `追加后草稿内容将达到 ${draftBytes.toLocaleString('en-US')} 个 UTF-8 字节，超过 ${MAX_DRAFT_CONTENT_BYTES.toLocaleString('en-US')} 个 UTF-8 字节上限`,
      })
    }
  } catch {
    draftBytes = null
  }

  return {
    delimiter: parsed.delimiter,
    headers: parsed.headers,
    targets,
    columns,
    samples,
    unused,
    issues,
    canCommit: issues.length === 0 && samples.length > 0,
    existingCount,
    resultingCount,
    draftBytes,
  }
}

export function applySampleImport(
  state: SuiteEditorState,
  caseIndex: number,
  table: ParsedSampleTable | string,
  mapping?: SampleColumnTarget[],
): SampleImportResult {
  const preview = previewSampleImport(state, caseIndex, table, mapping)
  const caseItem = state.cases[caseIndex]
  if (!preview.canCommit || !caseItem) {
    return { state, preview, applied: false }
  }
  const newRows = preview.samples.map((sample) => ({
    id: sample.id,
    values: { ...sample.values },
  }))
  const nextCase: EditorCase = {
    ...caseItem,
    rows: [...caseItem.rows, ...newRows],
  }
  return {
    state: {
      ...state,
      cases: state.cases.map((item, index) =>
        index === caseIndex ? nextCase : item,
      ),
    },
    preview,
    applied: true,
  }
}
