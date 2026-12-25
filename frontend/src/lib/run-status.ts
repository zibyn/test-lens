import type { components } from '@/api/schema'

export type Run = components['schemas']['Run']
export type RunState = components['schemas']['RunState']
export type RunSelection = Run['selection']
export type RunSource = Run['source']
export type Verdict = components['schemas']['Verdict']
export type Decision = components['schemas']['GateConclusion']
export type Stability = components['schemas']['Stability']
export type Trial = components['schemas']['Trial']
export type TrialState = components['schemas']['TrialState']
export type AttemptState = components['schemas']['AttemptState']
export type CheckStatus = components['schemas']['CheckResult']['status']

export type BadgeVariant =
  | 'default'
  | 'secondary'
  | 'destructive'
  | 'outline'
  | 'success'
  | 'warning'

export interface BadgeMeta {
  label: string
  variant: BadgeVariant
}

export const runStateMeta: Record<RunState, BadgeMeta> = {
  QUEUED: { label: '排队中', variant: 'secondary' },
  RUNNING: { label: '运行中', variant: 'default' },
  CANCELLING: { label: '取消中', variant: 'warning' },
  FINISHED: { label: '已结束', variant: 'secondary' },
  CANCELLED: { label: '已取消', variant: 'outline' },
}

export const verdictMeta: Record<Verdict, BadgeMeta> = {
  PASS: { label: '通过', variant: 'success' },
  FAIL: { label: '失败', variant: 'destructive' },
  UNKNOWN: { label: '无法判定', variant: 'warning' },
}

export const decisionMeta: Record<Decision, BadgeMeta> = {
  BLOCKED: { label: '关键项阻断', variant: 'destructive' },
  INCOMPLETE: { label: '依据不完整', variant: 'warning' },
  REGRESSION: { label: '出现退化', variant: 'destructive' },
  FAILED: { label: '未通过', variant: 'destructive' },
  CLEAR: { label: '当前范围通过', variant: 'success' },
}

export const trialStateMeta: Record<TrialState, BadgeMeta> = {
  READY: { label: '待执行', variant: 'secondary' },
  RUNNING: { label: '执行中', variant: 'default' },
  DONE: { label: '已完成', variant: 'secondary' },
  CANCELLED: { label: '已取消', variant: 'secondary' },
}

export const attemptStateMeta: Record<AttemptState, BadgeMeta> = {
  ACTIVE: { label: '进行中', variant: 'default' },
  COMPLETED: { label: '已完成', variant: 'secondary' },
  EXPIRED: { label: '已过期', variant: 'warning' },
  CANCELLED: { label: '已取消', variant: 'secondary' },
}

export const checkStatusMeta: Record<CheckStatus, BadgeMeta> = {
  PASS: { label: '通过', variant: 'success' },
  FAIL: { label: '失败', variant: 'destructive' },
  UNKNOWN: { label: '无法判定', variant: 'warning' },
  SCORED: { label: '已评分', variant: 'secondary' },
  UNSCORED: { label: '未评分', variant: 'secondary' },
}

export const rowStateMeta: Record<Stability, BadgeMeta> = {
  STABLE: { label: '全部通过', variant: 'success' },
  UNSTABLE: { label: '有失败', variant: 'destructive' },
  INCOMPLETE: { label: '有未知结果', variant: 'warning' },
}

export const selectionKindLabels: Record<RunSelection['kind'], string> = {
  all: '全量测试',
  selected: '指定样例',
  failed: '复测失败样例',
}

export const sourceKindLabels: Record<RunSource['kind'], string> = {
  live: '平台执行',
  imported: '导入评测',
}

export type OptionStatus =
  | 'empty'
  | 'pending'
  | 'valid'
  | 'defaulted'
  | 'invalid'
  | 'incomplete'
  | 'error'

export interface OptionResolution<T extends { id: string }> {
  status: OptionStatus
  value: string
  item: T | null
  selectedId: string
  total: number
  optionsIncomplete: boolean
}

