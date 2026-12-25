import { useCallback, useEffect, useRef, useState } from 'react'
import { api, ApiError, formatApiError, isApiError, unwrap } from '../api/client.ts'
import type { components } from '@/api/schema'
import {
  FACT_ID_PATTERN,
  ID_PATTERN,
  inferSources,
  type Exploration,
  type FactType,
  type SourceDraft,
} from './exploration.ts'
import { newClientId } from './ids.ts'
import {
  newEditorStep,
  type EditorArgValue,
  type EditorCase,
  type EditorCheck,
  type EditorColumn,
  type EditorIssue,
  type EditorLocator,
  type EditorRow,
  type EditorSource,
  type EditorStep,
  type SuiteEditorState,
} from './suite-editor.ts'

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
  dependsOnWindow?: boolean
}

export const FACT_TYPES: FactType[] = ['int', 'str', 'bool', 'number', 'scalar', 'json']

export const MAX_OPTION_TEXT_LENGTH = 200

const PRESS_MODIFIERS = new Set(['Control', 'Shift', 'Alt', 'Meta'])
const PRESS_KEYS = new Set([
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'Space',
  'PageUp',
  'PageDown',
  ...Array.from({ length: 12 }, (_, index) => `F${index + 1}`),
])

export function validKeySequence(key: string): boolean {
  if (!key || key.length > 32 || /[\u0000-\u001f\u007f\s]/.test(key)) return false
  const parts = key.split('+')
  if (parts.length > 4) return false
  const main = parts[parts.length - 1]
  if (!PRESS_KEYS.has(main) && !/^[A-Za-z0-9]$/.test(main)) return false
  const modifiers = new Set<string>()
  for (const part of parts.slice(0, -1)) {
    if (!PRESS_MODIFIERS.has(part) || modifiers.has(part)) return false
    modifiers.add(part)
  }
  return true
}

export function parseLiteral(
  type: ValueType,
  raw: string,
): { ok: true; value: string | number | boolean } | { ok: false; message: string } {
  if (type === 'text') return { ok: true, value: raw }
  if (type === 'bool') {
    if (raw === 'true' || raw === 'false') return { ok: true, value: raw === 'true' }
    return { ok: false, message: '布尔值只能是 true 或 false' }
  }
  if (!/^-?\d+$/.test(raw.trim())) {
    return { ok: false, message: '整数输入必须是整数' }
  }
  const parsed = Number(raw.trim())
  if (!Number.isSafeInteger(parsed)) {
    return { ok: false, message: '整数超出安全范围' }
  }
  return { ok: true, value: parsed }
}

export type Binding = '' | 'external_sources' | 'steps'
export type StepAction = '' | 'open' | 'click' | 'read' | 'fill' | 'press' | 'select' | 'check' | 'hover' | 'wait'
export type LocatorMode = '' | 'role' | 'testid' | 'label' | 'placeholder'
export type FillValueMode = '' | 'literal' | 'row'
export type OptionType = '' | 'value' | 'label'
export type WaitMode = '' | 'target' | 'path'
export type StepRole =
  | ''
  | 'button'
  | 'link'
  | 'summary'
  | 'checkbox'
  | 'radio'
  | 'tab'
  | 'menuitem'
  | 'textbox'

export const STEP_ROLES: Array<{ value: Exclude<StepRole, ''>; label: string }> = [
  { value: 'button', label: '按钮 button' },
  { value: 'link', label: '链接 link' },
  { value: 'summary', label: '摘要 summary' },
  { value: 'checkbox', label: '复选框 checkbox' },
  { value: 'radio', label: '单选框 radio' },
  { value: 'tab', label: '标签页 tab' },
  { value: 'menuitem', label: '菜单项 menuitem' },
  { value: 'textbox', label: '文本输入框 textbox' },
]

export const ACTION_LABELS: Record<Exclude<StepAction, ''>, string> = {
  open: '打开',
  click: '点击',
  read: '读取文字',
  fill: '填写',
  press: '按键',
  select: '选择',
  check: '勾选',
  hover: '悬停',
  wait: '等待',
}

export interface StepDraft {
  id: string
  action: StepAction
  path: string
  locatorMode: LocatorMode
  role: StepRole | string
  name: string
  testid: string
  label: string
  placeholder: string
  nth: number | null
  valueMode: FillValueMode
  value: string
  valueRowKey: string
  key: string
  optionType: OptionType
  waitMode: WaitMode
  observedText: string
}

export interface DiscoveryDraft {
  suiteId: string
  name: string
  goal: string
  caseId: string
  caseName: string
  binding: Binding
  rows: RowDraft[]
  sources: SourceDraft[]
  steps: StepDraft[]
  checks: CheckDraft[]
}

export function emptyStep(action: StepAction = 'read'): StepDraft {
  const locatorDefault = ['click', 'fill', 'select', 'check', 'hover', 'wait'].includes(action)
  return {
    id: '',
    action,
    path: '',
    locatorMode: locatorDefault ? 'role' : action === 'read' ? 'testid' : '',
    role: '',
    name: '',
    testid: '',
    label: '',
    placeholder: '',
    nth: null,
    valueMode: ['fill', 'select', 'check'].includes(action) ? 'literal' : '',
    value: '',
    valueRowKey: '',
    key: '',
    optionType: action === 'select' ? 'value' : '',
    waitMode: action === 'wait' ? 'target' : '',
    observedText: '',
  }
}

function locatorFields(locator: {
  role?: string | null
  name?: string | null
  testid?: string | null
  label?: string | null
  placeholder?: string | null
}) {
  if (locator.testid) {
    return {
      locatorMode: 'testid' as const,
      role: '',
      name: '',
      testid: locator.testid,
      label: '',
      placeholder: '',
    }
  }
  if (locator.label) {
    return {
      locatorMode: 'label' as const,
      role: '',
      name: '',
      testid: '',
      label: locator.label,
      placeholder: '',
    }
  }
  if (locator.placeholder) {
    return {
      locatorMode: 'placeholder' as const,
      role: '',
      name: '',
      testid: '',
      label: '',
      placeholder: locator.placeholder,
    }
  }
  return {
    locatorMode: 'role' as const,
    role: locator.role ?? '',
    name: locator.name ?? '',
    testid: '',
    label: '',
    placeholder: '',
  }
}

function observedReadText(exploration: Exploration, stepNumber: number): string {
  const step = exploration.steps.find(
    (item) => item.step === stepNumber && item.facts?.action === 'read',
  )
  const text = step?.facts?.text
  return typeof text === 'string' ? text : ''
}

