import type { components } from '@/api/schema'

export type SuiteDefinition = components['schemas']['SuiteDefinition']

export const CHECKLIST_TEMPLATE_NAME = '按编号找回已登记被测版本'
export const CHECKLIST_TEMPLATE_GOAL = '确认已登记的被测版本记录仍能按被测对象与编号取回且版本一致'
export const CHECKLIST_CASE_ID = 'history'
export const CHECKLIST_CASE_NAME = '按编号核对被测版本历史'
const LEGACY_CHECKLIST_CASE_NAMES = ['按编号核对构建历史']
export const CHECKLIST_LOOKUP_STEP_ID = 'lookup'
export const CHECKLIST_LOOKUP_USES = 'catalog.lookup@1'
export const CHECKLIST_LOOKUP_TIMEOUT_MS = 10_000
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

export function newChecklistTemplateState(): ChecklistTemplateState {
  return {
    name: CHECKLIST_TEMPLATE_NAME,
    goal: CHECKLIST_TEMPLATE_GOAL,
    samples: [{ id: 'sample-1', systemId: '', buildId: '', expectedBuild: '' }],
  }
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
    typeof testCase.name !== 'string' ||
    (testCase.name !== CHECKLIST_CASE_NAME && !LEGACY_CHECKLIST_CASE_NAMES.includes(testCase.name)) ||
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
