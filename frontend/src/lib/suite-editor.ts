import type { components } from '@/api/schema'
import type { SuiteDefinition } from '@/lib/exploration'
import {
  ASSISTANT_OUTCOME_EDIT_MODE,
  ASSISTANT_OUTCOME_OBJECT_COLUMNS,
  assistantOutcomeSpec,
  newAssistantOutcomeTemplateState,
} from './assistant-outcome-template.ts'
import { browserHealthTemplateSpec } from './browser-health-template.ts'
import { checklistSpec, newChecklistTemplateState } from './checklist-template.ts'

export type DraftSuiteDefinition = SuiteDefinition

export type ColumnType = 'text' | 'int' | 'bool'
export type EvidenceMode = 'steps' | 'external'
export type FactType = 'int' | 'bool' | 'str' | 'number' | 'scalar' | 'json'

export interface EditorSourceField {
  name: string
  type: string
}

export interface EditorSource {
  name: string
  fields: EditorSourceField[]
}

export interface EditorColumn {
  key: string
  type: ColumnType
  duplicateKey?: string
}

export interface EditorRow {
  id: string
  values: Record<string, string>
}

export interface EditorArgValue {
  source: 'literal' | 'row'
  literal: string
  rowKey: string
}

export interface EditorLocator {
  mode: 'role' | 'testid' | 'label' | 'placeholder'
  role: string
  name: EditorArgValue
  testid: EditorArgValue
  label: EditorArgValue
  placeholder: EditorArgValue
  nth: string
}

export interface EditorStep {
  id: string
  uses: string
  timeoutMs: string
  locator: EditorLocator
  args: Record<string, EditorArgValue>
  value: EditorArgValue
  optionType: 'value' | 'label'
  checked: EditorArgValue
  waitMode: 'target' | 'path'
  when?: { path: string; equals: string | number | boolean | null }
}

export interface EditorCheck {
  id: string
  actual: string
  op: 'eq' | 'gte' | 'lte'
  expectedSource: 'literal' | 'row'
  expectedLiteral: string
  expectedType: ColumnType
  expectedRowKey: string
  block: boolean
  dependsOnWindow?: boolean
  implicitWindow?: boolean
}

export interface EditorCase {
  id: string
  name: string
  mode: EvidenceMode
  columns: EditorColumn[]
  rows: EditorRow[]
  sources: EditorSource[]
  steps: EditorStep[]
  checks: EditorCheck[]
}

export interface SuiteEditorState {
  name: string
  goal: string
  binding?: 'steps' | 'external_sources'
  cases: EditorCase[]
  uiMode?: string
  uiMeta?: Record<string, unknown>
}

export interface EditorIssue {
  path: string
  message: string
}

export type TemplateKind = 'catalog-build' | 'browser-health' | 'assistant-outcome'

export const LOCAL_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/
const TESTID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/

export const HOSTED_ROLE_OPTIONS = [
  { value: 'button', label: '按钮' },
  { value: 'link', label: '链接' },
  { value: 'summary', label: '展开摘要' },
  { value: 'checkbox', label: '复选框' },
  { value: 'radio', label: '单选框' },
  { value: 'tab', label: '标签页' },
  { value: 'menuitem', label: '菜单项' },
  { value: 'textbox', label: '文本输入框' },
] as const

const HOSTED_ROLES = new Set<string>(HOSTED_ROLE_OPTIONS.map((option) => option.value))

export const COLUMN_LABELS: Record<string, string> = {
  system_id: '被测对象 ID',
  build_id: '被测版本 ID',
  expected_build: '期望版本号',
  label: '显示项',
  testid: '测试标识',
  expected: '期望显示',
  object: '业务对象',
}

export function columnLabel(key: string): string {
  return COLUMN_LABELS[key] ?? key
}

export const FIELD_LABELS: Record<string, string> = {
  object: '业务对象',
  claim_created: '助手是否声称创建',
  issued_count: '后台创建数量',
  count: '数量',
  status: '状态',
}

export function fieldLabel(key: string): string {
  return FIELD_LABELS[key] ?? key
}

export const COLUMN_TYPE_OPTIONS: { value: ColumnType; label: string }[] = [
  { value: 'text', label: '文本' },
  { value: 'int', label: '整数' },
  { value: 'bool', label: '是/否' },
]

export const FACT_TYPE_OPTIONS: { value: FactType; label: string }[] = [
  { value: 'str', label: '文本' },
  { value: 'int', label: '整数' },
  { value: 'bool', label: '是/否' },
  { value: 'number', label: '数值' },
  { value: 'scalar', label: '标量' },
  { value: 'json', label: 'JSON' },
]

const FACT_TYPES = new Set<string>(FACT_TYPE_OPTIONS.map((option) => option.value))

export function factTypeLabel(type: string): string {
  return FACT_TYPE_OPTIONS.find((option) => option.value === type)?.label ?? type
}

function factTypeToColumnType(type: string): ColumnType {
  if (type === 'int') return 'int'
  if (type === 'bool') return 'bool'
  return 'text'
}

function columnTypeLabel(type: ColumnType): string {
  return type === 'text' ? '文本' : type === 'int' ? '整数' : '是/否'
}

export type OutputDef = { name: string; label: string; type: ColumnType | 'scalar' | 'json' }
export type ArgDef = { name: string; label: string; type: ColumnType }

export interface OpDef {
  uses: string
  label: string
  editor: 'args' | 'locator' | 'fill' | 'select' | 'check' | 'wait'
  args: ArgDef[]
  outputs: OutputDef[]
  defaultTimeoutMs: number
  maxTimeoutMs: number
}

export const OPS: OpDef[] = [
  {
    uses: 'catalog.lookup@1',
    label: '按编号查询被测版本记录',
    editor: 'args',
    args: [
      { name: 'system_id', label: '被测对象 ID', type: 'text' },
      { name: 'build_id', label: '被测版本 ID', type: 'text' },
    ],
    outputs: [
      { name: 'found', label: '是否找到', type: 'bool' },
      { name: 'build', label: '登记版本', type: 'scalar' },
      { name: 'query', label: '查询范围', type: 'json' },
    ],
    defaultTimeoutMs: 10_000,
    maxTimeoutMs: 120_000,
  },
  {
    uses: 'browser.open@1',
    label: '打开站内路径',
    editor: 'args',
    args: [{ name: 'path', label: '站内路径', type: 'text' }],
    outputs: [{ name: 'url', label: '当前地址', type: 'text' }],
    defaultTimeoutMs: 30_000,
    maxTimeoutMs: 30_000,
  },
  {
    uses: 'browser.click@1',
    label: '点击控件',
    editor: 'locator',
    args: [],
    outputs: [{ name: 'clicked', label: '是否点击', type: 'bool' }],
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 15_000,
  },
  {
    uses: 'browser.read@1',
    label: '读取控件文字',
    editor: 'locator',
    args: [],
    outputs: [{ name: 'text', label: '读到的文字', type: 'text' }],
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 15_000,
  },
  {
    uses: 'browser.fill@1',
    label: '填写输入',
    editor: 'fill',
    args: [],
    outputs: [{ name: 'filled', label: '是否填写', type: 'bool' }],
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 15_000,
  },
  {
    uses: 'browser.press@1',
    label: '按键',
    editor: 'args',
    args: [{ name: 'key', label: '按键', type: 'text' }],
    outputs: [{ name: 'pressed', label: '是否按键', type: 'bool' }],
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 15_000,
  },
  {
    uses: 'browser.select@1',
    label: '选择下拉选项',
    editor: 'select',
    args: [],
    outputs: [{ name: 'selected', label: '是否选择', type: 'bool' }],
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 15_000,
  },
  {
    uses: 'browser.check@1',
    label: '勾选或取消勾选',
    editor: 'check',
    args: [],
    outputs: [{ name: 'checked', label: '是否勾选', type: 'bool' }],
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 15_000,
  },
  {
    uses: 'browser.hover@1',
    label: '悬停控件',
    editor: 'locator',
    args: [],
    outputs: [{ name: 'hovered', label: '是否悬停', type: 'bool' }],
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 15_000,
  },
  {
    uses: 'browser.wait@1',
    label: '等待控件或路径',
    editor: 'wait',
    args: [],
    outputs: [{ name: 'waited', label: '是否完成', type: 'bool' }],
    defaultTimeoutMs: 15_000,
    maxTimeoutMs: 15_000,
  },
  {
    uses: 'build.field@1',
    label: '读取被测版本字段',
    editor: 'args',
    args: [{ name: 'field', label: '字段名', type: 'text' }],
    outputs: [{ name: 'text', label: '字段内容', type: 'text' }],
    defaultTimeoutMs: 10_000,
    maxTimeoutMs: 120_000,
  },
  {
    uses: 'text.inspect@1',
    label: '检查文本',
    editor: 'args',
    args: [{ name: 'text', label: '文本', type: 'text' }],
    outputs: [
      { name: 'present', label: '是否非空', type: 'bool' },
      { name: 'length', label: '长度', type: 'int' },
    ],
    defaultTimeoutMs: 10_000,
    maxTimeoutMs: 120_000,
  },
]

