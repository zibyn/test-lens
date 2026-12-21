import { inferSources, type Exploration, type FactType, type SourceDraft } from '@/lib/exploration'

export type ValueType = 'text' | 'int' | 'bool'
export type ExpectedMode = 'literal' | 'row'

export interface InputFieldDraft {
  key: string
  type: ValueType
  value: string
}

export interface RowDraft {
  id: string
  fields: InputFieldDraft[]
}

export interface CheckDraft {
  id: string
  actual: string
  op: 'eq' | 'gte' | 'lte'
  expectedMode: ExpectedMode
  expectedLiteral: string
  expectedType: ValueType
  expectedRowKey: string
  block: boolean
}

export const FACT_TYPES: FactType[] = ['int', 'str', 'bool', 'number', 'scalar', 'json']

export interface DiscoveryDraft {
  suiteId: string
  name: string
  goal: string
  caseId: string
  caseName: string
  binding: '' | 'external_sources'
  rows: RowDraft[]
  sources: SourceDraft[]
  checks: CheckDraft[]
}

export function newCheck(index: number): CheckDraft {
  return {
    id: `check-${index + 1}`,
    actual: '',
    op: 'eq',
    expectedMode: 'literal',
    expectedLiteral: '',
    expectedType: 'text',
    expectedRowKey: '',
    block: true,
  }
}

export function newDraft(exploration: Exploration): DiscoveryDraft {
  const fields = Object.entries(exploration.steps[0]?.facts ?? {})
    .slice(0, 2)
    .map(([key, value]): InputFieldDraft => ({
      key,
      type: typeof value === 'number' ? 'int' : typeof value === 'boolean' ? 'bool' : 'text',
      value: typeof value === 'string' ? value : JSON.stringify(value),
    }))
  return {
    suiteId: `task-${exploration.id.replace(/[^A-Za-z0-9_-]/g, '').slice(-8)}`,
    name: exploration.goal.slice(0, 80),
    goal: exploration.goal,
    caseId: 'case-1',
    caseName: '确认的发现',
    binding: '',
    rows: [{ id: 'row-1', fields }],
    sources: inferSources(exploration),
    checks: [newCheck(0)],
  }
}

interface Snapshot {
  draft: DiscoveryDraft
  savedAt: number | null
  error?: string
}

function validSnapshot({ draft, savedAt }: Snapshot) {
  const strings = (...values: unknown[]) => values.every(value => typeof value === 'string')
  return (
    Number.isSafeInteger(savedAt) &&
    strings(draft.suiteId, draft.name, draft.goal, draft.caseId, draft.caseName) &&
    (draft.binding === '' || draft.binding === 'external_sources') &&
    Array.isArray(draft.rows) && draft.rows.every(row =>
      strings(row.id) && Array.isArray(row.fields) && row.fields.every(field =>
        strings(field.key, field.value) && ['text', 'int', 'bool'].includes(field.type),
      ),
    ) &&
    Array.isArray(draft.sources) && draft.sources.every(source =>
      strings(source.name) && Array.isArray(source.fields) && source.fields.every(field =>
        strings(field.name) && FACT_TYPES.includes(field.type),
      ),
    ) &&
    Array.isArray(draft.checks) && draft.checks.every(check =>
      strings(check.id, check.actual, check.expectedLiteral, check.expectedRowKey) &&
      ['eq', 'gte', 'lte'].includes(check.op) &&
      ['literal', 'row'].includes(check.expectedMode) &&
      ['text', 'int', 'bool'].includes(check.expectedType) && typeof check.block === 'boolean',
    )
  )
}

export function readDraft(key: string, exploration: Exploration): Snapshot {
  try {
    const stored = sessionStorage.getItem(key)
    if (stored === null) return { draft: newDraft(exploration), savedAt: null }
    const snapshot = JSON.parse(stored) as Snapshot
    if (!validSnapshot(snapshot)) throw new TypeError('草稿格式无效')
    return { draft: snapshot.draft, savedAt: snapshot.savedAt }
  } catch {
    return { draft: newDraft(exploration), savedAt: null, error: '无法读取本地草稿，已显示初始内容。' }
  }
}

export function saveDraft(key: string, draft: DiscoveryDraft): Snapshot {
  const snapshot = { draft, savedAt: Date.now() }
  try {
    sessionStorage.setItem(key, JSON.stringify(snapshot))
    return snapshot
  } catch {
    return { draft, savedAt: null, error: '草稿保存失败，请在离开前重试，避免丢失本次修改。' }
  }
}
