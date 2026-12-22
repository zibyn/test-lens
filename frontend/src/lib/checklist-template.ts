import type { components } from '@/api/schema'

export type SuiteDefinition = components['schemas']['SuiteDefinition']

export const CHECKLIST_TEMPLATE_NAME = '按编号找回已登记构建'
export const CHECKLIST_TEMPLATE_GOAL = '确认已登记的构建记录仍能按系统与编号取回且版本一致'
export const CHECKLIST_CASE_ID = 'history'
export const CHECKLIST_CASE_NAME = '按编号核对构建历史'
export const CHECKLIST_LOOKUP_STEP_ID = 'lookup'
export const CHECKLIST_LOOKUP_USES = 'catalog.lookup@1'
export const CHECKLIST_LOOKUP_TIMEOUT_MS = 10_000
export const CHECKLIST_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
export const CHECKLIST_EXAMPLE = {
  systemId: 'sample-system',
  buildId: 'bld_sample',
  expectedBuild: 'v1',
} as const
export const CHECKLIST_EVIDENCE =
  '证据来自维护者配置的受信任 catalog 只读环境：它按样例查询被测部署的构建历史，记录是否找到编号、实际版本、已查范围与缺口原因。期望版本由清单独立提供，不参与查询。'

export interface ChecklistSample {
  id: string
  systemId: string
  buildId: string
  expectedBuild: string
}

export interface ChecklistTemplateState {
  name: string
  goal: string
  samples: ChecklistSample[]
}

export interface ChecklistRowErrors {
  id?: string
  systemId?: string
  buildId?: string
  expectedBuild?: string
}

export interface ChecklistValidation {
  name?: string
  goal?: string
  samples?: string
  rows: ChecklistRowErrors[]
  valid: boolean
}

export function newChecklistTemplateState(): ChecklistTemplateState {
  return {
    name: CHECKLIST_TEMPLATE_NAME,
    goal: CHECKLIST_TEMPLATE_GOAL,
    samples: [{ id: suggestSampleId([]), systemId: '', buildId: '', expectedBuild: '' }],
  }
}

export function suggestSampleId(samples: ChecklistSample[]): string {
  const used = new Set(samples.map((sample) => sample.id.trim()))
  let index = 1
  while (used.has(`sample-${index}`)) {
    index += 1
  }
  return `sample-${index}`
}

export function validateChecklist(state: ChecklistTemplateState): ChecklistValidation {
  const result: ChecklistValidation = { rows: [], valid: true }
  if (!state.name.trim()) result.name = '请填写清单名称'
  if (!state.goal.trim()) result.goal = '请填写清单目标'
  if (state.samples.length === 0) result.samples = '请至少添加一个样例'
  const seen = new Set<string>()
  const rows = state.samples.map((sample): ChecklistRowErrors => {
    const errors: ChecklistRowErrors = {}
    const id = sample.id.trim()
    if (!id) {
      errors.id = '请填写样例行 ID'
    } else if (!CHECKLIST_ID_PATTERN.test(id)) {
      errors.id = '样例行 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
    } else if (seen.has(id)) {
      errors.id = `重复的行 ID：${id}`
    }
    if (id) seen.add(id)
    if (!sample.systemId.trim()) {
      errors.systemId = '请填写在什么系统查'
    } else if (!CHECKLIST_ID_PATTERN.test(sample.systemId.trim())) {
      errors.systemId = '系统 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
    }
    if (!sample.buildId.trim()) {
      errors.buildId = '请填写查哪个编号'
    } else if (!CHECKLIST_ID_PATTERN.test(sample.buildId.trim())) {
      errors.buildId = '编号需以字母开头，仅包含字母、数字、下划线或短横线'
    }
    if (!sample.expectedBuild.trim()) {
      errors.expectedBuild = '请填写期望的版本号'
    }
    return errors
  })
  result.rows = rows
  result.valid =
    !result.name &&
    !result.goal &&
    !result.samples &&
    rows.every((row) => Object.keys(row).length === 0)
  return result
}

export function checklistSpec(state: ChecklistTemplateState): SuiteDefinition {
  return {
    name: state.name.trim(),
    goal: state.goal.trim(),
    execution_binding: 'steps',
    cases: [
      {
        id: CHECKLIST_CASE_ID,
        name: CHECKLIST_CASE_NAME,
        rows: state.samples.map((sample) => ({
          id: sample.id.trim(),
          values: {
            system_id: sample.systemId.trim(),
            build_id: sample.buildId.trim(),
            expected_build: sample.expectedBuild.trim(),
          },
        })),
        steps: [
          {
            id: CHECKLIST_LOOKUP_STEP_ID,
            uses: CHECKLIST_LOOKUP_USES,
            role: 'reader',
            args: {
              system_id: { $: 'row.system_id' },
              build_id: { $: 'row.build_id' },
            },
            timeout_ms: CHECKLIST_LOOKUP_TIMEOUT_MS,
          },
        ],
        checks: [
          {
            id: 'found',
            actual: 'facts.lookup.found',
            op: 'eq',
            expected: true,
            block: true,
          },
          {
            id: 'build_matches',
            actual: 'facts.lookup.build',
            op: 'eq',
            expected: { $: 'row.expected_build' },
            block: true,
          },
        ],
      },
    ],
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).length === keys.length && keys.every((key) => key in value)
}