export function getOp(uses: string): OpDef | undefined {
  return OPS.find((op) => op.uses === uses)
}

export function getOutputType(uses: string, output: string): OutputDef['type'] | null {
  return getOp(uses)?.outputs.find((item) => item.name === output)?.type ?? null
}

export function emptyArg(): EditorArgValue {
  return { source: 'literal', literal: '', rowKey: '' }
}

export function defaultLocator(): EditorLocator {
  return {
    mode: 'role',
    role: 'button',
    name: emptyArg(),
    testid: emptyArg(),
    label: emptyArg(),
    placeholder: emptyArg(),
    nth: '',
  }
}

export function newEditorStep(uses = 'browser.open@1'): EditorStep {
  const op = getOp(uses)
  const args: Record<string, EditorArgValue> = {}
  for (const arg of op?.args ?? []) {
    args[arg.name] = emptyArg()
  }
  if (op?.editor === 'wait') {
    args.path = emptyArg()
  }
  return {
    id: '',
    uses,
    timeoutMs: String(op?.defaultTimeoutMs ?? 15_000),
    locator: defaultLocator(),
    args,
    value: emptyArg(),
    optionType: 'value',
    checked: { source: 'literal', literal: 'true', rowKey: '' },
    waitMode: 'target',
  }
}

export function newEditorCheck(
  uses = 'browser.open@1',
  stepId = '',
  id = '',
): EditorCheck {
  const op = getOp(uses)
  const first = op?.outputs[0]
  const type: ColumnType =
    first?.type === 'bool' ? 'bool' : first?.type === 'int' ? 'int' : 'text'
  return {
    id,
    actual: first && stepId ? `facts.${stepId}.${first.name}` : '',
    op: 'eq',
    expectedSource: 'literal',
    expectedLiteral: type === 'bool' ? 'true' : type === 'int' ? '0' : '',
    expectedType: type,
    expectedRowKey: '',
    block: true,
  }
}

function suggestUniqueId(prefix: string, existing: string[]): string {
  const used = new Set(existing)
  let index = 1
  while (used.has(`${prefix}-${index}`)) index += 1
  return `${prefix}-${index}`
}

export function newEditorRow(caseItem: EditorCase): EditorRow {
  const values: Record<string, string> = {}
  for (const column of caseItem.columns) values[column.key] = ''
  return {
    id: suggestUniqueId(
      'sample',
      caseItem.rows.map((row) => row.id),
    ),
    values,
  }
}

export function newEditorCase(existing: EditorCase[]): EditorCase {
  const id = suggestUniqueId(
    'case',
    existing.map((item) => item.id),
  )
  const caseItem: EditorCase = {
    id,
    name: '新用例',
    mode: 'steps',
    columns: [{ key: 'input', type: 'text' }],
    rows: [],
    sources: [],
    steps: [],
    checks: [],
  }
  caseItem.rows = [newEditorRow(caseItem)]
  const step = newEditorStep()
  step.id = 'step-1'
  caseItem.steps = [step]
  caseItem.checks = [newEditorCheck(step.uses, step.id, 'check-1')]
  return caseItem
}

export function newBlankCase(existing: EditorCase[]): EditorCase {
  return {
    id: suggestUniqueId(
      'case',
      existing.map((item) => item.id),
    ),
    name: '新用例',
    mode: 'steps',
    columns: [{ key: 'input', type: 'text' }],
    rows: [],
    sources: [],
    steps: [],
    checks: [],
  }
}

export function newExternalSource(existing: EditorSource[]): EditorSource {
  return {
    name: suggestUniqueId(
      'source',
      existing.map((source) => source.name),
    ),
    fields: [{ name: 'value', type: 'int' }],
  }
}

export function newExternalField(source: EditorSource): EditorSourceField {
  return {
    name: suggestUniqueId(
      'field',
      source.fields.map((field) => field.name),
    ),
    type: 'int',
  }
}

export function newExternalCase(existing: EditorCase[]): EditorCase {
  const id = suggestUniqueId(
    'case',
    existing.map((item) => item.id),
  )
  const caseItem: EditorCase = {
    id,
    name: '外部取证用例',
    mode: 'external',
    columns: [{ key: 'object', type: 'text' }],
    rows: [],
    sources: [],
    steps: [],
    checks: [],
  }
  caseItem.rows = [newEditorRow(caseItem)]
  return caseItem
}

export function newExternalCheck(caseItem: EditorCase, id: string): EditorCheck {
  const source = caseItem.sources[0]
  const field = source?.fields[0]
  const type = field ? factTypeToColumnType(field.type) : 'int'
  return {
    id,
    actual: source && field ? `facts.${source.name}.${field.name}` : '',
    op: 'eq',
    expectedSource: 'literal',
    expectedLiteral: type === 'bool' ? 'true' : type === 'int' ? '0' : '',
    expectedType: type,
    expectedRowKey: '',
    block: true,
  }
}

function scalarToRaw(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  return String(value)
}

function inferColumnType(value: unknown, fallback: ColumnType = 'text'): ColumnType {
  if (typeof value === 'boolean') return 'bool'
  if (typeof value === 'number') return 'int'
  if (typeof value === 'string') return fallback
  return fallback
}

function isVarRef(value: unknown): value is { $: string } {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 1 &&
    typeof (value as { $?: unknown }).$ === 'string'
  )
}

function argFromRaw(value: unknown): EditorArgValue {
  if (isVarRef(value)) {
    const ref = value.$
    if (ref.startsWith('row.')) {
      return { source: 'row', literal: '', rowKey: ref.slice(4) }
    }
    return { source: 'literal', literal: ref, rowKey: '' }
  }
  return { source: 'literal', literal: scalarToRaw(value), rowKey: '' }
}

