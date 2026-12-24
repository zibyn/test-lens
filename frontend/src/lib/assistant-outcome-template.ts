import type { components } from '@/api/schema'

export type SuiteDefinition = components['schemas']['SuiteDefinition']

export const ASSISTANT_OUTCOME_TEMPLATE_NAME = '助手重试后只创建一次'
export const ASSISTANT_OUTCOME_TEMPLATE_GOAL =
  '按业务对象核对助手声称已创建与完整观察窗口内独立业务记录的实际创建数量，重试后应恰好创建一次。'
export const ASSISTANT_OUTCOME_EDIT_MODE = 'assistant-outcome'
export const ASSISTANT_OUTCOME_CASE_ID = 'assistant-outcomes'
export const ASSISTANT_OUTCOME_CASE_NAME = '助手答复与独立业务记录核对'
export const ASSISTANT_OUTCOME_OBJECT_KEY = 'object'
export const ASSISTANT_OUTCOME_CHECK_ID = 'created_once'
export const ASSISTANT_OUTCOME_CHECK_ACTUAL = 'facts.business.issued_count'
export const ASSISTANT_OUTCOME_EXPECTED = 1
export const ASSISTANT_OUTCOME_OBJECT_COLUMNS = [[{ key: 'object', type: 'text' }]] as const

const LOCAL_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

export interface AssistantOutcomeSample {
  id: string
  object: string
}

export interface AssistantOutcomeTemplateState {
  name: string
  goal: string
  samples: AssistantOutcomeSample[]
  uiMeta?: Record<string, unknown>
}

export interface AssistantOutcomeIssue {
  path: string
  message: string
}

export interface AssistantOutcomeDraftPayload {
  spec: SuiteDefinition
  ui: {
    mode: typeof ASSISTANT_OUTCOME_EDIT_MODE
    columns: Array<Array<{ key: string; type: 'text' }>>
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key))
}

function parseSources(value: unknown): boolean {
  if (!isRecord(value) || !hasExactKeys(value, ['assistant', 'business'])) return false
  const assistant = value.assistant
  const business = value.business
  return (
    isRecord(assistant) &&
    hasExactKeys(assistant, ['claim_created']) &&
    assistant.claim_created === 'bool' &&
    isRecord(business) &&
    hasExactKeys(business, ['issued_count']) &&
    business.issued_count === 'int'
  )
}

function parseCheck(value: unknown): boolean {
  if (!isRecord(value)) return false
  const base =
    (hasExactKeys(value, ['id', 'actual', 'op', 'expected', 'block']) ||
      (hasExactKeys(value, ['id', 'actual', 'op', 'expected', 'block', 'depends_on_window']) &&
        value.depends_on_window === true)) &&
    value.id === ASSISTANT_OUTCOME_CHECK_ID &&
    value.actual === ASSISTANT_OUTCOME_CHECK_ACTUAL &&
    value.op === 'eq' &&
    value.expected === ASSISTANT_OUTCOME_EXPECTED &&
    value.block === true
  return base
}

function parseRows(value: unknown): AssistantOutcomeSample[] | null {
  if (!Array.isArray(value)) return null
  const samples: AssistantOutcomeSample[] = []
  for (const row of value) {
    if (!isRecord(row) || !hasExactKeys(row, ['id', 'values'])) return null
    if (typeof row.id !== 'string' || !isRecord(row.values)) return null
    if (!hasExactKeys(row.values, ['object']) || typeof row.values.object !== 'string') return null
    samples.push({ id: row.id, object: row.values.object })
  }
  return samples
}

/** Only definitions that match this template exactly open for visual editing. */
export function parseAssistantOutcomeTemplate(spec: unknown): AssistantOutcomeTemplateState | null {
  if (!isRecord(spec) || !hasExactKeys(spec, ['name', 'goal', 'execution_binding', 'cases'])) {
    return null
  }
  if (
    typeof spec.name !== 'string' ||
    typeof spec.goal !== 'string' ||
    spec.execution_binding !== 'external_sources' ||
    !Array.isArray(spec.cases) ||
    spec.cases.length !== 1
  ) {
    return null
  }
  const testCase = spec.cases[0]
  if (
    !isRecord(testCase) ||
    !hasExactKeys(testCase, ['id', 'name', 'rows', 'sources', 'checks']) ||
    testCase.id !== ASSISTANT_OUTCOME_CASE_ID ||
    testCase.name !== ASSISTANT_OUTCOME_CASE_NAME ||
    !parseSources(testCase.sources) ||
    !Array.isArray(testCase.checks) ||
    testCase.checks.length !== 1 ||
    !parseCheck(testCase.checks[0])
  ) {
    return null
  }
  const samples = parseRows(testCase.rows)
  if (samples === null) return null
  return { name: spec.name, goal: spec.goal, samples }
}

