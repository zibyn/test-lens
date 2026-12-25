import type { components } from '@/api/schema'
import {
  LOCAL_ID_PATTERN,
  getOp,
  type EditorCase,
  type EditorCheck,
  type SuiteEditorState,
} from './suite-editor.ts'

export type SuggestionCandidate = components['schemas']['SuiteSuggestionCandidate']
export type SuggestionRequest = components['schemas']['SuiteSuggestionRequest']
export type SuggestionStatus = components['schemas']['SuiteSuggestionStatus']

export interface EditableCandidate {
  id: string
  scenario: string
  inputs: Array<{ name: string; value: string }>
  expected: string
  evidence: string
  gaps: string[]
  selected: boolean
  rejected: boolean
  duplicateOf: string | null
}

export interface CandidateNote {
  key: string
  scenario: string
  expected: string
  evidence: string
  gaps: string[]
}

export type CandidateNotes = Record<string, CandidateNote>

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function candidateDedupeKey(candidate: {
  scenario: string
  inputs: Array<{ name: string; value: string }>
}): string {
  const inputs = candidate.inputs
    .map((input) => `${normalizeText(input.name)}=${normalizeText(input.value)}`)
    .sort()
    .join('\u001f')
  return `${normalizeText(candidate.scenario)}\u001e${inputs}`
}

export function toEditableCandidates(candidates: SuggestionCandidate[]): EditableCandidate[] {
  const initial: EditableCandidate[] = candidates.map((candidate) => ({
    id: candidate.id,
    scenario: candidate.scenario,
    inputs: (candidate.inputs ?? []).map((input) => ({ name: input.name, value: input.value })),
    expected: candidate.expected,
    evidence: candidate.evidence,
    gaps: [...(candidate.gaps ?? [])],
    selected: true,
    rejected: false,
    duplicateOf: null,
  }))
  return markCandidateDuplicates(initial).map((candidate) => ({
    ...candidate,
    selected: candidate.duplicateOf === null,
  }))
}

export function markCandidateDuplicates(
  candidates: EditableCandidate[],
): EditableCandidate[] {
  const firstByKey = new Map<string, EditableCandidate>()
  return candidates.map((candidate) => {
    if (candidate.rejected) {
      return { ...candidate, duplicateOf: null }
    }
    const key = candidateDedupeKey(candidate)
    const first = firstByKey.get(key)
    if (first !== undefined) {
      return { ...candidate, duplicateOf: first.id }
    }
    firstByKey.set(key, candidate)
    return { ...candidate, duplicateOf: null }
  })
}

export function updateCandidate(
  candidates: EditableCandidate[],
  id: string,
  patch: Partial<Omit<EditableCandidate, 'id'>>,
): EditableCandidate[] {
  return markCandidateDuplicates(
    candidates.map((candidate) =>
      candidate.id === id ? { ...candidate, ...patch } : candidate,
    ),
  )
}

export function dedupeCandidates(candidates: EditableCandidate[]): EditableCandidate[] {
  return markCandidateDuplicates(candidates).filter(
    (candidate) => candidate.duplicateOf === null,
  )
}