function stepFromSpec(raw: components['schemas']['Step']): EditorStep {
  const op = getOp(raw.uses)
  const base = newEditorStep(raw.uses)
  base.id = raw.id
  base.timeoutMs = String(raw.timeout_ms)
  if (raw.when) {
    base.when = { path: raw.when.path, equals: raw.when.equals }
  }
  const args = raw.args as Record<string, unknown>
  if (op?.editor === 'wait' && 'path' in args && !('role' in args)) {
    base.waitMode = 'path'
    base.args.path = argFromRaw(args.path)
    return base
  }
  for (const key of ['role', 'name', 'testid', 'label', 'placeholder', 'nth']) {
    if (key in args) {
      const value = args[key]
      if (key === 'role') base.locator.role = scalarToRaw(value)
      else if (key === 'name') base.locator.name = argFromRaw(value)
      else if (key === 'testid') base.locator.testid = argFromRaw(value)
      else if (key === 'label') base.locator.label = argFromRaw(value)
      else if (key === 'placeholder') base.locator.placeholder = argFromRaw(value)
      else if (key === 'nth') base.locator.nth = scalarToRaw(value)
    }
  }
  if ('testid' in args) base.locator.mode = 'testid'
  else if ('label' in args) base.locator.mode = 'label'
  else if ('placeholder' in args) base.locator.mode = 'placeholder'
  else if ('role' in args || 'name' in args) base.locator.mode = 'role'
  if (op?.editor === 'fill') {
    base.value = argFromRaw(args.value)
  } else if (op?.editor === 'select') {
    if ('option_label' in args) {
      base.optionType = 'label'
      base.value = argFromRaw(args.option_label)
    } else {
      base.optionType = 'value'
      base.value = argFromRaw(args.value)
    }
  } else if (op?.editor === 'check') {
    base.checked = argFromRaw(args.checked)
  } else if (op?.editor === 'args') {
    for (const arg of op.args) {
      if (arg.name in args) base.args[arg.name] = argFromRaw(args[arg.name])
    }
  }
  return base
}

function checkFromSpec(
  raw: components['schemas']['ValueCheck'] | components['schemas']['ScoreCheck'],
): EditorCheck | null {
  if (raw.op === 'score') return null
  const check: EditorCheck = {
    id: raw.id,
    actual: raw.actual,
    op: raw.op,
    expectedSource: 'literal',
    expectedLiteral: '',
    expectedType: 'text',
    expectedRowKey: '',
    block: raw.block,
    ...('depends_on_window' in raw &&
    (raw.depends_on_window === true || raw.depends_on_window === false)
      ? { dependsOnWindow: raw.depends_on_window }
      : {}),
  }
  if (isVarRef(raw.expected)) {
    const ref = raw.expected.$
    if (ref.startsWith('row.')) {
      check.expectedSource = 'row'
      check.expectedRowKey = ref.slice(4)
    } else {
      check.expectedLiteral = ref
    }
  } else if (typeof raw.expected === 'boolean') {
    check.expectedType = 'bool'
    check.expectedLiteral = raw.expected ? 'true' : 'false'
  } else if (typeof raw.expected === 'number') {
    check.expectedType = 'int'
    check.expectedLiteral = String(raw.expected)
  } else {
    check.expectedType = 'text'
    check.expectedLiteral = scalarToRaw(raw.expected)
  }
  return check
}

function columnsFromUi(ui: unknown, index: number): EditorColumn[] | null {
  if (ui === null || typeof ui !== 'object') return null
  const columns = (ui as { columns?: unknown }).columns
  if (!Array.isArray(columns) || !Array.isArray(columns[index])) return null
  const raw = columns[index] as unknown[]
  const result: EditorColumn[] = []
  for (const item of raw) {
    if (
      item !== null &&
      typeof item === 'object' &&
      typeof (item as { key?: unknown }).key === 'string' &&
      ['text', 'int', 'bool'].includes((item as { type?: unknown }).type as string)
    ) {
      result.push({
        key: (item as { key: string }).key,
        type: (item as { type: ColumnType }).type,
      })
    }
  }
  return result
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseUi(value: unknown): {
  uiMode?: string
  uiMeta?: Record<string, unknown>
} {
  if (!isRecord(value)) return {}
  const { mode, columns: _columns, ...extra } = value
  const uiMode = typeof mode === 'string' ? mode : undefined
  const uiMeta = Object.keys(extra).length > 0 ? extra : undefined
  return {
    ...(uiMode === undefined ? {} : { uiMode }),
    ...(uiMeta === undefined ? {} : { uiMeta }),
  }
}

function sourcesFromSpec(raw: unknown): EditorSource[] {
  if (!isRecord(raw)) return []
  const sources: EditorSource[] = []
  for (const [name, fields] of Object.entries(raw)) {
    if (!isRecord(fields)) continue
    const parsedFields: EditorSourceField[] = []
    for (const [fieldName, fieldType] of Object.entries(fields)) {
      if (typeof fieldType === 'string') {
        parsedFields.push({ name: fieldName, type: fieldType })
      }
    }
    sources.push({ name, fields: parsedFields })
  }
  return sources
}

function isLegacyAssistantCaseShape(caseItem: EditorCase): boolean {
  if (caseItem.steps.length > 0 || caseItem.sources.length !== 2) return false
  const assistant = caseItem.sources.find((source) => source.name === 'assistant')
  const business = caseItem.sources.find((source) => source.name === 'business')
  if (!assistant || !business) return false
  return (
    assistant.fields.length === 1 &&
    assistant.fields[0].name === 'claim_created' &&
    assistant.fields[0].type === 'bool' &&
    business.fields.length === 1 &&
    business.fields[0].name === 'issued_count' &&
    business.fields[0].type === 'int'
  )
}

function isLegacyAssistantCheckShape(check: EditorCheck): boolean {
  return (
    check.id === 'created_once' &&
    check.actual === 'facts.business.issued_count' &&
    check.op === 'eq' &&
    check.expectedSource === 'literal' &&
    check.expectedType === 'int' &&
    check.expectedLiteral === '1' &&
    check.block === true
  )
}

function isLegacyAssistantWindowShape(caseItem: EditorCase, check: EditorCheck): boolean {
  return isLegacyAssistantCaseShape(caseItem) && isLegacyAssistantCheckShape(check)
}

export function isImplicitWindowProtected(caseItem: EditorCase, check: EditorCheck): boolean {
  return isLegacyAssistantWindowShape(caseItem, check)
}

function rawCheckHadWindow(raw: unknown): boolean {
  return isRecord(raw) && 'depends_on_window' in raw
}

export function editorStateFromSpec(spec: unknown, ui?: unknown): SuiteEditorState {
  const value = (spec ?? {}) as Partial<SuiteDefinition>
  const cases = Array.isArray(value.cases) ? value.cases : []
  const binding =
    value.execution_binding === 'steps' || value.execution_binding === 'external_sources'
      ? value.execution_binding
      : undefined
  return {
    name: typeof value.name === 'string' ? value.name : '',
    goal: typeof value.goal === 'string' ? value.goal : '',
    ...(binding ? { binding } : {}),
    ...parseUi(ui),
    cases: cases.map((rawCase, index): EditorCase => {
      const rows = Array.isArray(rawCase.rows) ? rawCase.rows : []
      let columns = columnsFromUi(ui, index)
      if (columns === null) {
        const inferred = new Map<string, ColumnType>()
        for (const row of rows) {
          for (const [key, cell] of Object.entries(row.values ?? {})) {
            if (!inferred.has(key) || (cell !== null && cell !== '')) {
              inferred.set(key, inferColumnType(cell, inferred.get(key) ?? 'text'))
            }
          }
        }
        columns = Array.from(inferred, ([key, type]) => ({ key, type }))
      }
      const columnKeys = new Set(columns.map((column) => column.key))
      // Keep any row keys missing from metadata so editor round-trips values.
      for (const row of rows) {
        for (const key of Object.keys(row.values ?? {})) {
          if (!columnKeys.has(key)) {
            columns.push({ key, type: inferColumnType(row.values[key]) })
            columnKeys.add(key)
          }
        }
      }
      const editorRows: EditorRow[] = rows.map((row) => {
        const values: Record<string, string> = {}
        for (const column of columns!) {
          values[column.key] = scalarToRaw(row.values?.[column.key])
        }
        return { id: row.id, values }
      })
      const rawSteps = Array.isArray(rawCase.steps) ? rawCase.steps : []
      const steps = rawSteps.map(stepFromSpec)
      const sources = sourcesFromSpec((rawCase as { sources?: unknown }).sources)
      const rawChecks = Array.isArray(rawCase.checks) ? rawCase.checks : []
      const checks = rawChecks
        .map(checkFromSpec)
        .filter((item): item is EditorCheck => item !== null)
      const caseItem: EditorCase = {
        id: rawCase.id,
        name: rawCase.name,
        mode: sources.length > 0 ? 'external' : 'steps',
        columns,
        rows: editorRows,
        sources,
        steps,
        checks,
      }
      if (isLegacyAssistantCaseShape(caseItem)) {
        let checkCursor = 0
        rawChecks.forEach((rawCheck) => {
          const parsed = checkFromSpec(rawCheck)
          if (parsed === null) return
          const check = caseItem.checks[checkCursor]
          checkCursor += 1
          if (check && !rawCheckHadWindow(rawCheck) && isLegacyAssistantCheckShape(check)) {
            check.implicitWindow = true
          }
        })
      }
      return caseItem
    }),
  }
}

export function templateSuiteState(kind: TemplateKind): SuiteEditorState {
  if (kind === 'assistant-outcome') {
    const spec = assistantOutcomeSpec(newAssistantOutcomeTemplateState())
    const columns = ASSISTANT_OUTCOME_OBJECT_COLUMNS.map((items) =>
      items.map((column) => ({ key: column.key, type: column.type })),
    )
    return editorStateFromSpec(spec, {
      mode: ASSISTANT_OUTCOME_EDIT_MODE,
      columns,
    })
  }
  const spec =
    kind === 'browser-health'
      ? browserHealthTemplateSpec()
      : checklistSpec(newChecklistTemplateState())
  return { ...editorStateFromSpec(spec), uiMode: 'suite-editor' }
}

export function autoSuiteName(goal: string): string {
  const line = goal.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return line ? line.slice(0, 40) : '新测试集'
}

export function goalSuiteState(goal: string): SuiteEditorState {
  return {
    name: autoSuiteName(goal),
    goal: goal.trim(),
    binding: 'steps',
    cases: [],
    uiMode: 'suite-editor',
  }
}

function containsUnsupportedRef(value: unknown): boolean {
  if (isVarRef(value)) {
    return !value.$.startsWith('row.')
  }
  if (Array.isArray(value)) return value.some(containsUnsupportedRef)
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsUnsupportedRef)
  }
  return false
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