export function resolveOptionSelection<T extends { id: string }>(input: {
  selectedId: string
  items: T[]
  total?: number | null
  pending?: boolean
  error?: boolean
  allowDefault?: boolean
}): OptionResolution<T> {
  const { selectedId, items, pending = false, error = false, allowDefault = true } = input
  const total = input.total ?? items.length
  const optionsIncomplete = total > items.length
  const base = { selectedId, total, optionsIncomplete }
  if (error) return { ...base, status: 'error', value: selectedId, item: null }
  if (selectedId !== '') {
    const found = items.find((item) => item.id === selectedId) ?? null
    if (found) return { ...base, status: 'valid', value: found.id, item: found }
    if (pending) return { ...base, status: 'pending', value: selectedId, item: null }
    if (optionsIncomplete) {
      return { ...base, status: 'incomplete', value: selectedId, item: null }
    }
    return { ...base, status: 'invalid', value: '', item: null }
  }
  if (pending) return { ...base, status: 'pending', value: '', item: null }
  if (allowDefault && items.length > 0) {
    return { ...base, status: 'defaulted', value: items[0].id, item: items[0] }
  }
  return { ...base, status: 'empty', value: '', item: null }
}

export interface EnvironmentLike {
  id: string
  name: string
  adapter: string
  config: Record<string, unknown>
}

function stableValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableValue(record[key])}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function environmentPolicyConfig(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).filter(
      ([key]) => key !== 'device' && key !== 'data_seed' && key !== 'seed',
    ),
  )
}

export function environmentConfigMatchesPolicy(
  config: Record<string, unknown>,
  expectedPolicy: Record<string, unknown>,
): boolean {
  return stableValue(environmentPolicyConfig(config)) === stableValue(expectedPolicy)
}

export function resolveEnvironmentSelection(input: {
  selectedId: string
  environments: EnvironmentLike[]
  total?: number | null
  pending?: boolean
  error?: boolean
  requiredAdapter: string | null
  expectedAdapter?: string | null
  expectedPolicy?: Record<string, unknown> | null
  allowDefault?: boolean
}): OptionResolution<EnvironmentLike> & { incompatible: boolean } {
  const {
    selectedId,
    environments,
    pending = false,
    error = false,
    requiredAdapter,
    expectedAdapter = null,
    expectedPolicy = null,
    allowDefault = true,
  } = input
  const total = input.total ?? environments.length
  const optionsIncomplete = total > environments.length
  const base = { selectedId, total, optionsIncomplete }
  const adapterMatches = (environment: EnvironmentLike) =>
    (!requiredAdapter || environment.adapter === requiredAdapter) &&
    (!expectedAdapter || environment.adapter === expectedAdapter) &&
    (expectedPolicy === null ||
      environmentConfigMatchesPolicy(environment.config, expectedPolicy))
  if (error) {
    return { ...base, status: 'error', value: selectedId, item: null, incompatible: false }
  }
  if (selectedId !== '') {
    const found = environments.find((item) => item.id === selectedId) ?? null
    if (found) {
      if (!adapterMatches(found)) {
        return {
          ...base,
          status: 'invalid',
          value: '',
          item: null,
          incompatible: true,
        }
      }
      return { ...base, status: 'valid', value: found.id, item: found, incompatible: false }
    }
    if (pending) {
      return {
        ...base,
        status: 'pending',
        value: selectedId,
        item: null,
        incompatible: false,
      }
    }
    if (optionsIncomplete) {
      return {
        ...base,
        status: 'incomplete',
        value: selectedId,
        item: null,
        incompatible: false,
      }
    }
    return { ...base, status: 'invalid', value: '', item: null, incompatible: false }
  }
  if (pending) return { ...base, status: 'pending', value: '', item: null, incompatible: false }
  if (!allowDefault) return { ...base, status: 'empty', value: '', item: null, incompatible: false }
  const compatible = environments.filter(adapterMatches)
  if (compatible.length > 0) {
    return {
      ...base,
      status: 'defaulted',
      value: compatible[0].id,
      item: compatible[0],
      incompatible: false,
    }
  }
  return { ...base, status: 'empty', value: '', item: null, incompatible: false }
}

export interface BuildOption {
  id: string
  build: string
  commit: string | null
}

export interface PrefillBuildResolution {
  resolution: OptionResolution<BuildOption>
  prompt: string | null
}