function replaySteps(exploration: Exploration): StepDraft[] {
  const counts: Record<string, number> = {}
  const nextId = (action: Exclude<StepAction, ''>) => {
    counts[action] = (counts[action] ?? 0) + 1
    return counts[action] === 1 ? action : `${action}-${counts[action]}`
  }
  const blank = (action: Exclude<StepAction, ''>): StepDraft => ({
    id: nextId(action),
    action,
    path: '',
    locatorMode: '',
    role: '',
    name: '',
    testid: '',
    label: '',
    placeholder: '',
    nth: null,
    valueMode: '',
    value: '',
    valueRowKey: '',
    key: '',
    optionType: '',
    waitMode: '',
    observedText: '',
  })
  const steps: StepDraft[] = []
  for (const action of exploration.safe_actions ?? []) {
    if (action.action === 'open') {
      steps.push({ ...blank('open'), path: action.path ?? '' })
      continue
    }
    if (action.action === 'press') {
      steps.push({ ...blank('press'), key: action.key ?? '' })
      continue
    }
    if (action.action === 'wait' && action.path) {
      steps.push({ ...blank('wait'), waitMode: 'path', path: action.path })
      continue
    }
    if (
      action.action !== 'click' &&
      action.action !== 'read' &&
      action.action !== 'fill' &&
      action.action !== 'select' &&
      action.action !== 'check' &&
      action.action !== 'hover' &&
      action.action !== 'wait'
    ) {
      continue
    }
    const locator = action.locator
    if (!locator) continue
    const step: StepDraft = {
      ...blank(action.action),
      ...locatorFields(locator),
      nth: locator.nth ?? null,
    }
    if (action.action === 'fill') {
      step.valueMode = 'literal'
      step.value = action.value ?? ''
    }
    if (action.action === 'select') {
      step.optionType = action.label !== undefined && action.label !== null ? 'label' : 'value'
      step.valueMode = 'literal'
      step.value = action.label ?? action.value ?? ''
    }
    if (action.action === 'check') {
      step.valueMode = 'literal'
      step.value = action.checked === true ? 'true' : 'false'
    }
    if (action.action === 'wait') {
      step.waitMode = 'target'
    }
    if (action.action === 'read') {
      step.observedText = observedReadText(exploration, action.step)
    }
    steps.push(step)
  }
  return steps
}

function replayChecks(steps: StepDraft[]): CheckDraft[] {
  const reads = steps.filter((step) => step.action === 'read')
  if (reads.length === 0) return [newCheck(0)]
  return reads.map((step, index) => ({
    id: `check-${index + 1}`,
    actual: `facts.${step.id || `read-${index + 1}`}.text`,
    op: 'eq',
    expectedMode: 'literal',
    expectedLiteral: '',
    expectedType: 'text',
    expectedRowKey: '',
    block: true,
  }))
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
  const steps = replaySteps(exploration)
  if (steps.length > 0) {
    const hasRead = steps.some((step) => step.action === 'read')
    return {
      suiteId: newClientId('suite'),
      name: exploration.goal.slice(0, 80),
      goal: exploration.goal,
      caseId: 'case-1',
      caseName: '确认的浏览器路径',
      binding: 'steps',
      rows: [{ id: 'row-1', fields: [] }],
      sources: [],
      steps,
      checks: hasRead ? replayChecks(steps) : [],
    }
  }
  const fields = Object.entries(exploration.steps[0]?.facts ?? {})
    .slice(0, 2)
    .map(([key, value]): InputFieldDraft => ({
      key,
      type: typeof value === 'number' ? 'int' : typeof value === 'boolean' ? 'bool' : 'text',
      value: typeof value === 'string' ? value : JSON.stringify(value),
    }))
  return {
    suiteId: newClientId('suite'),
    name: exploration.goal.slice(0, 80),
    goal: exploration.goal,
    caseId: 'case-1',
    caseName: '确认的发现',
    binding: '',
    rows: [{ id: 'row-1', fields }],
    sources: inferSources(exploration),
    steps: [],
    checks: [newCheck(0)],
  }
}

export function normalizeDraft(content: Partial<DiscoveryDraft>): DiscoveryDraft {
  return {
    suiteId: content.suiteId || newClientId('suite'),
    name: content.name ?? '',
    goal: content.goal ?? '',
    caseId: content.caseId || 'case-1',
    caseName: content.caseName ?? '',
    binding: content.binding ?? '',
    rows: Array.isArray(content.rows) ? content.rows : [],
    sources: Array.isArray(content.sources) ? content.sources : [],
    steps: Array.isArray(content.steps)
      ? content.steps.map((step) => ({
          id: step.id ?? '',
          action: step.action ?? '',
          path: step.path ?? '',
          locatorMode: step.locatorMode ?? '',
          role: step.role ?? '',
          name: step.name ?? '',
          testid: step.testid ?? '',
          label: step.label ?? '',
          placeholder: step.placeholder ?? '',
          nth: typeof step.nth === 'number' ? step.nth : null,
          valueMode: step.valueMode ?? '',
          value: step.value ?? '',
          valueRowKey: step.valueRowKey ?? '',
          key: step.key ?? '',
          optionType: step.optionType ?? '',
          waitMode: step.waitMode ?? '',
          observedText: step.observedText ?? '',
        }))
      : [],
    checks: Array.isArray(content.checks)
      ? content.checks.map((check) => ({
          id: check.id ?? '',
          actual: check.actual ?? '',
          op: check.op ?? 'eq',
          expectedMode: check.expectedMode ?? 'literal',
          expectedLiteral: check.expectedLiteral ?? '',
          expectedType: check.expectedType ?? 'text',
          expectedRowKey: check.expectedRowKey ?? '',
          block: check.block !== false,
          ...(typeof check.dependsOnWindow === 'boolean'
            ? { dependsOnWindow: check.dependsOnWindow }
            : {}),
        }))
      : [],
  }
}

const DISCOVERY_BROWSER_ACTIONS: Exclude<StepAction, ''>[] = [
  'open',
  'click',
  'read',
  'fill',
  'press',
  'select',
  'check',
  'hover',
  'wait',
]

export const DISCOVERY_BROWSER_OPS = DISCOVERY_BROWSER_ACTIONS.map(
  (action) => `browser.${action}@1`,
)

const STEP_TIMEOUT_MS: Record<Exclude<StepAction, ''>, number> = {
  open: 30_000,
  click: 15_000,
  read: 15_000,
  fill: 15_000,
  press: 15_000,
  select: 15_000,
  check: 15_000,
  hover: 15_000,
  wait: 15_000,
}