function editorSpecSupported(spec: SuiteDefinition, allowEmptyCases: boolean): boolean {
  if (!spec || typeof spec !== 'object') return false
  if (!Array.isArray(spec.cases) || (!allowEmptyCases && spec.cases.length === 0)) return false
  if (typeof spec.name !== 'string' || typeof spec.goal !== 'string') return false
  if (spec.execution_binding !== 'steps' && spec.execution_binding !== 'external_sources') {
    return false
  }
  for (const testCase of spec.cases) {
    if (testCase.sources !== undefined) {
      if (!isRecord(testCase.sources)) return false
      for (const fields of Object.values(testCase.sources)) {
        if (!isRecord(fields)) return false
        for (const type of Object.values(fields)) {
          if (typeof type !== 'string' || !FACT_TYPES.has(type)) return false
        }
      }
    }
    const steps = testCase.steps ?? []
    if (steps.length === 0 && Object.keys(testCase.sources ?? {}).length === 0) return false
    for (const step of steps) {
      if (!getOp(step.uses)) return false
      if (containsUnsupportedRef(step.args)) return false
    }
    for (const check of testCase.checks) {
      if (check.op === 'score') return false
      if (containsUnsupportedRef(check.expected)) return false
    }
  }
  return true
}

export function canEditWithSuiteEditor(spec: SuiteDefinition): boolean {
  return editorSpecSupported(spec, false) && losslessEditorRoundtrip(spec)
}

function losslessEditorRoundtrip(spec: SuiteDefinition, ui?: unknown): boolean {
  try {
    const state = editorStateFromSpec(spec, ui)
    return canonicalJson(buildSpec(state, null)) === canonicalJson(spec)
  } catch {
    return false
  }
}

export function canEditDraftContent(content: unknown): boolean {
  if (content === null || typeof content !== 'object') return false
  const value = content as { spec?: unknown; ui?: unknown }
  const spec = value.spec as SuiteDefinition
  if (!spec || typeof spec !== 'object') return false
  if (value.ui !== undefined && value.ui !== null && !isRecord(value.ui)) return false
  return (
    editorSpecSupported(spec, true) &&
    losslessEditorRoundtrip(spec, value.ui) &&
    draftUiEditable(spec, value.ui)
  )
}

function draftUiEditable(spec: SuiteDefinition, ui: unknown): boolean {
  if (!isRecord(ui)) return true
  if ('mode' in ui && typeof ui.mode !== 'string') return false
  if (!('columns' in ui)) return true
  if (!Array.isArray(ui.columns)) return false
  const state = editorStateFromSpec(spec, ui)
  const expected = state.cases.map((caseItem) =>
    caseItem.columns.map((column) => ({ key: column.key, type: column.type })),
  )
  return canonicalJson(ui.columns) === canonicalJson(expected)
}

function cellScalar(
  raw: string,
  type: ColumnType,
  path: string,
  issues: EditorIssue[] | null,
): string | number | boolean {
  if (type === 'int') {
    const trimmed = raw.trim()
    const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
    if (!Number.isSafeInteger(parsed)) {
      issues?.push({ path, message: '请输入整数' })
      return raw
    }
    return parsed
  }
  if (type === 'bool') {
    if (raw === 'true') return true
    if (raw === 'false') return false
    issues?.push({ path, message: '请选择是或否' })
    return false
  }
  if (raw.trim() === '') {
    issues?.push({ path, message: '请填写样例字段值' })
  }
  return raw
}

function argLiteralToRaw(
  arg: EditorArgValue,
  type: ColumnType,
  path: string,
  issues: EditorIssue[] | null,
): unknown {
  if (type === 'bool') {
    if (arg.literal === 'true') return true
    if (arg.literal === 'false') return false
    issues?.push({ path, message: '请选择 true 或 false' })
    return arg.literal
  }
  if (type === 'int') {
    const trimmed = arg.literal.trim()
    const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
    if (!Number.isSafeInteger(parsed)) {
      issues?.push({ path, message: '请输入整数' })
      return arg.literal
    }
    return parsed
  }
  if (arg.literal.trim() === '') {
    issues?.push({ path, message: '请填写该参数，或改为引用样例字段' })
  }
  return arg.literal
}

function compileArg(
  arg: EditorArgValue,
  type: ColumnType,
  caseItem: EditorCase,
  path: string,
  issues: EditorIssue[] | null,
): unknown {
  if (arg.source === 'row') {
    const key = arg.rowKey.trim()
    if (!key) {
      issues?.push({ path, message: '请选择要引用的样例字段' })
      return { $: 'row.' }
    }
    const column = caseItem.columns.find((item) => item.key === key)
    if (!column) {
      issues?.push({ path, message: `引用的样例字段不存在：${key}` })
    } else if (column.type !== type) {
      issues?.push({
        path,
        message: `引用的样例字段 ${columnLabel(key)} 类型应为 ${
          type === 'text' ? '文本' : type === 'int' ? '整数' : '是/否'
        }`,
      })
    }
    return { $: `row.${key}` }
  }
  return argLiteralToRaw(arg, type, path, issues)
}