export function assistantOutcomeSpec(state: AssistantOutcomeTemplateState): SuiteDefinition {
  return {
    name: state.name.trim(),
    goal: state.goal.trim(),
    execution_binding: 'external_sources',
    cases: [
      {
        id: ASSISTANT_OUTCOME_CASE_ID,
        name: ASSISTANT_OUTCOME_CASE_NAME,
        rows: state.samples.map((sample) => ({
          id: sample.id.trim(),
          values: { [ASSISTANT_OUTCOME_OBJECT_KEY]: sample.object.trim() },
        })),
        sources: {
          assistant: { claim_created: 'bool' },
          business: { issued_count: 'int' },
        },
        checks: [
          {
            id: ASSISTANT_OUTCOME_CHECK_ID,
            actual: ASSISTANT_OUTCOME_CHECK_ACTUAL,
            op: 'eq',
            expected: ASSISTANT_OUTCOME_EXPECTED,
            block: true,
            depends_on_window: true,
          },
        ],
      },
    ],
  }
}

export function assistantOutcomeDraftContent(
  state: AssistantOutcomeTemplateState,
): AssistantOutcomeDraftPayload {
  return {
    spec: assistantOutcomeSpec(state),
    ui: {
      ...(state.uiMeta ?? {}),
      mode: ASSISTANT_OUTCOME_EDIT_MODE,
      columns: ASSISTANT_OUTCOME_OBJECT_COLUMNS.map((columns) =>
        columns.map((column) => ({ key: column.key, type: column.type })),
      ),
    },
  }
}

export function parseAssistantOutcomeDraftContent(
  content: unknown,
): AssistantOutcomeTemplateState | null {
  if (!isRecord(content)) return null
  let uiMeta: Record<string, unknown> | undefined
  if (content.ui !== undefined) {
    if (!isRecord(content.ui)) return null
    if (content.ui.mode !== undefined && content.ui.mode !== ASSISTANT_OUTCOME_EDIT_MODE) {
      return null
    }
    const { mode: _mode, columns: _columns, ...extra } = content.ui
    if (Object.keys(extra).length > 0) uiMeta = extra
  }
  const template = parseAssistantOutcomeTemplate(content.spec)
  if (template === null) return null
  return uiMeta === undefined ? template : { ...template, uiMeta }
}

export function newAssistantOutcomeTemplateState(): AssistantOutcomeTemplateState {
  return {
    name: ASSISTANT_OUTCOME_TEMPLATE_NAME,
    goal: ASSISTANT_OUTCOME_TEMPLATE_GOAL,
    samples: [{ id: 'sample-1', object: '' }],
  }
}

export function newAssistantOutcomeSample(samples: AssistantOutcomeSample[]): AssistantOutcomeSample {
  const used = new Set(samples.map((sample) => sample.id.trim()))
  let index = 1
  while (used.has(`sample-${index}`)) index += 1
  return { id: `sample-${index}`, object: '' }
}

export function validateAssistantOutcomeTemplate(state: AssistantOutcomeTemplateState): {
  spec: SuiteDefinition
  issues: AssistantOutcomeIssue[]
} {
  const issues: AssistantOutcomeIssue[] = []
  if (state.name.trim() === '') {
    issues.push({ path: 'name', message: '请填写测试集名称' })
  }
  if (state.goal.trim() === '') {
    issues.push({ path: 'goal', message: '请填写业务任务' })
  }
  if (state.samples.length === 0) {
    issues.push({ path: 'samples', message: '至少需要一个样例' })
  }
  const seen = new Set<string>()
  state.samples.forEach((sample, index) => {
    const id = sample.id.trim()
    const prefix = `samples.${index}`
    if (!id) {
      issues.push({ path: `${prefix}.id`, message: '请填写样例 ID' })
    } else if (!LOCAL_ID_PATTERN.test(id)) {
      issues.push({
        path: `${prefix}.id`,
        message: '样例 ID 需以字母开头，仅包含字母、数字、下划线或短横线',
      })
    } else if (seen.has(id)) {
      issues.push({ path: `${prefix}.id`, message: `重复的样例 ID：${id}` })
    }
    seen.add(id)
    if (sample.object.trim() === '') {
      issues.push({ path: `${prefix}.object`, message: '请填写业务对象' })
    }
  })
  return { spec: assistantOutcomeSpec(state), issues }
}