function actionToUses(action: StepAction): string {
  return action && (DISCOVERY_BROWSER_ACTIONS as string[]).includes(action)
    ? `browser.${action}@1`
    : ''
}

function actionFromUses(uses: string): StepAction {
  const match =
    /^browser\.(open|click|read|fill|press|select|check|hover|wait)@1$/.exec(uses)
  return match ? (match[1] as StepAction) : ''
}

function literalArg(value: string): EditorArgValue {
  return { source: 'literal', literal: value, rowKey: '' }
}

function draftValueArg(mode: FillValueMode, value: string, rowKey: string): EditorArgValue {
  const useRow =
    mode === 'row' || (!mode && rowKey.trim() !== '' && value.trim() === '')
  return { source: useRow ? 'row' : 'literal', literal: value, rowKey }
}

function stepHasLocator(step: StepDraft): boolean {
  return Boolean(
    step.locatorMode.trim() ||
      step.role.trim() ||
      step.name.trim() ||
      step.testid.trim() ||
      step.label.trim() ||
      step.placeholder.trim(),
  )
}

function locatorFromDraftStep(step: StepDraft): EditorLocator {
  const mode: LocatorMode = step.locatorMode
    ? step.locatorMode
    : step.testid.trim() &&
        !(
          step.role.trim() ||
          step.name.trim() ||
          step.label.trim() ||
          step.placeholder.trim()
        )
      ? 'testid'
      : step.role.trim() || step.name.trim()
        ? 'role'
        : step.label.trim()
          ? 'label'
          : step.placeholder.trim()
            ? 'placeholder'
            : 'role'
  return {
    mode,
    role: step.role,
    name: literalArg(step.name),
    testid: literalArg(step.testid),
    label: literalArg(step.label),
    placeholder: literalArg(step.placeholder),
    nth: step.nth === null || Number.isNaN(step.nth) ? '' : String(step.nth),
  }
}

function draftStepsToEditor(steps: StepDraft[]): EditorStep[] {
  return steps.map((step) => {
    const uses = actionToUses(step.action)
    const base = newEditorStep(uses)
    base.id = step.id
    if (step.action && (DISCOVERY_BROWSER_ACTIONS as string[]).includes(step.action)) {
      base.timeoutMs = String(STEP_TIMEOUT_MS[step.action as Exclude<StepAction, ''>])
    }
    base.locator = locatorFromDraftStep(step)
    if (step.action === 'open') {
      base.args.path = literalArg(step.path)
    } else if (step.action === 'press') {
      base.args.key = literalArg(step.key)
    } else if (step.action === 'wait') {
      const waitMode: WaitMode =
        step.waitMode || (step.path.trim() && !stepHasLocator(step) ? 'path' : 'target')
      base.waitMode = waitMode
      if (waitMode === 'path') base.args.path = literalArg(step.path)
    } else if (step.action === 'fill' || step.action === 'select') {
      base.value = draftValueArg(step.valueMode, step.value, step.valueRowKey)
      base.optionType = step.optionType === 'label' ? 'label' : 'value'
    } else if (step.action === 'check') {
      base.checked = draftValueArg(step.valueMode, step.value, step.valueRowKey)
    }
    return base
  })
}

function activeLocator(locator: EditorLocator, action: StepAction): {
  locatorMode: LocatorMode
  role: string
  name: string
  testid: string
  label: string
  placeholder: string
  nth: number | null
} {
  const needsLocator =
    action === 'click' ||
    action === 'read' ||
    action === 'fill' ||
    action === 'select' ||
    action === 'check' ||
    action === 'hover' ||
    action === 'wait'
  if (!needsLocator) {
    return {
      locatorMode: '',
      role: '',
      name: '',
      testid: '',
      label: '',
      placeholder: '',
      nth: null,
    }
  }
  const literal = (arg: EditorArgValue) => (arg.source === 'literal' ? arg.literal : '')
  const rawNth = locator.nth.trim()
  const nth = rawNth === '' ? null : Number(rawNth)
  if (locator.mode === 'testid') {
    return {
      locatorMode: 'testid',
      role: '',
      name: '',
      testid: literal(locator.testid),
      label: '',
      placeholder: '',
      nth,
    }
  }
  if (locator.mode === 'label') {
    return {
      locatorMode: 'label',
      role: '',
      name: '',
      testid: '',
      label: literal(locator.label),
      placeholder: '',
      nth,
    }
  }
  if (locator.mode === 'placeholder') {
    return {
      locatorMode: 'placeholder',
      role: '',
      name: '',
      testid: '',
      label: '',
      placeholder: literal(locator.placeholder),
      nth,
    }
  }
  return {
    locatorMode: 'role',
    role: locator.role,
    name: literal(locator.name),
    testid: '',
    label: '',
    placeholder: '',
    nth,
  }
}

function editorStepsToDraft(
  steps: EditorStep[],
  previousSteps: StepDraft[],
): StepDraft[] {
  const previousById = new Map(previousSteps.map((step) => [step.id, step]))
  return steps.map((step) => {
    const action = actionFromUses(step.uses)
    const locator = activeLocator(step.locator, action)
    const isValueAction = action === 'fill' || action === 'select' || action === 'check'
    const valueArg = action === 'check' ? step.checked : step.value
    const waitMode: WaitMode =
      action === 'wait' ? (step.waitMode === 'path' ? 'path' : 'target') : ''
    const path =
      action === 'open' || (action === 'wait' && waitMode === 'path')
        ? step.args.path?.literal ?? ''
        : ''
    const observedText =
      action === 'read' ? previousById.get(step.id)?.observedText ?? '' : ''
    return {
      id: step.id,
      action,
      path,
      locatorMode: locator.locatorMode,
      role: locator.role,
      name: locator.name,
      testid: locator.testid,
      label: locator.label,
      placeholder: locator.placeholder,
      nth: locator.nth,
      valueMode: isValueAction ? valueArg.source : '',
      value: isValueAction ? valueArg.literal : '',
      valueRowKey: isValueAction ? valueArg.rowKey : '',
      key: action === 'press' ? step.args.key?.literal ?? '' : '',
      optionType: action === 'select' ? step.optionType : '',
      waitMode,
      observedText: observedText ?? '',
    }
  })
}