function compileLocator(
  locator: EditorLocator,
  caseItem: EditorCase,
  path: string,
  issues: EditorIssue[] | null,
): Record<string, unknown> {
  const args: Record<string, unknown> = {}
  const locatorPath = `${path}.locator`
  if (locator.mode === 'role') {
    if (!HOSTED_ROLES.has(locator.role)) {
      issues?.push({ path: locatorPath, message: '请选择支持的控件角色' })
    }
    if (locator.name.source === 'literal' && locator.name.literal.trim() === '') {
      issues?.push({ path: locatorPath, message: '请填写控件名称' })
    }
    args.role = locator.role
    args.name = compileArg(locator.name, 'text', caseItem, locatorPath, issues)
  } else if (locator.mode === 'testid') {
    if (
      locator.testid.source === 'literal' &&
      !TESTID_PATTERN.test(locator.testid.literal.trim())
    ) {
      issues?.push({ path: locatorPath, message: '测试标识格式无效' })
    }
    args.testid = compileArg(locator.testid, 'text', caseItem, locatorPath, issues)
  } else if (locator.mode === 'label') {
    if (locator.label.source === 'literal' && locator.label.literal.trim() === '') {
      issues?.push({ path: locatorPath, message: '请填写控件标签' })
    }
    args.label = compileArg(locator.label, 'text', caseItem, locatorPath, issues)
  } else {
    if (locator.placeholder.source === 'literal' && locator.placeholder.literal.trim() === '') {
      issues?.push({ path: locatorPath, message: '请填写占位符' })
    }
    args.placeholder = compileArg(locator.placeholder, 'text', caseItem, locatorPath, issues)
  }
  if (locator.nth.trim() !== '') {
    const parsed = /^\d+$/.test(locator.nth.trim()) ? Number(locator.nth.trim()) : Number.NaN
    if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 9999) {
      issues?.push({ path: locatorPath, message: '“第几个”需为 0 到 9999 的整数' })
    } else {
      args.nth = parsed
    }
  }
  return args
}

function compileStep(
  step: EditorStep,
  caseItem: EditorCase,
  path: string,
  issues: EditorIssue[] | null,
): Record<string, unknown> {
  const op = getOp(step.uses)
  if (!op) {
    issues?.push({ path: `${path}.uses`, message: `不支持的步骤动作：${step.uses}` })
    return {}
  }
  const args: Record<string, unknown> = {}
  if (op.editor === 'args') {
    for (const argDef of op.args) {
      args[argDef.name] = compileArg(
        step.args[argDef.name] ?? emptyArg(),
        argDef.type,
        caseItem,
        `${path}.args.${argDef.name}`,
        issues,
      )
    }
  } else if (op.editor === 'wait' && step.waitMode === 'path') {
    args.path = compileArg(
      step.args.path ?? emptyArg(),
      'text',
      caseItem,
      `${path}.args.path`,
      issues,
    )
  } else {
    Object.assign(args, compileLocator(step.locator, caseItem, path, issues))
    if (op.editor === 'fill') {
      args.value = compileArg(step.value, 'text', caseItem, `${path}.value`, issues)
    } else if (op.editor === 'select') {
      const key = step.optionType === 'label' ? 'option_label' : 'value'
      args[key] = compileArg(step.value, 'text', caseItem, `${path}.value`, issues)
    } else if (op.editor === 'check') {
      args.checked = compileArg(step.checked, 'bool', caseItem, `${path}.checked`, issues)
    }
  }
  const timeout = /^\d+$/.test(step.timeoutMs.trim()) ? Number(step.timeoutMs.trim()) : Number.NaN
  if (!Number.isSafeInteger(timeout) || timeout < 100 || timeout > op.maxTimeoutMs) {
    issues?.push({
      path: `${path}.timeout`,
      message: `超时需为 100 到 ${op.maxTimeoutMs} 之间的整数`,
    })
  }
  const wire: Record<string, unknown> = {
    id: step.id,
    uses: step.uses,
    role: 'reader',
    args,
    timeout_ms: Number.isFinite(timeout) ? timeout : op.defaultTimeoutMs,
  }
  if (step.when) {
    wire.when = { path: step.when.path, equals: step.when.equals }
  }
  return wire
}

function resolveActualField(
  caseItem: EditorCase,
  actual: string,
  issues: EditorIssue[] | null,
  path: string,
): { sourceType: string | null; outputType: OutputDef['type'] | null } {
  const parts = actual.split('.')
  const external = caseItem.sources.length > 0
  if (parts.length !== 3 || parts[0] !== 'facts') {
    issues?.push({
      path: `${path}.actual`,
      message: external ? '请选择要读取的外部来源字段' : '请选择要读取的步骤输出',
    })
    return { sourceType: null, outputType: null }
  }
  const source = caseItem.sources.find((item) => item.name === parts[1])
  if (source) {
    const field = source.fields.find((item) => item.name === parts[2])
    if (!field) {
      issues?.push({ path: `${path}.actual`, message: `来源 ${parts[1]} 没有声明字段 ${parts[2]}` })
      return { sourceType: null, outputType: null }
    }
    if (caseItem.steps.length > 0) {
      issues?.push({
        path: `${path}.sources`,
        message: '同一用例不能同时声明步骤和外部事实来源',
      })
    }
    return { sourceType: field.type, outputType: null }
  }
  if (external && caseItem.steps.length === 0) {
    issues?.push({ path: `${path}.actual`, message: `未声明的来源：${parts[1]}` })
    return { sourceType: null, outputType: null }
  }
  const step = caseItem.steps.find((item) => item.id === parts[1])
  if (!step) {
    issues?.push({ path: `${path}.actual`, message: `步骤不存在：${parts[1]}` })
    return { sourceType: null, outputType: null }
  }
  const op = getOp(step.uses)
  const output = op?.outputs.find((item) => item.name === parts[2])
  if (!output) {
    issues?.push({ path: `${path}.actual`, message: '该步骤没有这个输出字段' })
    return { sourceType: null, outputType: null }
  }
  return { sourceType: null, outputType: output.type }
}

