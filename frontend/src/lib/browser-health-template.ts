import type { components } from '@/api/schema'

export type SuiteDefinition = components['schemas']['SuiteDefinition']

export const BROWSER_HEALTH_TEMPLATE_NAME = '展开健康检查'
export const BROWSER_HEALTH_TEMPLATE_GOAL =
  '打开隔离部署的只读健康视图，展开后逐行核对 PostgreSQL、Redis、RustFS 的界面状态。'
export const BROWSER_HEALTH_CASE_ID = 'health'
export const BROWSER_HEALTH_CASE_NAME = '逐行核对依赖状态'
export const BROWSER_HEALTH_EXPECTED = '正常'

export interface BrowserHealthRow {
  id: string
  label: string
  testid: string
  expected: string
}

export const BROWSER_HEALTH_ROWS: BrowserHealthRow[] = [
  {
    id: 'database',
    label: 'PostgreSQL',
    testid: 'health-database-status',
    expected: BROWSER_HEALTH_EXPECTED,
  },
  {
    id: 'redis',
    label: 'Redis',
    testid: 'health-redis-status',
    expected: BROWSER_HEALTH_EXPECTED,
  },
  {
    id: 'storage',
    label: 'RustFS',
    testid: 'health-storage-status',
    expected: BROWSER_HEALTH_EXPECTED,
  },
]

export const BROWSER_HEALTH_STEPS = [
  { label: '打开固定站内路径 /selftest', uses: 'browser.open@1' },
  { label: '按按钮角色与名称“展开”展开健康检查', uses: 'browser.click@1' },
  { label: '按稳定测试标识读取每行状态文字', uses: 'browser.read@1' },
] as const

export function browserHealthTemplateSpec(): SuiteDefinition {
  return {
    name: BROWSER_HEALTH_TEMPLATE_NAME,
    goal: BROWSER_HEALTH_TEMPLATE_GOAL,
    execution_binding: 'steps',
    cases: [
      {
        id: BROWSER_HEALTH_CASE_ID,
        name: BROWSER_HEALTH_CASE_NAME,
        rows: BROWSER_HEALTH_ROWS.map((row) => ({
          id: row.id,
          values: { label: row.label, testid: row.testid, expected: row.expected },
        })),
        steps: [
          {
            id: 'open',
            uses: 'browser.open@1',
            role: 'reader',
            args: { path: '/selftest' },
            timeout_ms: 30_000,
          },
          {
            id: 'expand',
            uses: 'browser.click@1',
            role: 'reader',
            args: { role: 'button', name: '展开' },
            timeout_ms: 15_000,
          },
          {
            id: 'status',
            uses: 'browser.read@1',
            role: 'reader',
            args: { testid: { $: 'row.testid' } },
            timeout_ms: 15_000,
          },
        ],
        checks: [
          {
            id: 'status_text',
            actual: 'facts.status.text',
            op: 'eq',
            expected: { $: 'row.expected' },
            block: true,
          },
        ],
      },
    ],
  }
}

export interface ParsedBrowserHealthTemplate {
  name: string
  goal: string
  rows: BrowserHealthRow[]
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseBrowserHealthTemplate(
  spec: SuiteDefinition,
): ParsedBrowserHealthTemplate | null {
  const value: unknown = spec
  if (!isObject(value) || !Array.isArray(value.cases) || value.cases.length !== 1) {
    return null
  }
  const testCase = value.cases[0]
  if (
    !isObject(testCase) ||
    testCase.id !== BROWSER_HEALTH_CASE_ID ||
    !Array.isArray(testCase.rows) ||
    !Array.isArray(testCase.steps) ||
    testCase.steps.length !== 3
  ) {
    return null
  }
  const uses = testCase.steps.map((step) =>
    isObject(step) && typeof step.uses === 'string' ? step.uses : '',
  )
  if (uses.join(',') !== 'browser.open@1,browser.click@1,browser.read@1') {
    return null
  }
  const rows: BrowserHealthRow[] = []
  for (const row of testCase.rows) {
    if (!isObject(row) || typeof row.id !== 'string' || !isObject(row.values)) return null
    const { label, testid, expected } = row.values
    if (
      typeof label !== 'string' ||
      typeof testid !== 'string' ||
      typeof expected !== 'string'
    ) {
      return null
    }
    rows.push({ id: row.id, label, testid, expected })
  }
  if (rows.length === 0) return null
  return {
    name: typeof value.name === 'string' ? value.name : BROWSER_HEALTH_TEMPLATE_NAME,
    goal: typeof value.goal === 'string' ? value.goal : BROWSER_HEALTH_TEMPLATE_GOAL,
    rows,
  }
}

export function suiteRequiresBrowser(spec: SuiteDefinition): boolean {
  return spec.cases.some((testCase) =>
    (testCase.steps ?? []).some((step) => step.uses.startsWith('browser.')),
  )
}