export function resolvePrefillBuild(input: {
  selectedId: string
  items: BuildOption[]
  total: number | null | undefined
  pending: boolean
  error: boolean
  originBuildId: string
  verifiedFixIds: string[]
}): PrefillBuildResolution {
  const { selectedId, items, total, pending, error, originBuildId, verifiedFixIds } = input
  const base = {
    selectedId,
    total: total ?? items.length,
    optionsIncomplete: (total ?? items.length) > items.length,
  }
  const make = (
    status: OptionResolution<BuildOption>['status'],
    value: string,
    item: BuildOption | null,
  ): OptionResolution<BuildOption> => ({ ...base, status, value, item })
  if (error) {
    return {
      resolution: make('error', selectedId, null),
      prompt: '读取被测版本列表失败，请重查后再提交。',
    }
  }
  if (pending) {
    return { resolution: make('pending', selectedId, null), prompt: null }
  }
  if (selectedId !== '') {
    const resolved = resolveOptionSelection({
      selectedId,
      items,
      total,
      pending: false,
      allowDefault: false,
    })
    if (resolved.status === 'valid') {
      return { resolution: resolved, prompt: null }
    }
    if (resolved.status === 'incomplete') {
      const label = verifiedFixIds.includes(selectedId)
        ? `已验证修复版本 ${selectedId}`
        : `所选被测版本 ${selectedId}`
      return {
        resolution: resolved,
        prompt: `${label} 尚未加载到当前分页选项中，无法确认是否仍可用，请确认或重新选择被测版本。`,
      }
    }
    if (verifiedFixIds.includes(selectedId)) {
      return {
        resolution: resolved,
        prompt: `已验证修复版本 ${selectedId} 已不可选，请重新选择被测版本。`,
      }
    }
    return { resolution: resolved, prompt: '所选被测版本已失效或不属于当前被测对象，请重新选择。' }
  }
  if (verifiedFixIds.length > 1) {
    return {
      resolution: make('empty', '', null),
      prompt: `存在多个已验证修复版本（${verifiedFixIds.join('、')}），无法自动区分，请明确选择被测版本。`,
    }
  }
  if (verifiedFixIds.length === 1) {
    const [verifiedId] = verifiedFixIds
    const resolved = resolveOptionSelection({
      selectedId: verifiedId,
      items,
      total,
      pending: false,
      allowDefault: false,
    })
    if (resolved.status === 'valid') return { resolution: resolved, prompt: null }
    if (resolved.status === 'incomplete') {
      return {
        resolution: resolved,
        prompt: `已验证修复版本 ${verifiedId} 尚未加载到当前分页选项中，无法确认是否可用，请确认或重新选择被测版本。`,
      }
    }
    return {
      resolution: resolved,
      prompt: `已验证修复版本 ${verifiedId} 已不可选，请重新选择被测版本。`,
    }
  }
  const candidates = items.filter((item) => item.id !== originBuildId)
  if (candidates.length > 1) {
    return {
      resolution: make('empty', '', null),
      prompt: `存在多个修复候选版本（${candidates.map((item) => item.build).join('、')}），无法自动区分，请明确选择原被测版本复现或修复候选版本。`,
    }
  }
  if (candidates.length === 1) {
    return { resolution: make('defaulted', candidates[0].id, candidates[0]), prompt: null }
  }
  const originItem = items.find((item) => item.id === originBuildId) ?? null
  if (originItem) {
    return { resolution: make('defaulted', originItem.id, originItem), prompt: null }
  }
  if (items.length > 0) {
    return { resolution: make('defaulted', items[0].id, items[0]), prompt: null }
  }
  return {
    resolution: make('empty', '', null),
    prompt: '当前被测对象还没有登记被测版本，请先登记被测版本。',
  }
}

export function requiredAdapterForSuite(
  spec: components['schemas']['SuiteDefinition'],
): string | null {
  let hasCatalog = false
  let hasBrowser = false
  let hasOtherStep = false
  for (const testCase of spec.cases) {
    for (const step of testCase.steps ?? []) {
      if (step.uses.startsWith('catalog.')) hasCatalog = true
      else if (step.uses.startsWith('browser.')) hasBrowser = true
      else hasOtherStep = true
    }
  }
  if (hasCatalog) return 'catalog'
  if (hasBrowser) return 'browser'
  if (hasOtherStep) return 'sandbox'
  return null
}

export interface FailedTrialPair {
  case_id: string
  row_id: string
}