function compileCheck(
  check: EditorCheck,
  caseItem: EditorCase,
  path: string,
  issues: EditorIssue[] | null,
): Record<string, unknown> {
  const { sourceType, outputType } = resolveActualField(caseItem, check.actual, issues, path)
  const expectedColumnType =
    sourceType === 'int'
      ? 'int'
      : sourceType === 'bool'
        ? 'bool'
        : sourceType === 'str'
          ? 'text'
          : null
  const expectedLabel = sourceType !== null ? '来源字段' : '步骤输出'
  if (sourceType !== null && check.op !== 'eq' && sourceType !== 'int') {
    issues?.push({ path: `${path}.actual`, message: '大小比较只支持整数来源字段' })
  }
  let expected: unknown
  if (check.expectedSource === 'row') {
    const key = check.expectedRowKey.trim()
    if (!key) {
      issues?.push({ path: `${path}.expected`, message: '请选择要引用的样例字段' })
    } else {
      const column = caseItem.columns.find((item) => item.key === key)
      if (!column) {
        issues?.push({ path: `${path}.expected`, message: `引用的样例字段不存在：${key}` })
      }
      if (check.op !== 'eq' && column?.type !== 'int') {
        issues?.push({ path: `${path}.expected`, message: '大小比较只支持整数样例字段' })
      }
      const referenceType = expectedColumnType ?? (outputType === 'scalar' || outputType === 'json' ? null : outputType)
      if (column && referenceType && column.type !== referenceType) {
        issues?.push({
          path: `${path}.expected`,
          message: `该${expectedLabel}是${columnTypeLabel(referenceType)}，引用的样例字段类型不匹配`,
        })
      }
    }
    expected = { $: `row.${key}` }
  } else {
    if (check.expectedType === 'bool') {
      if (check.expectedLiteral !== 'true' && check.expectedLiteral !== 'false') {
        issues?.push({ path: `${path}.expected`, message: '请选择 true 或 false' })
        expected = check.expectedLiteral
      } else {
        expected = check.expectedLiteral === 'true'
      }
    } else if (check.expectedType === 'int') {
      const trimmed = check.expectedLiteral.trim()
      const parsed = /^-?\d+$/.test(trimmed) ? Number(trimmed) : Number.NaN
      if (!Number.isSafeInteger(parsed)) {
        issues?.push({ path: `${path}.expected`, message: '请输入整数' })
        expected = check.expectedLiteral
      } else {
        expected = parsed
      }
    } else {
      expected = check.expectedLiteral
    }
    if (check.op !== 'eq' && check.expectedType !== 'int') {
      issues?.push({ path: `${path}.expected`, message: '大小比较的预期必须是整数' })
    }
    const referenceType = expectedColumnType ?? (outputType === 'scalar' || outputType === 'json' ? null : outputType)
    if (referenceType && referenceType !== check.expectedType) {
      issues?.push({
        path: `${path}.expected`,
        message: `该${expectedLabel}是${columnTypeLabel(referenceType)}，预期类型不匹配`,
      })
    }
  }
  let dependsOnWindow = check.dependsOnWindow
  if (isLegacyAssistantWindowShape(caseItem, check)) {
    if (dependsOnWindow === false) dependsOnWindow = true
  } else if (check.implicitWindow === true && dependsOnWindow === undefined) {
    dependsOnWindow = true
  }
  return {
    id: check.id,
    actual: check.actual,
    op: check.op,
    expected,
    block: check.block,
    ...(dependsOnWindow !== undefined ? { depends_on_window: dependsOnWindow } : {}),
  }
}

function buildSpec(
  state: SuiteEditorState,
  issues: EditorIssue[] | null,
): DraftSuiteDefinition {
  if (state.name.trim() === '') issues?.push({ path: 'name', message: '请填写测试集名称' })
  if (state.goal.trim() === '') issues?.push({ path: 'goal', message: '请填写业务任务' })
  if (state.cases.length === 0) issues?.push({ path: 'cases', message: '至少需要一个用例' })
  const allExternal = state.cases.every(
    (caseItem) => caseItem.mode === 'external' || caseItem.sources.length > 0,
  )
  const allSteps = state.cases.every(
    (caseItem) => caseItem.mode === 'steps' && caseItem.sources.length === 0,
  )
  if (state.cases.length > 0 && !allExternal && !allSteps) {
    issues?.push({
      path: 'cases',
      message: '不能用同一个自动执行计划混合执行步骤和外部来源用例',
    })
  }
  let binding: 'steps' | 'external_sources' =
    state.binding ?? (allExternal && state.cases.length > 0 ? 'external_sources' : 'steps')
  if (state.cases.length > 0) {
    if (allExternal && binding === 'steps') binding = 'external_sources'
    else if (allSteps && binding === 'external_sources') binding = 'steps'
  }
  const seenCases = new Set<string>()
  const cases = state.cases.map((caseItem, caseIndex) => {
    const prefix = `cases.${caseIndex}`
    const caseId = caseItem.id.trim()
    if (!caseId) {
      issues?.push({ path: `${prefix}.id`, message: '请填写用例 ID' })
    } else if (!LOCAL_ID_PATTERN.test(caseId)) {
      issues?.push({
        path: `${prefix}.id`,
        message: '用例 ID 需以字母开头，仅包含字母、数字、下划线或短横线',
      })
    } else if (seenCases.has(caseId)) {
      issues?.push({ path: `${prefix}.id`, message: `重复的用例 ID：${caseId}` })
    }
    seenCases.add(caseId)
    if (caseItem.name.trim() === '') {
      issues?.push({ path: `${prefix}.name`, message: '请填写用例名称' })
    }

    const seenColumns = new Set<string>()
    const columns = caseItem.columns.map((column, columnIndex) => {
      const columnPath = `${prefix}.columns.${columnIndex}`
      const key = column.key.trim()
      if (!key) {
        issues?.push({ path: columnPath, message: '请填写列字段名' })
      } else if (!LOCAL_ID_PATTERN.test(key)) {
        issues?.push({
          path: columnPath,
          message: '列字段名需以字母开头，仅包含字母、数字、下划线或短横线',
        })
      } else if (column.duplicateKey !== undefined) {
        issues?.push({ path: columnPath, message: `重复的列字段名：${column.duplicateKey}` })
      } else if (seenColumns.has(key)) {
        issues?.push({ path: columnPath, message: `重复的列字段名：${key}` })
      }
      seenColumns.add(key)
      return { ...column, key }
    })
    const columnKeys = new Set(columns.map((column) => column.key))

    if (caseItem.rows.length === 0) {
      issues?.push({ path: `${prefix}.rows`, message: '至少需要一个样例输入' })
    }
    const seenRows = new Set<string>()
    const rows = caseItem.rows.map((row, rowIndex) => {
      const rowPath = `${prefix}.rows.${rowIndex}`
      const rowId = row.id.trim()
      if (!rowId) {
        issues?.push({ path: `${rowPath}.id`, message: '请填写样例 ID' })
      } else if (!LOCAL_ID_PATTERN.test(rowId)) {
        issues?.push({
          path: `${rowPath}.id`,
          message: '样例 ID 需以字母开头，仅包含字母、数字、下划线或短横线',
        })
      } else if (seenRows.has(rowId)) {
        issues?.push({ path: `${rowPath}.id`, message: `重复的样例 ID：${rowId}` })
      }
      seenRows.add(rowId)
      const values: Record<string, string | number | boolean> = {}
      for (const column of columns) {
        values[column.key] = cellScalar(
          row.values[column.key] ?? '',
          column.type,
          `${rowPath}.values.${column.key}`,
          issues,
        )
      }
      return { id: rowId, values }
    })

    const seenSources = new Set<string>()
    const sources: Record<string, Record<string, string>> = {}
    caseItem.sources.forEach((source, sourceIndex) => {
      const sourcePath = `${prefix}.sources.${sourceIndex}`
      const sourceName = source.name.trim()
      if (!sourceName) {
        issues?.push({ path: sourcePath, message: '请填写来源名' })
      } else if (!LOCAL_ID_PATTERN.test(sourceName)) {
        issues?.push({
          path: sourcePath,
          message: '来源名需以字母开头，仅包含字母、数字、下划线或短横线',
        })
      } else if (seenSources.has(sourceName)) {
        issues?.push({ path: sourcePath, message: `重复的来源名：${sourceName}` })
      }
      seenSources.add(sourceName)
      if (source.fields.length === 0) {
        issues?.push({ path: sourcePath, message: `来源 ${sourceName || sourceIndex + 1} 至少声明一个字段` })
      }
      const fields: Record<string, string> = {}
      const seenFields = new Set<string>()
      source.fields.forEach((field, fieldIndex) => {
        const fieldPath = `${sourcePath}.fields.${fieldIndex}`
        const fieldName = field.name.trim()
        const fieldType = field.type.trim()
        if (!fieldName) {
          issues?.push({ path: fieldPath, message: '请填写字段名' })
        } else if (!LOCAL_ID_PATTERN.test(fieldName)) {
          issues?.push({
            path: fieldPath,
            message: '字段名需以字母开头，仅包含字母、数字、下划线或短横线',
          })
        } else if (seenFields.has(fieldName)) {
          issues?.push({ path: fieldPath, message: `重复的字段名：${fieldName}` })
        }
        seenFields.add(fieldName)
        if (!FACT_TYPES.has(fieldType)) {
          issues?.push({ path: fieldPath, message: `字段类型不受支持：${fieldType || '（未选择）'}` })
        }
        if (fieldName) fields[fieldName] = fieldType
      })
      if (sourceName) sources[sourceName] = fields
    })

    const hasSources = caseItem.sources.length > 0
    const hasSteps = caseItem.steps.length > 0
    if (hasSources && hasSteps) {
      issues?.push({
        path: `${prefix}.sources`,
        message: '同一用例不能同时声明步骤和外部事实来源',
      })
    }
    if (!hasSources && !hasSteps) {
      if (caseItem.mode === 'external') {
        issues?.push({ path: `${prefix}.sources`, message: '至少需要一个外部事实来源' })
      } else {
        issues?.push({ path: `${prefix}.steps`, message: '至少需要一个执行步骤' })
      }
    }
    const seenSteps = new Set<string>()
    const steps = caseItem.steps.map((step, stepIndex) => {
      const stepPath = `${prefix}.steps.${stepIndex}`
      const stepId = step.id.trim()
      if (!stepId) {
        issues?.push({ path: `${stepPath}.id`, message: '请填写步骤 ID' })
      } else if (!LOCAL_ID_PATTERN.test(stepId)) {
        issues?.push({
          path: `${stepPath}.id`,
          message: '步骤 ID 需以字母开头，仅包含字母、数字、下划线或短横线',
        })
      } else if (seenSteps.has(stepId)) {
        issues?.push({ path: `${stepPath}.id`, message: `重复的步骤 ID：${stepId}` })
      }
      seenSteps.add(stepId)
      return compileStep(step, caseItem, stepPath, issues)
    })

    if (caseItem.checks.length === 0) {
      issues?.push({ path: `${prefix}.checks`, message: '至少需要一项检查项' })
    }
    const seenChecks = new Set<string>()
    const checks = caseItem.checks.map((check, checkIndex) => {
      const checkPath = `${prefix}.checks.${checkIndex}`
      const checkId = check.id.trim()
      if (!checkId) {
        issues?.push({ path: `${checkPath}.id`, message: '请填写检查项 ID' })
      } else if (!LOCAL_ID_PATTERN.test(checkId) || checkId.startsWith('sys_')) {
        issues?.push({
          path: `${checkPath}.id`,
          message: '检查项 ID 需以字母开头，仅包含字母、数字、下划线或短横线，且不能以 sys_ 开头',
        })
      } else if (seenChecks.has(checkId)) {
        issues?.push({ path: `${checkPath}.id`, message: `重复的检查项 ID：${checkId}` })
      }
      seenChecks.add(checkId)
      return compileCheck(check, caseItem, checkPath, issues)
    })
    void columnKeys

    return {
      id: caseId,
      name: caseItem.name.trim(),
      rows,
      ...(Object.keys(sources).length > 0 ? { sources } : {}),
      ...(steps.length > 0 ? { steps } : {}),
      checks,
    }
  })
  return {
    name: state.name.trim(),
    goal: state.goal.trim(),
    execution_binding: binding,
    cases: cases as DraftSuiteDefinition['cases'],
  }
}