function draftChecksToEditor(checks: CheckDraft[]): EditorCheck[] {
  return checks.map((check) => ({
    id: check.id,
    actual: check.actual,
    op: check.op,
    expectedSource: check.expectedMode,
    expectedLiteral: check.expectedLiteral,
    expectedType: check.expectedType,
    expectedRowKey: check.expectedRowKey,
    block: check.block,
    ...(typeof check.dependsOnWindow === 'boolean'
      ? { dependsOnWindow: check.dependsOnWindow }
      : {}),
  }))
}

function editorChecksToDraft(checks: EditorCheck[]): CheckDraft[] {
  return checks.map((check) => ({
    id: check.id,
    actual: check.actual,
    op: check.op,
    expectedMode: check.expectedSource,
    expectedLiteral: check.expectedLiteral,
    expectedType: check.expectedType,
    expectedRowKey: check.expectedRowKey,
    block: check.block,
    ...(typeof check.dependsOnWindow === 'boolean'
      ? { dependsOnWindow: check.dependsOnWindow }
      : {}),
  }))
}

function draftRowsToEditor(rows: RowDraft[]): {
  columns: EditorColumn[]
  rows: EditorRow[]
} {
  const columns: EditorColumn[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    for (const field of row.fields) {
      if (seen.has(field.key)) continue
      seen.add(field.key)
      columns.push({ key: field.key, type: field.type })
    }
  }
  return {
    columns,
    rows: rows.map((row) => {
      const values: Record<string, string> = {}
      for (const column of columns) values[column.key] = ''
      for (const field of row.fields) values[field.key] = field.value
      return { id: row.id, values }
    }),
  }
}

function editorRowsToDraft(
  caseItem: EditorCase,
  previousRows: RowDraft[],
): RowDraft[] {
  const previousByRow = new Map(
    previousRows.map((row) => [row.id, new Set(row.fields.map((field) => field.key))]),
  )
  const previousColumns = new Set(
    previousRows.flatMap((row) => row.fields.map((field) => field.key)),
  )
  return caseItem.rows.map((row) => {
    const previousKeys = previousByRow.get(row.id)
    const fields = caseItem.columns.flatMap((column) => {
      const value = row.values[column.key] ?? ''
      if (previousKeys) {
        const keep =
          previousKeys.has(column.key) ||
          !previousColumns.has(column.key) ||
          value !== ''
        if (!keep) return []
      }
      return [{ key: column.key, type: column.type, value }]
    })
    return { id: row.id, fields }
  })
}

function draftSourcesToEditor(sources: SourceDraft[]): EditorSource[] {
  return sources.map((source) => ({
    name: source.name,
    fields: source.fields.map((field) => ({ name: field.name, type: field.type })),
  }))
}

function editorSourcesToDraft(sources: EditorSource[]): SourceDraft[] {
  return sources.map((source) => ({
    name: source.name,
    fields: source.fields.map((field) => ({
      name: field.name,
      type: field.type as FactType,
    })),
  }))
}

function draftUsesSteps(draft: DiscoveryDraft): boolean {
  if (draft.binding === 'steps') return true
  if (draft.binding === 'external_sources') return false
  return draft.steps.length > 0
}

export function suiteEditorStateFromDiscoveryDraft(
  draft: DiscoveryDraft,
): SuiteEditorState {
  const usesSteps = draftUsesSteps(draft)
  const { columns, rows } = draftRowsToEditor(draft.rows)
  const caseItem: EditorCase = {
    id: draft.caseId,
    name: draft.caseName,
    mode: usesSteps ? 'steps' : 'external',
    columns,
    rows,
    sources: usesSteps ? [] : draftSourcesToEditor(draft.sources),
    steps: usesSteps ? draftStepsToEditor(draft.steps) : [],
    checks: draftChecksToEditor(draft.checks),
  }
  return {
    name: draft.name,
    goal: draft.goal,
    ...(draft.binding ? { binding: draft.binding } : {}),
    cases: [caseItem],
  }
}

export function applySuiteEditorStateToDiscoveryDraft(
  previous: DiscoveryDraft,
  state: SuiteEditorState,
): DiscoveryDraft {
  const caseItem = state.cases[0]
  if (!caseItem) {
    return { ...previous, name: state.name, goal: state.goal }
  }
  const usesSteps =
    previous.binding === 'steps' ||
    (previous.binding === '' &&
      (previous.steps.length > 0 || caseItem.mode === 'steps'))
  return {
    ...previous,
    name: state.name,
    goal: state.goal,
    caseId: caseItem.id,
    caseName: caseItem.name,
    rows: editorRowsToDraft(caseItem, previous.rows),
    sources: usesSteps ? previous.sources : editorSourcesToDraft(caseItem.sources),
    steps: usesSteps
      ? editorStepsToDraft(caseItem.steps, previous.steps)
      : previous.steps,
    checks: editorChecksToDraft(caseItem.checks),
  }
}

function validInternalPath(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 2048 &&
    value.startsWith('/') &&
    !value.startsWith('//') &&
    !value.includes('\\') &&
    !value.includes('://') &&
    !/[\u0000-\u001f\u007f]/.test(value)
  )
}

function validLocatorText(value: string): boolean {
  return value.length > 0 && value.length <= 120 && !/[\u0000-\u001f\u007f]/.test(value)
}