export async function collectFailedPairs(
  loadPage: (
    offset: number,
    limit: number,
  ) => Promise<{ items: FailedTrialPair[]; total: number }>,
  options: { limit?: number; signal?: AbortSignal; maxPages?: number } = {},
): Promise<FailedTrialPair[]> {
  const limit = options.limit ?? 100
  const maxPages = options.maxPages ?? 1000
  const seen = new Map<string, FailedTrialPair>()
  let offset = 0
  let pageCount = 0
  while (true) {
    if (options.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const page = await loadPage(offset, limit)
    pageCount += 1
    for (const item of page.items) {
      const key = `${item.case_id}/${item.row_id}`
      if (!seen.has(key)) {
        seen.set(key, { case_id: item.case_id, row_id: item.row_id })
      }
    }
    offset += page.items.length
    if (page.items.length === 0 || offset >= page.total) break
    if (pageCount >= maxPages) {
      throw new Error('失败样例列表分页过多，已停止读取')
    }
  }
  return [...seen.values()]
}

export type RunCheckMode = 'live' | 'imported' | 'export' | 'retest'

export type RunTargetStatus =
  | 'import'
  | 'export'
  | 'environment-missing'
  | 'ready'
  | 'target-unconfigured'
  | 'target-pending'
  | 'target-unavailable'
  | 'target-invalid'
  | 'target-mismatch'

export interface BrowserTargetSummary {
  id: string
  name: string
  entry_url: string
  login_mode?: string
  system_id?: string
}

export interface RunTargetSummary {
  mode: RunCheckMode
  modeLabel: string
  status: RunTargetStatus
  environment: EnvironmentLike | null
  adapter: string | null
  targetId: string | null
  browserTarget: BrowserTargetSummary | null
  catalogQuerySystems: string[]
  catalogConfigState: 'server-check' | null
}

const MODE_LABELS: Record<RunCheckMode, string> = {
  live: '平台执行',
  imported: '导入评测',
  export: '导出回归测试请求',
  retest: '导出复测请求',
}

export function summarizeRunTarget(input: {
  mode: RunCheckMode
  environment?: EnvironmentLike | null
  browserTargets?: BrowserTargetSummary[] | null
  browserTargetsPending?: boolean
  browserTargetsUnavailable?: boolean
  systemId?: string | null
  catalogQuerySystems?: string[]
}): RunTargetSummary {
  const { mode } = input
  const base: RunTargetSummary = {
    mode,
    modeLabel: MODE_LABELS[mode],
    status: 'ready',
    environment: null,
    adapter: null,
    targetId: null,
    browserTarget: null,
    catalogQuerySystems: [],
    catalogConfigState: null,
  }
  if (mode === 'imported') return { ...base, status: 'import' }
  if (mode === 'export' || mode === 'retest') return { ...base, status: 'export' }
  const environment = input.environment ?? null
  if (!environment) return { ...base, status: 'environment-missing' }
  const withEnv = { ...base, environment, adapter: environment.adapter }
  if (environment.adapter === 'browser') {
    const raw = environment.config.target_id
    const targetId = typeof raw === 'string' && raw !== '' ? raw : null
    if (!targetId) return { ...withEnv, status: 'target-unconfigured' }
    if (input.browserTargetsPending) {
      return { ...withEnv, status: 'target-pending', targetId }
    }
    if (input.browserTargetsUnavailable || !input.browserTargets) {
      return { ...withEnv, status: 'target-unavailable', targetId }
    }
    const browserTarget =
      input.browserTargets.find((target) => target.id === targetId) ?? null
    if (!browserTarget) return { ...withEnv, status: 'target-invalid', targetId }
    if (
      input.systemId &&
      browserTarget.system_id &&
      browserTarget.system_id !== input.systemId
    ) {
      return { ...withEnv, status: 'target-mismatch', targetId, browserTarget }
    }
    return { ...withEnv, status: 'ready', targetId, browserTarget }
  }
  if (environment.adapter === 'catalog') {
    const systems: string[] = []
    for (const raw of input.catalogQuerySystems ?? []) {
      if (typeof raw === 'string' && raw !== '' && !systems.includes(raw)) systems.push(raw)
    }
    return {
      ...withEnv,
      status: 'ready',
      catalogQuerySystems: systems,
      catalogConfigState: 'server-check',
    }
  }
  return withEnv
}

export type ReadinessField =
  | 'system'
  | 'build'
  | 'suite'
  | 'suiteVersion'
  | 'environment'
  | 'target'

export type ReadinessIssueKind = 'missing' | 'invalid' | 'incomplete' | 'pending' | 'error'

export interface ReadinessIssue {
  field: ReadinessField
  kind: ReadinessIssueKind
  message: string
  blocking: boolean
  href: string | null
  linkLabel: string | null
}

function optionIssue(
  field: ReadinessField,
  status: OptionStatus,
  labels: {
    subject: string
    missing: string
    invalid: string
    loading: string
    failed: string
    href: string
    linkLabel: string
  },
): ReadinessIssue | null {
  if (status === 'valid' || status === 'defaulted') return null
  if (status === 'error') {
    return {
      field,
      kind: 'error',
      message: labels.failed,
      blocking: true,
      href: labels.href,
      linkLabel: labels.linkLabel,
    }
  }
  if (status === 'pending') {
    return {
      field,
      kind: 'pending',
      message: labels.loading,
      blocking: true,
      href: null,
      linkLabel: null,
    }
  }
  if (status === 'incomplete') {
    return {
      field,
      kind: 'incomplete',
      message: `${labels.subject}选项尚未加载完整，当前保留所选编号且不会自动切换到首项；请确认或重新选择。`,
      blocking: false,
      href: labels.href,
      linkLabel: labels.linkLabel,
    }
  }
  if (status === 'invalid') {
    return {
      field,
      kind: 'invalid',
      message: labels.invalid,
      blocking: true,
      href: labels.href,
      linkLabel: labels.linkLabel,
    }
  }
  return {
    field,
    kind: 'missing',
    message: labels.missing,
    blocking: true,
    href: labels.href,
    linkLabel: labels.linkLabel,
  }
}

export function runReadinessIssues(input: {
  mode: RunCheckMode
  system: { status: OptionStatus; systemId: string }
  build: { status: OptionStatus; systemId: string }
  suite: { status: OptionStatus }
  suiteVersion: { status: OptionStatus; suiteId: string }
  environment: { status: OptionStatus; adapter: string | null }
  target: RunTargetSummary
  environmentRequired: boolean
  requiredAdapter: string | null
}): ReadinessIssue[] {
  const issues: ReadinessIssue[] = []
  const systemUsable =
    input.system.status === 'valid' ||
    input.system.status === 'defaulted' ||
    input.system.status === 'incomplete'
  const systemIssue = optionIssue('system', input.system.status, {
    subject: '被测对象',
    missing: '缺少被测对象：还没有可选的被测对象，请先创建被测对象。',
    invalid: '所选被测对象已失效或不存在，请重新选择。',
    loading: '正在加载被测对象…',
    failed: '读取被测对象失败，请重查后再提交。',
    href: '/systems',
    linkLabel: '前往被测对象',
  })
  if (systemIssue) issues.push(systemIssue)

  if (systemUsable) {
    const buildHref = input.build.systemId ? `/systems/${input.build.systemId}` : '/systems'
    const buildIssue = optionIssue('build', input.build.status, {
      subject: '被测版本',
      missing: '缺少被测版本：当前被测对象还没有登记被测版本，请先登记被测版本。',
      invalid: '所选被测版本已失效或不属于当前被测对象，请重新选择。',
      loading: '正在加载被测版本…',
      failed: '读取被测版本失败，请重查后再提交。',
      href: buildHref,
      linkLabel: '前往被测对象',
    })
    if (buildIssue) issues.push(buildIssue)
  }

  const suiteUsable =
    input.suite.status === 'valid' ||
    input.suite.status === 'defaulted' ||
    input.suite.status === 'incomplete'
  const suiteIssue = optionIssue('suite', input.suite.status, {
    subject: '测试集',
    missing: '缺少测试集标准：还没有已发布的测试集，请先创建并发布测试集版本。',
    invalid: '所选测试集已失效，请重新选择。',
    loading: '正在加载测试集…',
    failed: '读取测试集失败，请重查后再提交。',
    href: '/suites',
    linkLabel: '前往测试集',
  })
  if (suiteIssue) issues.push(suiteIssue)

  if (suiteUsable) {
    const versionHref = input.suiteVersion.suiteId
      ? `/suites/${input.suiteVersion.suiteId}`
      : '/suites'
    const versionIssue = optionIssue('suiteVersion', input.suiteVersion.status, {
      subject: '测试集版本',
      missing: '缺少测试集标准：该测试集还没有已发布版本，请先发布测试集版本。',
      invalid: '所选测试集版本已失效，请重新选择。',
      loading: '正在加载测试集版本…',
      failed: '读取测试集版本失败，请重查后再提交。',
      href: versionHref,
      linkLabel: '前往测试集',
    })
    if (versionIssue) issues.push(versionIssue)
  }

  if (input.environmentRequired) {
    const adapter = input.requiredAdapter
    const missingEnv =
      adapter === 'catalog'
        ? '缺少运行环境：请先新增适配器为 catalog 的运行环境。'
        : adapter === 'browser'
          ? '缺少运行环境：请先新增适配器为 browser 的浏览器运行环境。'
          : adapter === 'sandbox'
            ? '缺少运行环境：请先新增适配器为 sandbox 的运行环境。'
            : '缺少运行环境：请先新增运行环境。'
    const envIssue = optionIssue('environment', input.environment.status, {
      subject: '运行环境',
      missing: missingEnv,
      invalid: '所选运行环境已失效或不适用于当前测试集，请重新选择。',
      loading: '正在加载运行环境…',
      failed: '读取运行环境失败，请重查后再提交。',
      href: '/environments',
      linkLabel: '前往运行环境',
    })
    if (envIssue) issues.push(envIssue)

    const envUsable =
      input.environment.status === 'valid' ||
      input.environment.status === 'defaulted' ||
      input.environment.status === 'incomplete'
    if (envUsable) {
      if (input.target.status === 'target-invalid') {
        issues.push({
          field: 'target',
          kind: 'invalid',
          message:
            '访问入口已失效或未授权：运行环境关联的访问入口不存在，请重新选择运行环境；不会自动改用其他访问入口。',
          blocking: true,
          href: '/systems',
          linkLabel: '查看被测对象',
        })
      } else if (input.target.status === 'target-mismatch') {
        issues.push({
          field: 'target',
          kind: 'invalid',
          message:
            '访问入口不属于当前被测对象：请更换运行环境，或从该被测对象下选择对应的访问入口。',
          blocking: true,
          href: '/environments',
          linkLabel: '前往运行环境',
        })
      } else if (input.target.status === 'target-unconfigured') {
        issues.push({
          field: 'target',
          kind: 'missing',
          message: '运行环境未关联访问入口，请选择配置了 target_id 的浏览器环境。',
          blocking: true,
          href: '/environments',
          linkLabel: '前往运行环境',
        })
      } else if (input.target.status === 'target-pending') {
        issues.push({
          field: 'target',
          kind: 'pending',
          message: '正在读取访问入口摘要…',
          blocking: true,
          href: null,
          linkLabel: null,
        })
      } else if (input.target.status === 'target-unavailable') {
        issues.push({
          field: 'target',
          kind: 'error',
          message: '无法读取访问入口摘要，请稍后重试。',
          blocking: true,
          href: null,
          linkLabel: null,
        })
      }
    }
  }
  return issues
}

export interface ScopeRow {
  caseId: string
  rowId: string
}

export interface RunScopeSummary {
  kind: RunSelection['kind']
  scopeLabel: string
  scopeNote: string
  pairs: Array<{ case_id: string; row_id: string }>
  rowCount: number
  plannedCount: number
  staleKeys: string[]
  repeatsNumber: number
  allRowsSelected: boolean
  tooManyTrials: boolean
}

const SCOPE_NOTES: Record<RunSelection['kind'], string> = {
  all: '全量测试覆盖当前测试集版本的全部样例。',
  selected: '指定样例属于局部范围，即使选全也属于局部，不能代替全量测试。',
  failed: '复测失败样例只取原运行中失败过的样例（只出现无法判定的样例不入选），沿用重复次数。',
}

export function summarizeRunScope(input: {
  rows: ScopeRow[]
  selectionKind: RunSelection['kind']
  selectionKeys?: string[]
  failedPairs?: Array<{ case_id: string; row_id: string }>
  repeats: number | string
}): RunScopeSummary {
  const { rows, selectionKind } = input
  const rowByKey = new Map(rows.map((row) => [`${row.caseId}/${row.rowId}`, row]))
  let pairs: Array<{ case_id: string; row_id: string }>
  let staleKeys: string[] = []
  let allRowsSelected = false

  if (selectionKind === 'selected') {
    const wanted = new Set<string>()
    const stale = new Set<string>()
    for (const key of input.selectionKeys ?? []) {
      if (rowByKey.has(key)) wanted.add(key)
      else stale.add(key)
    }
    staleKeys = [...stale]
    pairs = rows
      .filter((row) => wanted.has(`${row.caseId}/${row.rowId}`))
      .map((row) => ({ case_id: row.caseId, row_id: row.rowId }))
    allRowsSelected = rows.length > 0 && pairs.length === rows.length
  } else if (selectionKind === 'failed') {
    const failed = new Set(
      (input.failedPairs ?? []).map((pair) => `${pair.case_id}/${pair.row_id}`),
    )
    pairs = rows
      .filter((row) => failed.has(`${row.caseId}/${row.rowId}`))
      .map((row) => ({ case_id: row.caseId, row_id: row.rowId }))
  } else {
    pairs = rows.map((row) => ({ case_id: row.caseId, row_id: row.rowId }))
  }

  const repeatsNumber = Number(input.repeats)
  const validRepeats =
    Number.isInteger(repeatsNumber) && repeatsNumber >= 1 && repeatsNumber <= 10
  const plannedCount = validRepeats ? pairs.length * repeatsNumber : 0
  return {
    kind: selectionKind,
    scopeLabel: selectionKindLabels[selectionKind],
    scopeNote: SCOPE_NOTES[selectionKind],
    pairs,
    rowCount: pairs.length,
    plannedCount,
    staleKeys,
    repeatsNumber: validRepeats ? repeatsNumber : 0,
    allRowsSelected,
    tooManyTrials: plannedCount > 1000,
  }
}

export function selectionLabel(selection: RunSelection): string {
  if (selection.kind === 'selected') {
    return `${selectionKindLabels.selected}（${selection.pairs.length} 个样例）`
  }
  if (selection.kind === 'failed') {
    return selectionKindLabels.failed
  }
  return selectionKindLabels.all
}

export function sourceLabel(source: RunSource): string {
  if (source.kind === 'imported') {
    return `导入评测（${source.source_label}）`
  }
  return sourceKindLabels.live
}

export const reasonLabels: Record<string, string> = {
  ASSERTION_FAILED: '检查未通过',
  MISSING_FACT: '缺少事实',
  TARGET_NOT_FOUND: '未找到目标',
  TARGET_AMBIGUOUS: '目标不唯一',
  WAIT_TIMEOUT: '等待超时',
  ACTION_FAILED: '动作失败',
  TARGET_UNREACHABLE: '目标不可达',
  INVALID_TYPE: '类型不符',
  MISSING_RECORD: '缺少记录',
  NO_SCORE: '无评分',
  UNKNOWN: '未知原因',
  AUTHORIZATION_DENIED: '越权被拒',
  CANCELLED: '已取消',
  EFFECT_UNKNOWN: '效果未知',
  ENVIRONMENT_PREPARE_FAILED: '环境准备失败',
  EXECUTOR_LOST: '执行器失联',
  LEASE_LOST: '租约丢失',
  LOGIN_REQUIRED: '需要登录',
  START_FAILED: '启动失败',
  DURATION_EXCEEDED: '超过时长限制',
  SENSITIVE_PAGE: '敏感页面',
}

export function reasonLabel(code: string): string {
  const label = Object.hasOwn(reasonLabels, code) ? reasonLabels[code] : undefined
  return label ? `${label}（${code}）` : code
}

export const countHelp = {
  planned: '本次运行的计划样例测试次数，等于入选样例数乘以重复次数',
  passed: '判定为通过的样例测试次数',
  failed: '判定为失败的样例测试次数',
  unknown: '判定为无法判定的样例测试次数',
  blocked: '包含关键检查项失败的样例测试次数',
  stable: '所有重复结果均为通过的样例数',
  rows: '本次运行涉及的样例数',
} as const

export function isActive(state: RunState): boolean {
  return state === 'QUEUED' || state === 'RUNNING' || state === 'CANCELLING'
}

/** 前台每 2 秒轮询，页面进入后台后降到 10 秒。 */
export function activePollInterval(): number {
  return typeof document !== 'undefined' && document.hidden ? 10_000 : 2_000
}