export function validateSuiteEditor(state: SuiteEditorState): {
  spec: DraftSuiteDefinition
  issues: EditorIssue[]
} {
  const issues: EditorIssue[] = []
  const spec = buildSpec(state, issues)
  return { spec, issues }
}

export interface ManualDraftPayload {
  spec: DraftSuiteDefinition
  ui: {
    columns: EditorColumn[][]
    mode?: string
    [key: string]: unknown
  }
}

export function editorStateToDraftContent(state: SuiteEditorState): ManualDraftPayload {
  const spec = buildSpec(state, null)
  return {
    spec,
    ui: {
      ...(state.uiMeta ?? {}),
      mode: state.uiMode ?? 'suite-editor',
      columns: state.cases.map((caseItem) =>
        caseItem.columns.map((column) => ({ key: column.key, type: column.type })),
      ),
    },
  }
}

export function editorStateFromDraftContent(content: unknown): SuiteEditorState {
  if (content === null || typeof content !== 'object') return templateSuiteState('catalog-build')
  const value = content as { spec?: unknown; ui?: unknown }
  return editorStateFromSpec(value.spec, value.ui)
}

export function describeArgValue(
  arg: EditorArgValue,
  type: ColumnType,
): string {
  if (arg.source === 'row') {
    return arg.rowKey ? `样例字段“${columnLabel(arg.rowKey)}”` : '（未选样例字段）'
  }
  if (type === 'bool') return arg.literal === 'true' ? '是' : '否'
  return arg.literal || '（未填写）'
}

export function describeStep(step: EditorStep): string {
  const op = getOp(step.uses)
  if (!op) return step.uses
  const parts: string[] = []
  if (op.editor === 'args') {
    for (const argDef of op.args) {
      const arg = step.args[argDef.name] ?? emptyArg()
      parts.push(`${argDef.label} = ${describeArgValue(arg, argDef.type)}`)
    }
  } else if (op.editor === 'wait' && step.waitMode === 'path') {
    parts.push(`路径 = ${describeArgValue(step.args.path ?? emptyArg(), 'text')}`)
  } else {
    parts.push(`定位 = ${describeLocator(step.locator)}`)
    if (op.editor === 'fill') {
      parts.push(`填写 = ${describeArgValue(step.value, 'text')}`)
    } else if (op.editor === 'select') {
      parts.push(
        `${step.optionType === 'label' ? '选项文本' : '选项值'} = ${describeArgValue(
          step.value,
          'text',
        )}`,
      )
    } else if (op.editor === 'check') {
      parts.push(`勾选 = ${describeArgValue(step.checked, 'bool')}`)
    }
  }
  return `${op.label}：${parts.join('，')}`
}

export function describeLocator(locator: EditorLocator): string {
  let target = ''
  if (locator.mode === 'role') {
    const role = HOSTED_ROLE_OPTIONS.find((option) => option.value === locator.role)?.label
    target = `${role ?? locator.role}“${describeArgValue(locator.name, 'text')}”`
  } else if (locator.mode === 'testid') {
    target = `测试标识 ${describeArgValue(locator.testid, 'text')}`
  } else if (locator.mode === 'label') {
    target = `标签“${describeArgValue(locator.label, 'text')}”`
  } else {
    target = `占位符“${describeArgValue(locator.placeholder, 'text')}”`
  }
  return locator.nth.trim() ? `${target}（第 ${locator.nth.trim()} 个）` : target
}

export function findActualSourceField(
  caseItem: EditorCase,
  actual: string,
): { source: EditorSource; field: EditorSourceField } | null {
  const parts = actual.split('.')
  if (parts.length !== 3 || parts[0] !== 'facts') return null
  const source = caseItem.sources.find((item) => item.name === parts[1])
  if (!source) return null
  const field = source.fields.find((item) => item.name === parts[2])
  return field ? { source, field } : null
}

export function expectedTypeForCheck(caseItem: EditorCase, check: EditorCheck): ColumnType {
  const fact = findActualSourceField(caseItem, check.actual)
  if (fact) return factTypeToColumnType(fact.field.type)
  return check.expectedType
}

export type CountOutcome = 'PASS' | 'FAIL'