export function validateDiscoveryDraft(draft: DiscoveryDraft): EditorIssue[] {
  const issues: EditorIssue[] = []
  const casePath = 'cases.0'
  const push = (path: string, message: string) => {
    issues.push({ path, message })
  }
  if (!draft.name.trim()) push('name', '请填写测试集名称')
  if (!draft.goal.trim()) push('goal', '请填写业务任务')
  if (!draft.caseId.trim()) push(`${casePath}.id`, '请填写用例 ID')
  else if (!ID_PATTERN.test(draft.caseId.trim())) push(`${casePath}.id`, '用例 ID 格式无效')
  if (!draft.caseName.trim()) push(`${casePath}.name`, '请填写用例名称')
  if (!draft.binding) push('binding', '请选择受信任执行绑定')

  if (draft.rows.length === 0) push(`${casePath}.rows`, '至少需要一行输入')
  const builtRows: Array<{ id: string; values: Record<string, string | number | boolean> }> =
    []
  const rowKeys = new Set<string>()
  const seenRowIds = new Set<string>()
  draft.rows.forEach((row, rowIndex) => {
    const label = `第 ${rowIndex + 1} 行`
    const rowPath = `${casePath}.rows.${rowIndex}`
    const rowId = row.id.trim()
    if (!ID_PATTERN.test(rowId)) {
      push(rowPath, `第 ${rowIndex + 1} 样例 ID 无效`)
    } else if (seenRowIds.has(rowId)) {
      push(rowPath, `重复的样例 ID：${rowId}`)
    }
    seenRowIds.add(rowId)
    if (draft.binding !== 'steps' && row.fields.length === 0) {
      push(rowPath, `${label}至少填写一个输入字段`)
    }
    const values: Record<string, string | number | boolean> = {}
    const seenKeys = new Set<string>()
    for (const field of row.fields) {
      const key = field.key.trim()
      if (key) rowKeys.add(key)
      if (!FACT_ID_PATTERN.test(key)) {
        push(rowPath, `${label}包含无效输入字段名`)
        continue
      }
      if (seenKeys.has(key)) {
        push(`${rowPath}.values.${key}`, `${label}包含重复输入字段 ${key}`)
        continue
      }
      seenKeys.add(key)
      const parsed = parseLiteral(field.type, field.value)
      if (!parsed.ok) {
        push(`${rowPath}.values.${key}`, `${label}字段 ${key}：${parsed.message}`)
        continue
      }
      values[key] = parsed.value
    }
    builtRows.push({ id: rowId || `row-${rowIndex + 1}`, values })
  })

  if (draft.checks.length === 0) push(`${casePath}.checks`, '至少需要一项检查项')
  const seenCheckIds = new Set<string>()
  draft.checks.forEach((check, checkIndex) => {
    const checkId = check.id.trim()
    if (!ID_PATTERN.test(checkId) || checkId.startsWith('sys_')) {
      push(
        `${casePath}.checks.${checkIndex}.id`,
        `第 ${checkIndex + 1} 项检查项 ID 无效（不能以 sys_ 开头）`,
      )
    } else if (seenCheckIds.has(checkId)) {
      push(`${casePath}.checks.${checkIndex}.id`, `重复的检查项 ID：${checkId}`)
    }
    seenCheckIds.add(checkId)
  })

  if (draft.binding === 'steps') {
    if (draft.steps.length === 0) push(`${casePath}.steps`, '至少需要一个浏览器步骤')
    const readStepIds = new Set<string>()
    const seenStepIds = new Set<string>()
    let seenOpen = false
    draft.steps.forEach((step, stepIndex) => {
      const label = `第 ${stepIndex + 1} 步`
      const stepPath = `${casePath}.steps.${stepIndex}`
      const stepId = step.id.trim()
      if (!stepId) push(`${stepPath}.id`, `${label}缺少步骤 ID`)
      else if (!ID_PATTERN.test(stepId)) push(`${stepPath}.id`, `${label}步骤 ID 格式无效`)
      else if (seenStepIds.has(stepId)) push(`${stepPath}.id`, `重复的步骤 ID：${stepId}`)
      seenStepIds.add(stepId)
      const action = step.action
      if (!action) {
        push(`${stepPath}.uses`, `${label}缺少动作类型`)
        return
      }
      if (stepIndex === 0 && action !== 'open') {
        push(stepPath, `${label}必须先打开站内路径`)
      }
      if (action === 'open') {
        const path = step.path.trim()
        if (!path) push(`${stepPath}.args.path`, `${label}缺少站内打开路径`)
        else if (!validInternalPath(path)) {
          push(`${stepPath}.args.path`, `${label}只允许站内路径，禁止任意网址`)
        }
        seenOpen = true
        return
      }
      if (!seenOpen) push(stepPath, `${label}缺少打开步骤`)
      if (action === 'press') {
        if (!validKeySequence(step.key.trim())) {
          push(`${stepPath}.args.key`, `${label}按键必须是受支持的固定键名或组合键`)
        }
        return
      }
      if (action === 'wait') {
        const waitMode: WaitMode =
          step.waitMode || (step.path.trim() && !stepHasLocator(step) ? 'path' : 'target')
        if (waitMode === 'path') {
          const path = step.path.trim()
          if (!path) push(`${stepPath}.args.path`, `${label}缺少等待站内路径`)
          else if (!validInternalPath(path)) {
            push(`${stepPath}.args.path`, `${label}只允许站内路径，禁止任意网址`)
          }
          return
        }
      }
      const role = step.role.trim()
      const stepName = step.name.trim()
      const testid = step.testid.trim()
      const targetLabel = step.label.trim()
      const placeholder = step.placeholder.trim()
      const mode: LocatorMode = step.locatorMode
        ? step.locatorMode
        : testid && !(role || stepName || targetLabel || placeholder)
          ? 'testid'
          : role || stepName
            ? 'role'
            : targetLabel
              ? 'label'
              : placeholder
                ? 'placeholder'
                : ''
      const locatorPath = `${stepPath}.locator`
      if (mode === 'role') {
        if (testid || targetLabel || placeholder) {
          push(locatorPath, `${label}定位方式与字段不一致`)
        }
        if (!STEP_ROLES.some((item) => item.value === role)) {
          push(locatorPath, `${label}控件角色不受支持`)
        }
        if (!stepName || stepName.length > 120 || /[\u0000-\u001f\u007f]/.test(stepName)) {
          push(locatorPath, `${label}缺少控件名称`)
        }
      } else if (mode === 'testid') {
        if (role || stepName || targetLabel || placeholder) {
          push(locatorPath, `${label}定位方式与字段不一致`)
        }
        if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(testid)) {
          push(locatorPath, `${label}测试标识无效`)
        }
      } else if (mode === 'label') {
        if (role || stepName || testid || placeholder) {
          push(locatorPath, `${label}定位方式与字段不一致`)
        }
        if (!validLocatorText(targetLabel)) push(locatorPath, `${label}缺少控件标签或标签无效`)
      } else if (mode === 'placeholder') {
        if (role || stepName || testid || targetLabel) {
          push(locatorPath, `${label}定位方式与字段不一致`)
        }
        if (!validLocatorText(placeholder)) push(locatorPath, `${label}缺少占位符或占位符无效`)
      } else {
        push(locatorPath, `${label}缺少定位方式`)
      }
      if (
        step.nth !== null &&
        (!Number.isInteger(step.nth) || step.nth < 0 || step.nth > 9999)
      ) {
        push(locatorPath, `${label}可视匹配序号必须是 0 到 9999 的整数`)
      }
      const valueMode: FillValueMode =
        step.valueMode || (step.valueRowKey.trim() && !step.value.trim() ? 'row' : 'literal')
      if (action === 'fill') {
        if (valueMode === 'row') {
          const key = step.valueRowKey.trim()
          if (!key || !rowKeys.has(key)) {
            push(`${stepPath}.value`, `${label}填写值需选择输入列`)
          } else {
            builtRows.forEach((row, rowIndex) => {
              if (!(key in row.values)) {
                push(
                  `${casePath}.rows.${rowIndex}.values.${key}`,
                  `第 ${rowIndex + 1} 行（${row.id}）缺少填写列 ${key}`,
                )
              } else if (typeof row.values[key] !== 'string') {
                push(
                  `${casePath}.rows.${rowIndex}.values.${key}`,
                  `第 ${rowIndex + 1} 行（${row.id}）填写列 ${key} 必须是文本`,
                )
              } else if (
                (row.values[key] as string).length > 1000 ||
                /[\u0000-\u001f\u007f]/.test(row.values[key] as string)
              ) {
                push(
                  `${casePath}.rows.${rowIndex}.values.${key}`,
                  `第 ${rowIndex + 1} 行（${row.id}）填写列 ${key} 无效或超过长度上限`,
                )
              }
            })
          }
        } else if (step.value.length > 1000 || /[\u0000-\u001f\u007f]/.test(step.value)) {
          push(`${stepPath}.value`, `${label}填写值无效或超过长度上限`)
        }
      }
      if (action === 'select') {
        const optionType = step.optionType || 'value'
        const optionName = optionType === 'label' ? '选项文本' : '选项值'
        if (valueMode === 'row') {
          const key = step.valueRowKey.trim()
          if (!key || !rowKeys.has(key)) {
            push(`${stepPath}.value`, `${label}${optionName}需选择输入列`)
          } else {
            builtRows.forEach((row, rowIndex) => {
              const rowValue = row.values[key]
              if (!(key in row.values)) {
                push(
                  `${casePath}.rows.${rowIndex}.values.${key}`,
                  `第 ${rowIndex + 1} 行（${row.id}）缺少${optionName}列 ${key}`,
                )
              } else if (typeof rowValue !== 'string') {
                push(
                  `${casePath}.rows.${rowIndex}.values.${key}`,
                  `第 ${rowIndex + 1} 行（${row.id}）${optionName}列 ${key} 必须是文本`,
                )
              } else if (
                rowValue.length === 0 ||
                rowValue.length > MAX_OPTION_TEXT_LENGTH ||
                /[\u0000-\u001f\u007f]/.test(rowValue) ||
                (optionType === 'label' && !rowValue.trim())
              ) {
                push(
                  `${casePath}.rows.${rowIndex}.values.${key}`,
                  `第 ${rowIndex + 1} 行（${row.id}）${optionName}列 ${key} 无效或超过长度上限`,
                )
              }
            })
          }
        } else if (
          step.value.length === 0 ||
          step.value.length > MAX_OPTION_TEXT_LENGTH ||
          /[\u0000-\u001f\u007f]/.test(step.value) ||
          (optionType === 'label' && !step.value.trim())
        ) {
          push(`${stepPath}.value`, `${label}${optionName}无效或超过长度上限`)
        }
      }
      if (action === 'check') {
        if (valueMode === 'row') {
          const key = step.valueRowKey.trim()
          if (!key || !rowKeys.has(key)) {
            push(`${stepPath}.checked`, `${label}勾选值需选择输入列`)
          } else {
            builtRows.forEach((row, rowIndex) => {
              if (!(key in row.values)) {
                push(
                  `${casePath}.rows.${rowIndex}.values.${key}`,
                  `第 ${rowIndex + 1} 行（${row.id}）缺少勾选列 ${key}`,
                )
              } else if (typeof row.values[key] !== 'boolean') {
                push(
                  `${casePath}.rows.${rowIndex}.values.${key}`,
                  `第 ${rowIndex + 1} 行（${row.id}）勾选列 ${key} 必须是布尔值`,
                )
              }
            })
          }
        } else {
          const checked = step.value.trim()
          if (checked !== 'true' && checked !== 'false') {
            push(`${stepPath}.checked`, `${label}勾选值只能是 true 或 false`)
          }
        }
      }
      if (action === 'read') readStepIds.add(stepId)
    })
    if (readStepIds.size === 0) {
      push(`${casePath}.steps`, '缺少文本读取步骤，无法核对独立期望')
    }
    draft.checks.forEach((check, checkIndex) => {
      const label = `第 ${checkIndex + 1} 项检查项`
      const checkPath = `${casePath}.checks.${checkIndex}`
      const actual = check.actual.trim()
      const parts = actual.split('.')
      if (
        parts.length !== 3 ||
        parts[0] !== 'facts' ||
        parts[2] !== 'text' ||
        !readStepIds.has(parts[1])
      ) {
        push(`${checkPath}.actual`, `${label}必须读取已确认的文本读取步骤`)
      }
      if (check.op !== 'eq') {
        push(`${checkPath}.op`, `${label}只支持等于`)
      }
      if (check.expectedMode === 'row') {
        const key = check.expectedRowKey.trim()
        if (!key || !rowKeys.has(key)) {
          push(`${checkPath}.expected`, `${label}需选择输入列`)
        } else {
          builtRows.forEach((row, rowIndex) => {
            const value = row.values[key]
            if (typeof value !== 'string' || !value.trim()) {
              push(
                `${casePath}.rows.${rowIndex}.values.${key}`,
                `第 ${rowIndex + 1} 行（${row.id}）缺少独立期望值 ${key}`,
              )
            }
          })
        }
      } else {
        if (check.expectedType !== 'text') {
          push(`${checkPath}.expected`, `${label}的期望必须是文本`)
        }
        if (!check.expectedLiteral.trim()) {
          push(`${checkPath}.expected`, `${label}缺少独立期望值，观察值不能自动充当期望`)
        }
      }
    })
    return issues
  }

  if (draft.sources.length === 0) push(`${casePath}.sources`, '至少声明一个外部事实来源')
  const builtSources: Record<string, Record<string, string>> = {}
  const factTypes = new Map<string, string>()
  draft.sources.forEach((source, sourceIndex) => {
    const sourcePath = `${casePath}.sources.${sourceIndex}`
    const sourceName = source.name.trim()
    if (!FACT_ID_PATTERN.test(sourceName)) {
      push(sourcePath, `第 ${sourceIndex + 1} 个来源名无效`)
    } else if (sourceName in builtSources) {
      push(sourcePath, `重复的来源名：${sourceName}`)
    }
    if (source.fields.length === 0) {
      push(sourcePath, `来源 ${sourceName || sourceIndex + 1} 至少声明一个字段`)
    }
    const fields: Record<string, string> = {}
    source.fields.forEach((field, fieldIndex) => {
      const fieldPath = `${sourcePath}.fields.${fieldIndex}`
      const fieldName = field.name.trim()
      if (!FACT_ID_PATTERN.test(fieldName)) {
        push(fieldPath, `来源 ${sourceName || sourceIndex + 1} 存在无效字段名`)
        return
      }
      if (fieldName in fields) {
        push(fieldPath, `来源 ${sourceName || sourceIndex + 1} 包含重复字段 ${fieldName}`)
        return
      }
      if (!FACT_TYPES.includes(field.type)) {
        push(fieldPath, `来源 ${sourceName || sourceIndex + 1} 存在未知字段类型 ${field.type}`)
        return
      }
      fields[fieldName] = field.type
      if (FACT_ID_PATTERN.test(sourceName)) {
        factTypes.set(`facts.${sourceName}.${fieldName}`, field.type)
      }
    })
    if (FACT_ID_PATTERN.test(sourceName) && !(sourceName in builtSources)) {
      builtSources[sourceName] = fields
    }
  })
  const expectedTypeForSource = (type: string | undefined): ValueType | null => {
    if (type === 'int') return 'int'
    if (type === 'bool') return 'bool'
    if (type === 'str') return 'text'
    return null
  }
  const typeLabel = (type: ValueType) =>
    type === 'text' ? '文本' : type === 'int' ? '整数' : '是/否'
  const matchesType = (value: unknown, type: ValueType) => {
    if (type === 'int') return typeof value === 'number'
    if (type === 'bool') return typeof value === 'boolean'
    return typeof value === 'string'
  }
  draft.checks.forEach((check, checkIndex) => {
    const label = `第 ${checkIndex + 1} 项检查项`
    const checkPath = `${casePath}.checks.${checkIndex}`
    const actualType = factTypes.get(check.actual)
    if (actualType === undefined) {
      push(`${checkPath}.actual`, `${label}需选择已声明的事实字段`)
    } else if (check.op !== 'eq' && actualType !== 'int') {
      push(`${checkPath}.actual`, `${label}大小比较只支持整数来源字段`)
    }
    const expectedColumnType = expectedTypeForSource(actualType)
    if (check.expectedMode === 'row') {
      const key = check.expectedRowKey.trim()
      if (!key || !rowKeys.has(key)) {
        push(`${checkPath}.expected`, `${label}需选择输入列`)
      } else {
        builtRows.forEach((row, rowIndex) => {
          const rowPath = `${casePath}.rows.${rowIndex}.values.${key}`
          if (!(key in row.values)) {
            push(rowPath, `第 ${rowIndex + 1} 行（${row.id}）缺少期望列 ${key}`)
            return
          }
          const value = row.values[key]
          if (expectedColumnType && !matchesType(value, expectedColumnType)) {
            push(
              rowPath,
              `第 ${rowIndex + 1} 行（${row.id}）该来源字段是${typeLabel(expectedColumnType)}，引用的样例字段类型不匹配`,
            )
            return
          }
          if (check.op !== 'eq' && typeof value !== 'number') {
            push(
              rowPath,
              `第 ${rowIndex + 1} 行（${row.id}）大小比较只支持整数样例字段 ${key}`,
            )
            return
          }
          if (expectedColumnType === 'text' && typeof value === 'string' && !value.trim()) {
            push(rowPath, `第 ${rowIndex + 1} 行（${row.id}）缺少独立期望值 ${key}`)
          }
        })
      }
    } else {
      const parsed = parseLiteral(check.expectedType, check.expectedLiteral)
      if (!parsed.ok) {
        push(`${checkPath}.expected`, `${label}预期值：${parsed.message}`)
      } else if (
        (check.op === 'gte' || check.op === 'lte') &&
        typeof parsed.value !== 'number'
      ) {
        push(`${checkPath}.expected`, `${label}使用 ${check.op} 时预期应为整数`)
      }
      if (expectedColumnType && expectedColumnType !== check.expectedType) {
        push(
          `${checkPath}.expected`,
          `${label}该来源字段是${typeLabel(expectedColumnType)}，预期类型不匹配`,
        )
      }
    }
  })
  return issues
}