function isVarRef(value: unknown, ref: string) {
  return isObject(value) && hasOnlyKeys(value, ['$']) && value.$ === ref
}

function parseChecklistSpec(spec: unknown): ChecklistTemplateState | null {
  if (!isObject(spec) || !hasOnlyKeys(spec, ['name', 'goal', 'execution_binding', 'cases'])) {
    return null
  }
  if (
    typeof spec.name !== 'string' ||
    !spec.name ||
    typeof spec.goal !== 'string' ||
    !spec.goal ||
    spec.execution_binding !== 'steps' ||
    !Array.isArray(spec.cases) ||
    spec.cases.length !== 1
  ) {
    return null
  }
  const testCase = spec.cases[0]
  if (
    !isObject(testCase) ||
    !hasOnlyKeys(testCase, ['id', 'name', 'rows', 'steps', 'checks']) ||
    testCase.id !== CHECKLIST_CASE_ID ||
    testCase.name !== CHECKLIST_CASE_NAME ||
    !Array.isArray(testCase.rows) ||
    testCase.rows.length === 0 ||
    !Array.isArray(testCase.steps) ||
    testCase.steps.length !== 1 ||
    !Array.isArray(testCase.checks) ||
    testCase.checks.length !== 2
  ) {
    return null
  }
  const samples: ChecklistSample[] = []
  for (const row of testCase.rows) {
    if (
      !isObject(row) ||
      !hasOnlyKeys(row, ['id', 'values']) ||
      typeof row.id !== 'string' ||
      !isObject(row.values) ||
      !hasOnlyKeys(row.values, ['system_id', 'build_id', 'expected_build']) ||
      typeof row.values.system_id !== 'string' ||
      typeof row.values.build_id !== 'string' ||
      typeof row.values.expected_build !== 'string'
    ) {
      return null
    }
    samples.push({
      id: row.id,
      systemId: row.values.system_id,
      buildId: row.values.build_id,
      expectedBuild: row.values.expected_build,
    })
  }
  const step = testCase.steps[0]
  if (
    !isObject(step) ||
    !hasOnlyKeys(step, ['id', 'uses', 'role', 'args', 'timeout_ms']) ||
    step.id !== CHECKLIST_LOOKUP_STEP_ID ||
    step.uses !== CHECKLIST_LOOKUP_USES ||
    step.role !== 'reader' ||
    step.timeout_ms !== CHECKLIST_LOOKUP_TIMEOUT_MS ||
    !isObject(step.args) ||
    !hasOnlyKeys(step.args, ['system_id', 'build_id']) ||
    !isVarRef(step.args.system_id, 'row.system_id') ||
    !isVarRef(step.args.build_id, 'row.build_id')
  ) {
    return null
  }
  const [found, buildMatches] = testCase.checks
  if (
    !isObject(found) ||
    !hasOnlyKeys(found, ['id', 'actual', 'op', 'expected', 'block']) ||
    found.id !== 'found' ||
    found.actual !== 'facts.lookup.found' ||
    found.op !== 'eq' ||
    found.expected !== true ||
    found.block !== true ||
    !isObject(buildMatches) ||
    !hasOnlyKeys(buildMatches, ['id', 'actual', 'op', 'expected', 'block']) ||
    buildMatches.id !== 'build_matches' ||
    buildMatches.actual !== 'facts.lookup.build' ||
    buildMatches.op !== 'eq' ||
    !isVarRef(buildMatches.expected, 'row.expected_build') ||
    buildMatches.block !== true
  ) {
    return null
  }
  return { name: spec.name, goal: spec.goal, samples }
}

/** Only definitions that round-trip through this form without loss open for checklist editing. */
export function parseChecklistTemplate(spec: SuiteDefinition): ChecklistTemplateState | null {
  return parseChecklistSpec(spec)
}

export function suiteRequiresCatalog(spec: SuiteDefinition): boolean {
  return spec.cases.some((testCase) =>
    (testCase.steps ?? []).some((step) => step.uses.startsWith('catalog.')),
  )
}