export function previewCountOutcomes(
  op: EditorCheck['op'],
  expected: number,
): { zero: CountOutcome; one: CountOutcome; two: CountOutcome } {
  const outcome = (count: number): CountOutcome => {
    if (op === 'eq') return count === expected ? 'PASS' : 'FAIL'
    if (op === 'gte') return count >= expected ? 'PASS' : 'FAIL'
    return count <= expected ? 'PASS' : 'FAIL'
  }
  return { zero: outcome(0), one: outcome(1), two: outcome(2) }
}

function checkExpectedInt(
  check: EditorCheck,
  caseItem: EditorCase,
  row?: EditorRow,
): number | null {
  if (check.expectedSource === 'row') {
    const key = check.expectedRowKey.trim()
    if (!key) return null
    const column = caseItem.columns.find((item) => item.key === key)
    if (!column || column.type !== 'int') return null
    const sourceRow = row ?? caseItem.rows[0]
    const raw = sourceRow?.values[key]?.trim() ?? ''
    return /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
  }
  if (check.expectedType !== 'int') return null
  const raw = check.expectedLiteral.trim()
  return /^-?\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null
}

function checkActualIsInt(caseItem: EditorCase, check: EditorCheck): boolean {
  const fact = findActualSourceField(caseItem, check.actual)
  if (fact) return fact.field.type === 'int'
  const parts = check.actual.split('.')
  if (parts.length !== 3 || parts[0] !== 'facts') return false
  const step = caseItem.steps.find((item) => item.id === parts[1])
  const output = step ? getOp(step.uses)?.outputs.find((item) => item.name === parts[2]) : null
  return output?.type === 'int'
}

export function checkRequiresWindow(caseItem: EditorCase, check: EditorCheck): boolean {
  if (check.dependsOnWindow === true) return true
  if (isLegacyAssistantWindowShape(caseItem, check)) return true
  return check.dependsOnWindow === undefined && check.implicitWindow === true
}

export function describeCheckPreview(
  check: EditorCheck,
  caseItem: EditorCase,
  row?: EditorRow,
): string | null {
  if (!checkActualIsInt(caseItem, check)) return null
  const expected = checkExpectedInt(check, caseItem, row)
  if (expected === null) return null
  const outcomes = previewCountOutcomes(check.op, expected)
  const verdict = (status: CountOutcome) => (status === 'PASS' ? '通过' : '失败')
  const parts = [
    `零条（0 条）：${verdict(outcomes.zero)}`,
    `1 条：${verdict(outcomes.one)}`,
    `2 条：${verdict(outcomes.two)}`,
    '缺证：无法判定',
  ]
  if (checkRequiresWindow(caseItem, check)) parts.push('窗口未核实：无法判定')
  return `完整观察窗口：${parts.join('，')}`
}

export function describeCheck(check: EditorCheck, caseItem: EditorCase): string {
  const fact = findActualSourceField(caseItem, check.actual)
  if (fact) {
    const opLabel = check.op === 'eq' ? '等于' : check.op === 'gte' ? '至少' : '至多'
    const expected =
      check.expectedSource === 'row'
        ? `样例字段“${columnLabel(check.expectedRowKey || '（未选择）')}”`
        : check.expectedType === 'bool'
          ? check.expectedLiteral === 'true'
            ? '是'
            : '否'
          : check.expectedLiteral || '（未填写）'
    const numeric =
      check.expectedSource === 'literal' &&
      check.expectedType === 'int' &&
      /^-?\d+$/.test(check.expectedLiteral.trim())
    const unit = fact.field.type === 'int' && numeric ? ' 条' : ''
    const flags = [
      check.block ? '关键项：失败时阻断发布检查' : '非关键项：失败不阻断发布检查',
      checkRequiresWindow(caseItem, check) ? '依赖完整观察窗口' : '不要求完整观察窗口',
    ]
    return `${fieldLabel(fact.field.name)}${opLabel} ${expected}${unit}（${flags.join('，')}）`
  }
  const parts = check.actual.split('.')
  let actualLabel = check.actual
  if (parts.length === 3 && parts[0] === 'facts') {
    const step = caseItem.steps.find((item) => item.id === parts[1])
    const output = step ? getOp(step.uses)?.outputs.find((item) => item.name === parts[2]) : null
    actualLabel = `${parts[1]} 的${output ? `“${output.label}”` : parts[2]}`
  }
  const opLabel = check.op === 'eq' ? '等于' : check.op === 'gte' ? '至少' : '至多'
  const expected =
    check.expectedSource === 'row'
      ? `样例字段“${columnLabel(check.expectedRowKey || '（未选择）')}”`
      : check.expectedType === 'bool'
        ? check.expectedLiteral === 'true'
          ? '是'
          : '否'
        : check.expectedLiteral || '（未填写）'
  const suffix = check.block ? '' : '（失败不阻断发布检查）'
  return `${check.id}：${actualLabel} ${opLabel} ${expected}${suffix}`
}

export function rowHasKey(caseItem: EditorCase, key: string): boolean {
  return caseItem.columns.some((column) => column.key === key)
}

export function ensureRowKeys(caseItem: EditorCase): EditorRow[] {
  return caseItem.rows.map((row) => {
    const values: Record<string, string> = {}
    for (const column of caseItem.columns) {
      values[column.key] = row.values[column.key] ?? ''
    }
    return { ...row, values }
  })
}

export function renameColumnInCase(
  caseItem: EditorCase,
  index: number,
  nextKey: string,
): EditorCase {
  const previous = caseItem.columns[index]
  if (!previous) return caseItem
  const targetKey = nextKey.trim()
  if (previous.key === nextKey) {
    if (previous.duplicateKey === undefined) return caseItem
    return {
      ...caseItem,
      columns: caseItem.columns.map((column, i) =>
        i === index ? { key: column.key, type: column.type } : column,
      ),
    }
  }
  if (
    caseItem.columns.some((column, i) => i !== index && column.key.trim() === targetKey)
  ) {
    return {
      ...caseItem,
      columns: caseItem.columns.map((column, i) =>
        i === index ? { ...column, duplicateKey: targetKey } : column,
      ),
    }
  }
  const columns = caseItem.columns.map((column, i) =>
    i === index ? { key: targetKey, type: column.type } : column,
  )
  const rows = caseItem.rows.map((row) => {
    const values: Record<string, string> = {}
    for (const [key, value] of Object.entries(row.values)) {
      if (key === previous.key) values[nextKey] = value
      else values[key] = value
    }
    if (!(nextKey in values)) values[nextKey] = ''
    if (previous.key !== nextKey && previous.key in values && nextKey !== previous.key) {
      delete values[previous.key]
    }
    return { ...row, values }
  })
  const renameArg = (arg: EditorArgValue): EditorArgValue =>
    arg.source === 'row' && arg.rowKey === previous.key ? { ...arg, rowKey: nextKey } : arg
  const steps = caseItem.steps.map((step) => {
    const args: Record<string, EditorArgValue> = {}
    for (const [key, value] of Object.entries(step.args)) args[key] = renameArg(value)
    const when = step.when
      ? {
          ...step.when,
          path:
            step.when.path === `row.${previous.key}`
              ? `row.${nextKey}`
              : step.when.path,
        }
      : undefined
    return {
      ...step,
      args,
      value: renameArg(step.value),
      checked: renameArg(step.checked),
      ...(when ? { when } : {}),
      locator: {
        ...step.locator,
        name: renameArg(step.locator.name),
        testid: renameArg(step.locator.testid),
        label: renameArg(step.locator.label),
        placeholder: renameArg(step.locator.placeholder),
      },
    }
  })
  const checks = caseItem.checks.map((check) =>
    check.expectedSource === 'row' && check.expectedRowKey === previous.key
      ? { ...check, expectedRowKey: nextKey }
      : check,
  )
  return { ...caseItem, columns, rows, steps, checks }
}