export type ServerSuiteDraft =
  | components['schemas']['ChecklistSuiteDraft']
  | components['schemas']['DiscoverySuiteDraft']
  | components['schemas']['ManualSuiteDraft']
export type DraftKind = components['schemas']['DraftKind']
export type VersionSource = components['schemas']['VersionSource']

export interface DraftSnapshot<C> {
  target_suite_id: string
  base_version: number
  source: VersionSource | null
  content: C
}

export class DraftSaveError extends Error {
  readonly conflict: boolean

  constructor(message: string, conflict: boolean) {
    super(message)
    this.name = 'DraftSaveError'
    this.conflict = conflict
  }
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
      left.localeCompare(right),
    )
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * Server-backed autosave for checklist and discovery drafts. Saves are
 * serialized so a late response for older content never marks newer edits as
 * saved; revision conflicts retain the local content for explicit review.
 */
export function useServerDraft<C>(
  kind: DraftKind,
  snapshot: DraftSnapshot<C>,
  initialDraft: ServerSuiteDraft | null = null,
  debounceMs = 0,
  enabled = true,
) {
  const fingerprint = stableStringify(snapshot)
  const latestSnapshotRef = useRef(snapshot)
  latestSnapshotRef.current = snapshot
  const latestFingerprintRef = useRef(fingerprint)
  latestFingerprintRef.current = fingerprint

  const initialFingerprint = useRef(stableStringify(snapshot)).current
  const [draftId, setDraftId] = useState<string | null>(initialDraft?.id ?? null)
  const draftIdRef = useRef<string | null>(initialDraft?.id ?? null)
  const [revision, setRevision] = useState<number | null>(initialDraft?.revision ?? null)
  const revisionRef = useRef<number | null>(initialDraft?.revision ?? null)
  const [savedAt, setSavedAt] = useState<number | null>(initialDraft?.updated_ms ?? null)
  const savedAtRef = useRef<number | null>(initialDraft?.updated_ms ?? null)
  const [savedFingerprint, setSavedFingerprint] = useState(initialFingerprint)
  const savedFingerprintRef = useRef(initialFingerprint)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [saveError, setSaveErrorState] = useState<string | null>(null)
  const saveErrorRef = useRef<string | null>(null)
  const [conflict, setConflictState] = useState(false)
  const conflictRef = useRef(false)
  const mutedRef = useRef(false)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const promiseRef = useRef<Promise<void> | null>(null)

  const setSaveError = useCallback((message: string | null) => {
    saveErrorRef.current = message
    setSaveErrorState(message)
  }, [])

  const setConflict = useCallback((value: boolean) => {
    conflictRef.current = value
    setConflictState(value)
  }, [])

  const writeDraft = useCallback(
    async (current: DraftSnapshot<C>): Promise<ServerSuiteDraft> => {
      const content = current.content as
        | components['schemas']['ChecklistDraftContent']
        | components['schemas']['DiscoveryDraftContent']
        | components['schemas']['ManualDraftContent']
      if (kind === 'discovery' && current.source === null) {
        throw new DraftSaveError('测试集草稿必须关联确认来源', false)
      }
      if (draftIdRef.current === null) {
        if (kind === 'checklist') {
          return unwrap(
            await api.POST('/api/v1/suite-drafts', {
              body: {
                kind: 'checklist',
                target_suite_id: current.target_suite_id,
                base_version: current.base_version,
                content: content as components['schemas']['ChecklistDraftContent'],
                source: current.source,
              },
            }),
          )
        }
        if (kind === 'manual') {
          return unwrap(
            await api.POST('/api/v1/suite-drafts', {
              body: {
                kind: 'manual',
                target_suite_id: current.target_suite_id,
                base_version: current.base_version,
                content: content as components['schemas']['ManualDraftContent'],
                source: current.source,
              },
            }),
          )
        }
        return unwrap(
          await api.POST('/api/v1/suite-drafts', {
            body: {
              kind: 'discovery',
              target_suite_id: current.target_suite_id,
              base_version: current.base_version,
              content: content as components['schemas']['DiscoveryDraftContent'],
              source: current.source!,
            },
          }),
        )
      }
      return unwrap(
        await api.PUT('/api/v1/suite-drafts/{draft_id}', {
          params: { path: { draft_id: draftIdRef.current } },
          body: {
            expected_revision: revisionRef.current ?? 1,
            target_suite_id: current.target_suite_id,
            base_version: current.base_version,
            content,
            source: current.source,
          },
        }),
      )
    },
    [kind],
  )

  const startSaves = useCallback((): Promise<void> => {
    if (promiseRef.current !== null) return promiseRef.current
    savingRef.current = true
    setSaving(true)
    const run = Promise.resolve().then(async () => {
      try {
        while (!conflictRef.current && !mutedRef.current) {
          const current = latestSnapshotRef.current
          const currentFingerprint = stableStringify(current)
          if (
            draftIdRef.current !== null &&
            currentFingerprint === savedFingerprintRef.current
          ) {
            break
          }
          try {
            const saved = await writeDraft(current)
            draftIdRef.current = saved.id
            setDraftId(saved.id)
            revisionRef.current = saved.revision
            setRevision(saved.revision)
            savedAtRef.current = saved.updated_ms
            setSavedAt(saved.updated_ms)
            savedFingerprintRef.current = currentFingerprint
            setSavedFingerprint(currentFingerprint)
            setSaveError(null)
            if (mutedRef.current) break
          } catch (error) {
            if (isApiError(error) && error.code === 'REVISION_CONFLICT') {
              setConflict(true)
              setSaveError(null)
            } else if (error instanceof DraftSaveError) {
              setSaveError(error.message)
            } else {
              setSaveError(formatApiError(error))
            }
            break
          }
        }
      } finally {
        savingRef.current = false
        setSaving(false)
        promiseRef.current = null
      }
    })
    promiseRef.current = run
    return run
  }, [setConflict, setSaveError, writeDraft])

  useEffect(() => {
    if (!enabled || mutedRef.current) return
    if (fingerprint === savedFingerprintRef.current) return
    if (conflictRef.current) return
    if (debounceMs <= 0) {
      void startSaves()
      return
    }
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      void startSaves()
    }, debounceMs)
    return () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
  }, [fingerprint, startSaves, debounceMs, enabled])

  const flush = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (!conflictRef.current) {
      await startSaves()
    }
    if (conflictRef.current) {
      throw new DraftSaveError('草稿已被其他会话更新，请重新核对', true)
    }
    if (saveErrorRef.current !== null) {
      throw new DraftSaveError(saveErrorRef.current, false)
    }
    if (draftIdRef.current === null || revisionRef.current === null) {
      throw new DraftSaveError('草稿尚未保存', false)
    }
    return {
      draftId: draftIdRef.current,
      revision: revisionRef.current,
      baseVersion: latestSnapshotRef.current.base_version,
    }
  }, [startSaves])

  const retrySave = useCallback(async () => {
    setSaveError(null)
    await startSaves()
  }, [setSaveError, startSaves])

  const markConflict = useCallback(() => {
    setSaveError(null)
    setConflict(true)
  }, [setConflict, setSaveError])

  const resolveConflictKeepMine = useCallback(async () => {
    const id = draftIdRef.current
    if (id === null) return
    setSaveError(null)
    try {
      const latest = await unwrap(
        await api.GET('/api/v1/suite-drafts/{draft_id}', { params: { path: { draft_id: id } } }),
      )
      revisionRef.current = latest.revision
      setRevision(latest.revision)
      setConflict(false)
      await startSaves()
    } catch (error) {
      setSaveError(formatApiError(error))
    }
  }, [setConflict, setSaveError, startSaves])

  const discard = useCallback(async () => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    mutedRef.current = true
    try {
      if (promiseRef.current !== null) {
        await promiseRef.current
      }
      const id = draftIdRef.current
      if (id !== null) {
        const result = await api.DELETE('/api/v1/suite-drafts/{draft_id}', {
          params: { path: { draft_id: id } },
        })
        if (!result.response.ok) {
          const body = result.error as components['schemas']['Error'] | undefined
          if (body && typeof body.code === 'string') {
            throw new ApiError(result.response.status, body)
          }
          throw new ApiError(result.response.status, {
            code: 'HTTP_ERROR',
            message: `请求失败 (${result.response.status})`,
            field: null,
            retryable: false,
          })
        }
      }
    } catch (error) {
      mutedRef.current = false
      throw error
    }
    draftIdRef.current = null
    revisionRef.current = null
    savedAtRef.current = null
    setDraftId(null)
    setRevision(null)
    setSavedAt(null)
    setSaveError(null)
    setConflict(false)
  }, [setConflict, setSaveError])

  return {
    draftId,
    revision,
    savedAt,
    saving,
    dirty: fingerprint !== savedFingerprint,
    saveError,
    conflict,
    flush,
    retrySave,
    markConflict,
    resolveConflictKeepMine,
    discard,
  }
}