export function parseCandidateGaps(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

function uniqueCaseId(existing: Set<string>): string {
  let index = 1
  let candidate = 'case'
  while (existing.has(candidate)) {
    index += 1
    candidate = `case-${index}`
  }
  existing.add(candidate)
  return candidate
}

function uniqueColumnKey(name: string, index: number, used: Set<string>): string {
  const trimmed = name.trim()
  const base = LOCAL_ID_PATTERN.test(trimmed) ? trimmed : `input_${index + 1}`
  let key = base
  let suffix = 2
  while (used.has(key)) {
    const suffixText = `_${suffix}`
    key = `${base.slice(0, 64 - suffixText.length)}${suffixText}`
    suffix += 1
  }
  used.add(key)
  return key
}

export function candidateNoteFrom(
  candidate: EditableCandidate,
): CandidateNote {
  return {
    key: candidateDedupeKey(candidate),
    scenario: candidate.scenario.trim() || '候选用例',
    expected: candidate.expected.trim(),
    evidence: candidate.evidence.trim(),
    gaps: candidate.gaps.map((gap) => gap.trim()).filter((gap) => gap !== ''),
  }
}

export function candidateToEditorCase(
  candidate: EditableCandidate,
  existingIds: Set<string>,
): EditorCase {
  const caseId = uniqueCaseId(existingIds)
  const usedKeys = new Set<string>()
  const columns = candidate.inputs.map((input, index) => ({
    key: uniqueColumnKey(input.name, index, usedKeys),
    type: 'text' as const,
  }))
  const values: Record<string, string> = {}
  candidate.inputs.forEach((input, index) => {
    values[columns[index].key] = input.value
  })
  return {
    id: caseId,
    name: candidate.scenario.trim() || '候选用例',
    mode: 'external',
    columns,
    rows: [{ id: 'sample-1', values }],
    // 保留外部来源编辑入口但不声明字段或绑定检查项，未确认前无法发布。
    sources: [{ name: 'evidence', fields: [] }],
    steps: [],
    checks: [
      {
        id: 'check-1',
        actual: '',
        op: 'eq',
        expectedSource: 'literal',
        expectedLiteral: candidate.expected,
        expectedType: 'text',
        expectedRowKey: '',
        block: true,
      },
    ],
  }
}

export function candidateNotesFromState(
  state: SuiteEditorState,
): Array<{ caseId: string; note: CandidateNote }> {
  const raw = state.uiMeta?.candidateNotes
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return []
  const result: Array<{ caseId: string; note: CandidateNote }> = []
  for (const [caseId, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue
    const note = value as Partial<CandidateNote>
    if (
      typeof note.scenario !== 'string' ||
      typeof note.expected !== 'string' ||
      typeof note.evidence !== 'string' ||
      !Array.isArray(note.gaps)
    ) {
      continue
    }
    result.push({
      caseId,
      note: {
        key: typeof note.key === 'string' ? note.key : '',
        scenario: note.scenario,
        expected: note.expected,
        evidence: note.evidence,
        gaps: note.gaps.filter((gap): gap is string => typeof gap === 'string'),
      },
    })
  }
  return result
}

export function adoptSelectedCandidates(
  state: SuiteEditorState,
  candidates: EditableCandidate[],
): { state: SuiteEditorState; adopted: EditableCandidate[]; skippedDuplicate: number } {
  const existingNotes = candidateNotesFromState(state)
  const existingKeys = new Set(existingNotes.map((item) => item.note.key).filter(Boolean))
  const existingIds = new Set(state.cases.map((caseItem) => caseItem.id))
  const notes: CandidateNotes = {}
  for (const item of existingNotes) notes[item.caseId] = item.note
  const addedCases: EditorCase[] = []
  const adopted: EditableCandidate[] = []
  let skippedDuplicate = 0
  const seenInBatch = new Set<string>()
  for (const candidate of candidates) {
    if (candidate.rejected || !candidate.selected) continue
    const key = candidateDedupeKey(candidate)
    if (
      candidate.duplicateOf !== null ||
      seenInBatch.has(key) ||
      existingKeys.has(key)
    ) {
      skippedDuplicate += 1
      continue
    }
    seenInBatch.add(key)
    existingKeys.add(key)
    const caseItem = candidateToEditorCase(candidate, existingIds)
    addedCases.push(caseItem)
    adopted.push(candidate)
    notes[caseItem.id] = candidateNoteFrom(candidate)
  }
  if (addedCases.length === 0) {
    return { state, adopted, skippedDuplicate }
  }
  const cases = [...state.cases, ...addedCases]
  const allExternal = cases.every(
    (caseItem) => caseItem.mode === 'external' || caseItem.sources.length > 0,
  )
  const binding = allExternal ? 'external_sources' : state.binding
  return {
    state: {
      ...state,
      binding,
      cases,
      uiMeta: { ...(state.uiMeta ?? {}), candidateNotes: notes },
    },
    adopted,
    skippedDuplicate,
  }
}

export function isSuggestionStale(input: {
  requestGoal: string
  requestRevision: number | null
  currentGoal: string
  currentRevision: number | null
}): boolean {
  if (input.requestGoal.trim() !== input.currentGoal.trim()) return true
  return (
    input.requestRevision !== null &&
    input.currentRevision !== null &&
    input.requestRevision !== input.currentRevision
  )
}

export function suggestionStatusLabel(status: SuggestionStatus): string {
  if (status === 'QUEUED') return '排队中'
  if (status === 'RUNNING') return '生成中'
  if (status === 'COMPLETED') return '已完成'
  return '生成失败'
}

export interface SuggestionRequestKey {
  goal: string
  draftId: string
  revision: number
  key: string
}

export function reuseSuggestionRequestKey(
  previous: SuggestionRequestKey | null,
  request: { goal: string; draftId: string; revision: number },
  createKey: () => string,
): { key: string; next: SuggestionRequestKey } {
  if (
    previous !== null &&
    previous.goal === request.goal &&
    previous.draftId === request.draftId &&
    previous.revision === request.revision
  ) {
    return { key: previous.key, next: previous }
  }
  const key = createKey()
  return { key, next: { ...request, key } }
}

/** 幂等键对应的请求已被服务端以 4xx 拒绝时，下次需要重新签发。 */
export function shouldResetSuggestionKey(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' && status >= 400 && status < 500
}


export type CheckSuggestion = components['schemas']['SuiteCheckSuggestion']
export type SuggestedCheckValue = components['schemas']['SuggestedCheckValue']
export type SuggestedEvidence = components['schemas']['SuggestedEvidence']

export interface EditableCheckSuggestion {
  id: string
  caseId: string
  action: 'add' | 'update'
  checkId: string
  oldValue: SuggestedCheckValue | null
  suggestedValue: SuggestedCheckValue
  evidence: SuggestedEvidence
  businessMeaning: string
  limits: string
  zeroCount: string
  gaps: string[]
  selected: boolean
  rejected: boolean
  confirmed: boolean
}

export function toEditableCheckSuggestions(
  suggestions: CheckSuggestion[],
): EditableCheckSuggestion[] {
  return suggestions.map((suggestion) => ({
    id: suggestion.id,
    caseId: suggestion.case_id,
    action: suggestion.action,
    checkId: suggestion.check_id,
    oldValue: suggestion.old_value ?? null,
    suggestedValue: { ...suggestion.suggested_value },
    evidence: { ...suggestion.evidence },
    businessMeaning: suggestion.business_meaning,
    limits: suggestion.limits,
    zeroCount: suggestion.zero_count,
    gaps: [...(suggestion.gaps ?? [])],
    selected: true,
    rejected: false,
    confirmed: false,
  }))
}

export function updateCheckSuggestion(
  items: EditableCheckSuggestion[],
  id: string,
  patch: Partial<Omit<EditableCheckSuggestion, 'id'>>,
): EditableCheckSuggestion[] {
  return items.map((item) => (item.id === id ? { ...item, ...patch } : item))
}

export function updateCheckSuggestionExpected(
  items: EditableCheckSuggestion[],
  id: string,
  patch: Partial<
    Pick<SuggestedCheckValue, 'expected_source' | 'expected_literal' | 'expected_type' | 'expected_row_key'>
  >,
): EditableCheckSuggestion[] {
  return items.map((item) =>
    item.id === id
      ? {
          ...item,
          confirmed: false,
          suggestedValue: { ...item.suggestedValue, ...patch },
        }
      : item,
  )
}

export function describeSuggestedCheck(value: SuggestedCheckValue): string {
  const opLabel = value.op === 'eq' ? '等于' : value.op === 'gte' ? '至少' : '至多'
  let expected: string
  if (value.expected_source === 'row') {
    expected = `样例字段“${value.expected_row_key || '（未选择）'}”`
  } else if (value.expected_source === 'unconfirmed') {
    expected = '（预期待确认）'
  } else if (value.expected_type === 'bool') {
    expected = value.expected_literal === 'true' ? '是' : value.expected_literal === 'false' ? '否' : '（未选择）'
  } else {
    expected = value.expected_literal.trim() || '（未填写）'
  }
  const flags = [
    value.block ? '关键项' : '非关键项',
    value.depends_on_window ? '依赖完整观察窗口' : '不要求完整观察窗口',
  ]
  return `读取 ${value.actual || '（未选择）'} ${opLabel} ${expected}（${flags.join('，')}）`
}

function stepOutputTypeText(type: string): string {
  if (type === 'text' || type === 'int' || type === 'bool') return type
  return '其他类型'
}

function evidenceConstraint(kind: 'source' | 'step', type: string): 'text' | 'int' | 'bool' | null {
  if (kind === 'source') {
    if (type === 'str') return 'text'
    if (type === 'int') return 'int'
    if (type === 'bool') return 'bool'
    return null
  }
  if (type === 'text' || type === 'int' || type === 'bool') return type
  return null
}

function findCaseEvidence(
  caseItem: EditorCase,
  actual: string,
): { kind: 'source' | 'step'; type: string; stepUses?: string; output?: string } | null {
  const parts = actual.split('.')
  if (parts.length !== 3 || parts[0] !== 'facts') return null
  const [, sourceName, fieldName] = parts
  const hasSources = caseItem.sources.length > 0
  const hasSteps = caseItem.steps.length > 0
  if (hasSources === hasSteps) return null
  if (hasSources) {
    const source = caseItem.sources.find((item) => item.name === sourceName)
    const field = source?.fields.find((item) => item.name === fieldName)
    if (!source || !field) return null
    return { kind: 'source', type: field.type }
  }
  const step = caseItem.steps.find((item) => item.id === sourceName)
  const output = step ? getOp(step.uses)?.outputs.find((item) => item.name === fieldName) : null
  if (!step || !output) return null
  return { kind: 'step', type: output.type, stepUses: step.uses, output: fieldName }
}

function expectedValueReason(
  value: SuggestedCheckValue,
  caseItem: EditorCase,
  evidence: { kind: 'source' | 'step'; type: string; stepUses?: string; output?: string },
  discoveryMode: boolean,
): string | null {
  if (discoveryMode && evidence.kind === 'step' && evidence.stepUses !== 'browser.read@1') {
    return '浏览器回放只能检查已确认的读取文字'
  }
  if (value.expected_source === 'unconfirmed') return '预计值尚未确认，请填写并确认预期值'
  const mapped = evidenceConstraint(evidence.kind, evidence.type)
  if (discoveryMode && evidence.kind === 'step') {
    if (value.op !== 'eq' || value.expected_type !== 'text') {
      return '浏览器读取检查只支持文本等于'
    }
  }
  if (value.expected_source === 'row') {
    const key = value.expected_row_key.trim()
    const column = caseItem.columns.find((item) => item.key === key)
    if (!key || !column) return `引用的样例字段不存在：${key || '（未选择）'}`
    if (column.type !== value.expected_type) {
      return `引用的样例字段类型应为 ${value.expected_type}`
    }
    if (value.op !== 'eq') {
      if (column.type !== 'int') return '大小比较只支持整数样例字段'
      if (evidence.kind === 'source' && evidence.type !== 'int') {
        return '大小比较只支持整数来源字段'
      }
      if (evidence.kind === 'step' && mapped !== null && mapped !== 'int') {
        return '该步骤输出不是整数，不能做大小比较'
      }
    }
    if (mapped !== null && column.type !== mapped) {
      return `引用的证据字段是${stepOutputTypeText(mapped)}，样例字段类型不匹配`
    }
    if (discoveryMode && evidence.kind === 'step' && column.type !== 'text') {
      return '浏览器读取检查的预期必须是文本'
    }
    return null
  }
  if (mapped !== null && value.expected_type !== mapped) {
    return `该证据字段是${stepOutputTypeText(mapped)}，预期类型不匹配`
  }
  if (value.op !== 'eq') {
    if (value.expected_type !== 'int') return '大小比较的预期必须是整数'
    if (evidence.kind === 'source' && evidence.type !== 'int') {
      return '大小比较只支持整数来源字段'
    }
    if (evidence.kind === 'step' && mapped !== null && mapped !== 'int') {
      return '该步骤输出不是整数，不能做大小比较'
    }
  }
  if (value.expected_type === 'int') {
    const trimmed = value.expected_literal.trim()
    if (!/^-?\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
      return '请输入整数预期值'
    }
  } else if (value.expected_type === 'bool') {
    if (value.expected_literal !== 'true' && value.expected_literal !== 'false') {
      return '请选择 true 或 false'
    }
  } else if (value.expected_literal.trim() === '') {
    return '请填写预期值'
  }
  return null
}

function sameWindowValue(current: EditorCheck, oldValue: SuggestedCheckValue): boolean {
  const currentWindow = current.dependsOnWindow ?? null
  const oldWindow = oldValue.depends_on_window ?? null
  if (currentWindow === oldWindow) return true
  // 旧助手规则在编辑状态中以隐式窗口保护表达，保存时显式写入 true，
  // 后端因此会把 old_value.depends_on_window 报为 true。
  return currentWindow === null && current.implicitWindow === true && oldWindow === true
}

function sameCheckValue(current: EditorCheck, oldValue: SuggestedCheckValue): boolean {
  return (
    current.id === oldValue.id &&
    current.actual === oldValue.actual &&
    current.op === oldValue.op &&
    current.expectedSource === oldValue.expected_source &&
    current.expectedLiteral === oldValue.expected_literal &&
    current.expectedType === oldValue.expected_type &&
    current.expectedRowKey === oldValue.expected_row_key &&
    current.block === oldValue.block &&
    sameWindowValue(current, oldValue)
  )
}

export function checkSuggestionApplicability(
  state: SuiteEditorState,
  item: EditableCheckSuggestion,
  discoveryMode = false,
): string | null {
  if (item.rejected) return '已拒绝'
  if (!item.selected) return '未选择'
  if (!item.confirmed) return '尚未确认预期值'
  const caseItem = state.cases.find((candidate) => candidate.id === item.caseId)
  if (!caseItem) return '目标用例已不存在'
  const value = item.suggestedValue
  const evidence = findCaseEvidence(caseItem, value.actual)
  if (!evidence) return '引用的证据路径已不存在'
  if (value.actual !== item.evidence.path) return '证据路径与建议不一致'
  const reason = expectedValueReason(value, caseItem, evidence, discoveryMode)
  if (reason) return reason
  if (item.action === 'update') {
    const current = caseItem.checks.find((check) => check.id === item.checkId)
    if (!current || item.oldValue === null) return '要修改的检查项已不存在'
    if (!sameCheckValue(current, item.oldValue)) return '检查项已被修改，请重新请求建议'
  } else if (caseItem.checks.some((check) => check.id === item.checkId)) {
    return '新增检查项编号已存在'
  }
  return null
}

export function applySelectedCheckSuggestions(
  state: SuiteEditorState,
  items: EditableCheckSuggestion[],
  discoveryMode = false,
): {
  state: SuiteEditorState
  applied: EditableCheckSuggestion[]
  skippedInvalid: number
  skippedUnconfirmed: number
} {
  const applied: EditableCheckSuggestion[] = []
  let skippedInvalid = 0
  let skippedUnconfirmed = 0
  const cases = state.cases.map((caseItem) => ({ ...caseItem, checks: [...caseItem.checks] }))
  for (const item of items) {
    if (item.rejected || !item.selected) continue
    if (!item.confirmed) {
      skippedUnconfirmed += 1
      continue
    }
    const currentState = { ...state, cases }
    const reason = checkSuggestionApplicability(currentState, item, discoveryMode)
    if (reason) {
      skippedInvalid += 1
      continue
    }
    const caseIndex = cases.findIndex((candidate) => candidate.id === item.caseId)
    if (caseIndex < 0) {
      skippedInvalid += 1
      continue
    }
    const caseItem = cases[caseIndex]
    const value = item.suggestedValue
    const nextCheck: EditorCheck = {
      id: item.checkId,
      actual: value.actual,
      op: value.op,
      expectedSource: value.expected_source === 'row' ? 'row' : 'literal',
      expectedLiteral: value.expected_source === 'row' ? '' : value.expected_literal,
      expectedType: value.expected_type,
      expectedRowKey: value.expected_source === 'row' ? value.expected_row_key.trim() : '',
      block: value.block,
      ...(value.depends_on_window === null || value.depends_on_window === undefined
        ? {}
        : { dependsOnWindow: value.depends_on_window }),
    }
    if (item.action === 'update') {
      const checkIndex = caseItem.checks.findIndex((check) => check.id === item.checkId)
      if (checkIndex < 0) {
        skippedInvalid += 1
        continue
      }
      caseItem.checks[checkIndex] = nextCheck
    } else {
      caseItem.checks.push(nextCheck)
    }
    cases[caseIndex] = caseItem
    applied.push(item)
  }
  if (applied.length === 0) {
    return { state, applied, skippedInvalid, skippedUnconfirmed }
  }
  return {
    state: { ...state, cases },
    applied,
    skippedInvalid,
    skippedUnconfirmed,
  }
}
