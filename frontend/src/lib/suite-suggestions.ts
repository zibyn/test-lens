import type { components } from '@/api/schema'
import { LOCAL_ID_PATTERN, type EditorCase, type SuiteEditorState } from './suite-editor.ts'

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
  const existingCaseNames = new Set(state.cases.map((caseItem) => normalizeText(caseItem.name)))
  const notes: CandidateNotes = {}
  for (const item of existingNotes) notes[item.caseId] = item.note
  const addedCases: EditorCase[] = []
  const adopted: EditableCandidate[] = []
  let skippedDuplicate = 0
  const seenInBatch = new Set<string>()
  for (const candidate of candidates) {
    if (candidate.rejected || !candidate.selected) continue
    const key = candidateDedupeKey(candidate)
    const name = normalizeText(candidate.scenario)
    if (
      candidate.duplicateOf !== null ||
      seenInBatch.has(key) ||
      existingKeys.has(key) ||
      (name !== '' && existingCaseNames.has(name))
    ) {
      skippedDuplicate += 1
      continue
    }
    seenInBatch.add(key)
    existingKeys.add(key)
    const caseItem = candidateToEditorCase(candidate, existingIds)
    existingCaseNames.add(normalizeText(caseItem.name))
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
