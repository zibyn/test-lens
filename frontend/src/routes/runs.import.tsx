import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useLayoutEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EvidenceTable, ObservationImportPanel } from '@/components/evidence-table'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import {
  buildOptionText,
  ensureRetestAssociation,
  originalBuildLabel,
  rememberAssociationFailure,
  validateRetestPrefill,
  verifiedFixBuildIds,
  type RetestScope,
} from '@/components/finding-panel'
import { PageHeader } from '@/components/page-header'
import { RunLink } from '@/components/run-link'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  buildEvidenceTablePlan,
  convertEvidenceDraft,
  decodeEvidenceRows,
  draftHasUnsetEdits,
  evidenceFieldLabel,
  filterObservationsToPlan,
  newObservationDraftRow,
  observationDraftKey,
  sourceNameLabel,
  type ObservationDraftRow,
  type ObservationPayload,
} from '@/lib/evidence-table'
import { ID_PATTERN } from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'
import {
  collectFailedPairs,
  resolveOptionSelection,
  resolvePrefillBuild,
  runReadinessIssues,
  summarizeRunScope,
  summarizeRunTarget,
  type BuildOption,
  type RunSelection,
} from '@/lib/run-status'
import { useSuiteVersion } from '@/lib/use-suite-version'

type ImportRunRequest = components['schemas']['ImportRunRequest']
type Observation = components['schemas']['Observation']

type SelectionKind = RunSelection['kind']
type ImportMode = 'table' | 'json'
type ImportField =
  | 'systemId'
  | 'buildId'
  | 'suiteId'
  | 'suiteVersion'
  | 'repeats'
  | 'selection'
  | 'parentId'
  | 'sourceLabel'
  | 'observations'

interface SelectionRow {
  caseId: string
  rowId: string
  caseName: string
  rowSummary: string
}

const FIELD_IDS: Record<ImportField, string> = {
  systemId: 'import-system',
  buildId: 'import-build',
  suiteId: 'import-suite',
  suiteVersion: 'import-suite-version',
  repeats: 'import-repeats',
  selection: 'import-selection',
  parentId: 'import-parent',
  sourceLabel: 'import-source-label',
  observations: 'import-observations',
}

type ImportSearch = {
  findingId?: string
  systemId?: string
  buildId?: string
  suiteId?: string
  suiteVersion?: number
  invalidSuite?: boolean
  invalidSelection?: boolean
  repeats?: number
  selectionKind?: SelectionKind
  caseId?: string
  rowId?: string
}

export const Route = createFileRoute('/runs/import')({
  validateSearch: ({
    findingId,
    systemId,
    buildId,
    suiteId,
    suiteVersion,
    repeats,
    selectionKind,
    caseId,
    rowId,
  }): ImportSearch => {
    const list: ImportSearch = {}
    const validFindingId =
      typeof findingId === 'string' && ID_PATTERN.test(findingId) ? findingId : undefined
    if (validFindingId) list.findingId = validFindingId
    if (typeof systemId === 'string' && ID_PATTERN.test(systemId)) list.systemId = systemId
    if (typeof buildId === 'string' && ID_PATTERN.test(buildId)) list.buildId = buildId
    if (suiteId !== undefined || suiteVersion !== undefined) {
      if (
        typeof suiteId === 'string' &&
        ID_PATTERN.test(suiteId) &&
        typeof suiteVersion === 'number' &&
        Number.isSafeInteger(suiteVersion) &&
        suiteVersion > 0
      ) {
        list.suiteId = suiteId
        list.suiteVersion = suiteVersion
      } else {
        list.invalidSuite = true
      }
    }
    if (
      typeof repeats === 'number' &&
      Number.isSafeInteger(repeats) &&
      repeats >= 1 &&
      repeats <= 10
    ) {
      list.repeats = repeats
    }
    if (selectionKind === 'all' || selectionKind === 'selected' || selectionKind === 'failed') {
      list.selectionKind = selectionKind
    }
    const validCaseId =
      typeof caseId === 'string' && ID_PATTERN.test(caseId) ? caseId : undefined
    const validRowId = typeof rowId === 'string' && ID_PATTERN.test(rowId) ? rowId : undefined
    if (validCaseId) list.caseId = validCaseId
    if (validRowId) list.rowId = validRowId
    if (
      !validFindingId &&
      (caseId !== undefined || rowId !== undefined || selectionKind === 'selected') &&
      (!validCaseId || !validRowId || selectionKind !== 'selected')
    ) {
      list.invalidSelection = true
      list.selectionKind = 'selected'
    }
    return list
  },
  remountDeps: ({ search }) => [
    search.findingId,
    search.systemId,
    search.buildId,
    search.suiteId,
    search.suiteVersion,
    search.invalidSuite,
    search.invalidSelection,
    search.repeats,
    search.selectionKind,
    search.caseId,
    search.rowId,
  ],
  component: ImportRunPage,
})

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function mapServerField(field: string): ImportField | null {
  if (field === 'system_id') return 'systemId'
  if (field === 'build_id') return 'buildId'
  if (field === 'suite' || field.startsWith('suite.')) return 'suiteId'
  if (field === 'repeats') return 'repeats'
  if (field === 'selection.parent_run_id') return 'parentId'
  if (field === 'selection' || field.startsWith('selection.')) return 'selection'
  if (field === 'source_label') return 'sourceLabel'
  if (field.startsWith('observations')) return 'observations'
  return null
}

function locateServerObservationError(
  field: string,
  message: string,
  observations: ObservationPayload[],
): string | null {
  const match = /^observations\[(\d+)\](?:\.(.+))?$/.exec(field)
  if (!match) return null
  const observation = observations[Number(match[1])]
  if (!observation) return null
  const rest = match[2] ?? ''
  let label = '观测记录'
  if (rest.startsWith('evidence')) {
    const evidenceMatch = /^evidence\[(\d+)\](?:\.(.+))?$/.exec(rest)
    if (evidenceMatch) {
      const evidence = observation.evidence[Number(evidenceMatch[1])]
      const source = sourceNameLabel(evidence?.source)
      const detail = evidenceMatch[2] ?? ''
      if (detail === 'object') label = '证据对象'
      else if (detail === 'source' || detail === '') {
        label = source ? `${source}来源` : '证据来源'
      } else if (detail === 'step') label = `${source}步骤`
      else if (detail === 'observed_at_ms') label = `${source}观察时间`
      else if (detail === 'missing_reason') label = `${source}缺证原因`
      else if (detail === 'missing_target') label = `${source}缺失对象`
      else if (detail === 'missing_fact_fields' || detail.startsWith('missing_fact_fields.'))
        label = `${source}缺失事实字段`
      else if (detail === 'window_completeness') label = `${source}观察窗口`
      else if (detail.startsWith('facts.')) {
        const fact = detail.slice('facts.'.length)
        label = evidenceFieldLabel(evidence?.source ?? null, fact)
      } else label = `${source}证据${detail}`
    } else {
      label = '证据列表'
    }
  } else if (rest === 'source_id') label = '来源编号'
  else if (rest === 'rep') label = '重复序号'
  return `用例 ${observation.case_id} · 样例 ${observation.row_id} · 第 ${observation.rep} 次 · ${label}：${message}（服务端拒绝，已保留当前输入）`
}

function rowSummaryOf(values: Record<string, boolean | number | string | null>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' · ')
}

function ImportPrefillGatePage({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="导入评测"
        description="提交外部观测记录与来源标识，同步完成判定、结果汇总与单次报告。"
      />
      {children}
    </div>
  )
}

function ImportPrefillGate({ search }: { search: ImportSearch }) {
  const findingQuery = useQuery({
    queryKey: ['findings', 'prefill', search.findingId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/findings/{finding_id}', {
          params: { path: { finding_id: search.findingId ?? '' } },
        }),
      ),
    enabled: Boolean(search.findingId),
    retry: false,
  })
  if (findingQuery.isPending) {
    return (
      <ImportPrefillGatePage>
        <LoadingState label="读取原问题预填条件…" />
      </ImportPrefillGatePage>
    )
  }
  if (findingQuery.isError) {
    return (
      <ImportPrefillGatePage>
        <ErrorAlert
          action={
            <Button variant="outline" size="sm" asChild>
              <Link to="/runs/import">重新选择</Link>
            </Button>
          }
        >
          未取得原问题记录：{formatApiError(findingQuery.error)}。不会使用默认条件预填，请返回重新选择。
        </ErrorAlert>
      </ImportPrefillGatePage>
    )
  }
  const finding = findingQuery.data
  const scope: RetestScope | undefined =
    search.selectionKind === 'all'
      ? 'all'
      : search.selectionKind === 'selected'
        ? 'selected'
        : undefined
  const issue = validateRetestPrefill(finding, { source: 'imported', scope, search })
  if (issue) {
    return (
      <ImportPrefillGatePage>
        <ErrorAlert
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" asChild>
                <Link to="/runs/$runId" params={{ runId: finding.origin.run_id }}>
                  返回原运行
                </Link>
              </Button>
              <Button variant="outline" size="sm" asChild>
                <Link to="/runs/import">重新选择</Link>
              </Button>
            </div>
          }
        >
          {issue}
        </ErrorAlert>
      </ImportPrefillGatePage>
    )
  }
  return (
    <ImportWorkspace
      key={`finding:${finding.id}:${scope}`}
      search={search}
      finding={finding}
      prefillScope={scope ?? 'all'}
    />
  )
}

function ImportRunPage() {
  const search = Route.useSearch()
  if (search.findingId) return <ImportPrefillGate search={search} />
  return <ImportWorkspace key="plain" search={search} finding={null} prefillScope={null} />
}

function ImportWorkspace({
  search,
  finding,
  prefillScope,
}: {
  search: ImportSearch
  finding: components['schemas']['Finding'] | null
  prefillScope: RetestScope | null
}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const origin = finding?.origin
  const activeFindingId = finding?.id ?? null
  const initialVerifiedFixIds = finding ? verifiedFixBuildIds(finding) : []
  const initialConditions = origin?.conditions

  const [systemId, setSystemId] = useState(
    finding ? finding.origin.system_id : (search.systemId ?? ''),
  )
  const [buildId, setBuildId] = useState(
    finding
      ? initialVerifiedFixIds.length === 1
        ? initialVerifiedFixIds[0]
        : ''
      : (search.buildId ?? ''),
  )
  const [suiteId, setSuiteId] = useState(
    finding ? finding.origin.suite_id : (search.suiteId ?? ''),
  )
  const [suiteVersion, setSuiteVersion] = useState(
    finding ? String(finding.origin.suite_version) : String(search.suiteVersion ?? ''),
  )
  const [repeats, setRepeats] = useState(
    finding ? String(finding.origin.repeats) : search.repeats ? String(search.repeats) : '1',
  )
  const [selectionKind, setSelectionKind] = useState<SelectionKind>(
    finding ? (prefillScope ?? 'all') : (search.selectionKind ?? 'all'),
  )
  const [selectionKeys, setSelectionKeys] = useState<string[]>(
    finding
      ? finding.origin.source === 'imported' && prefillScope === 'selected'
        ? [`${finding.origin.case_id}/${finding.origin.row_id}`]
        : []
      : search.selectionKind === 'selected' && search.caseId && search.rowId
        ? [`${search.caseId}/${search.rowId}`]
        : [],
  )
  const initialDevice =
    finding && typeof initialConditions?.device === 'string' ? initialConditions.device : ''
  const initialSeedRaw = finding ? initialConditions?.data_seed : null
  const [device, setDevice] = useState(initialDevice)
  const [dataSeed, setDataSeed] = useState(
    initialSeedRaw === null || initialSeedRaw === undefined ? '' : String(initialSeedRaw),
  )
  const seedNumeric = typeof initialSeedRaw === 'number'
  const [parentRunId, setParentRunId] = useState('')
  const [ignoreInvalidSuite, setIgnoreInvalidSuite] = useState(false)
  const [ignoreInvalidSelection, setIgnoreInvalidSelection] = useState(false)
  const [draftRowsByTarget, setDraftRowsByTarget] = useState<
    Record<string, Record<string, ObservationDraftRow>>
  >({})
  const [jsonTextByTarget, setJsonTextByTarget] = useState<Record<string, string>>({})
  const [jsonDirtyByTarget, setJsonDirtyByTarget] = useState<Record<string, boolean>>({})
  const [modeByTarget, setModeByTarget] = useState<Record<string, ImportMode>>({})
  const [sourceLabelByTarget, setSourceLabelByTarget] = useState<Record<string, string>>({})
  const [uiTargetKey, setUiTargetKey] = useState<string | null>(null)
  const [modeNotice, setModeNotice] = useState<string | null>(null)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [observationImportOpen, setObservationImportOpen] = useState(false)
  const [showTableIssues, setShowTableIssues] = useState(false)
  const [tableServerError, setTableServerError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ImportField, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const pendingKeysRef = useRef<Record<string, { body: string; key: string }>>({})
  const currentTargetKeyRef = useRef('')

  const systems = useQuery({
    queryKey: ['systems'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/systems', { params: { query: { limit: 100 } } })),
    retry: false,
  })
  const suites = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
    retry: false,
  })
  const systemItems = systems.data?.items ?? []
  const systemIds = systemItems.map((item) => item.id)
  const suiteIds = suites.data?.items.map((item) => item.id) ?? []
  const systemResolution = resolveOptionSelection({
    selectedId: systemId,
    items: systemItems,
    total: systems.data?.total,
    pending: systems.isPending,
    error: systems.isError,
  })
  const effectiveSystemId = systemResolution.value
  const effectiveSystem = systemResolution.item
  const invalidSuite = Boolean(search.invalidSuite) && !ignoreInvalidSuite
  const invalidSelection = Boolean(search.invalidSelection) && !ignoreInvalidSelection
  const rawSuiteResolution = resolveOptionSelection({
    selectedId: suiteId,
    items: suites.data?.items ?? [],
    total: suites.data?.total,
    pending: suites.isPending,
    error: suites.isError,
  })
  const suiteResolution = invalidSuite
    ? { ...rawSuiteResolution, status: 'invalid' as const, value: '', item: null }
    : rawSuiteResolution
  const effectiveSuiteId = suiteResolution.value
  const effectiveSuite = suiteResolution.item

  const buildsQuery = useQuery({
    queryKey: ['systems', effectiveSystemId, 'builds'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/systems/{system_id}/builds', {
          params: { path: { system_id: effectiveSystemId }, query: { limit: 100 } },
        }),
      ),
    enabled: effectiveSystemId !== '',
    retry: false,
  })
  const builds: BuildOption[] = buildsQuery.data?.items ?? []
  const verifiedFixIds = finding ? verifiedFixBuildIds(finding) : []
  const buildResolutionState = finding
    ? resolvePrefillBuild({
        selectedId: buildId,
        items: builds,
        total: buildsQuery.data?.total,
        pending: effectiveSystemId !== '' && buildsQuery.isPending,
        error: buildsQuery.isError,
        originBuildId: finding.origin.build_id,
        verifiedFixIds,
      })
    : {
        resolution: resolveOptionSelection({
          selectedId: buildId,
          items: builds,
          total: buildsQuery.data?.total,
          pending: effectiveSystemId !== '' && buildsQuery.isPending,
          error: buildsQuery.isError,
        }),
        prompt: null,
      }
  const buildResolution = buildResolutionState.resolution
  const buildPrompt = buildResolutionState.prompt
  const effectiveBuildId = buildResolution.value
  const effectiveBuild = buildResolution.item

  const suiteDetailQuery = useQuery({
    queryKey: ['suites', effectiveSuiteId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suites/{suite_id}', {
          params: { path: { suite_id: effectiveSuiteId } },
        }),
      ),
    enabled: effectiveSuiteId !== '',
    retry: false,
  })
  const suiteVersions = suiteDetailQuery.data?.versions ?? []
  const suiteVersionItems = suiteVersions.map((item) => ({
    id: String(item.version),
    name: item.name,
    version: item.version,
  }))
  const suiteVersionResolution = resolveOptionSelection({
    selectedId: suiteVersion,
    items: suiteVersionItems,
    total: suiteVersionItems.length,
    pending: effectiveSuiteId !== '' && suiteDetailQuery.isPending,
    error: suiteDetailQuery.isError,
  })
  const effectiveSuiteVersion = suiteVersionResolution.value
  const specVersionConfirmed =
    suiteVersionResolution.status === 'valid' ||
    suiteVersionResolution.status === 'defaulted' ||
    suiteVersionResolution.status === 'incomplete'
  const versionSpecQuery = useSuiteVersion(
    effectiveSuiteId,
    specVersionConfirmed ? Number(effectiveSuiteVersion) : 0,
  )
  const suiteRows = useMemo<SelectionRow[]>(() => {
    const spec = versionSpecQuery.data
    if (!spec) return []
    return spec.spec.cases.flatMap((testCase) =>
      testCase.rows.map((row) => ({
        caseId: testCase.id,
        rowId: row.id,
        caseName: testCase.name,
        rowSummary: rowSummaryOf(row.values),
      })),
    )
  }, [versionSpecQuery.data])

  const parentRunsQuery = useQuery({
    queryKey: ['runs', 'finished-options'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs', { params: { query: { limit: 100, state: 'FINISHED' } } }),
      ),
  })
  const parentOptions = useMemo(
    () =>
      (parentRunsQuery.data?.items ?? []).filter(
        (run) =>
          run.system.id === effectiveSystemId &&
          run.suite.id === effectiveSuiteId &&
          String(run.suite.version) === effectiveSuiteVersion &&
          run.source.kind === 'imported',
      ),
    [parentRunsQuery.data, effectiveSystemId, effectiveSuiteId, effectiveSuiteVersion],
  )
  const parentOptionsIncomplete =
    parentRunsQuery.data !== undefined &&
    parentRunsQuery.data.total > parentRunsQuery.data.items.length
  const parentResolution = resolveOptionSelection({
    selectedId: parentRunId,
    items: parentOptions,
    total: parentOptionsIncomplete ? parentOptions.length + 1 : parentOptions.length,
    pending: parentRunsQuery.isPending,
    allowDefault: false,
  })
  const effectiveParentId = parentResolution.value
  const effectiveParent = parentResolution.item

  const failedTrialsQuery = useQuery({
    queryKey: [
      'run-check',
      'failed-trials',
      effectiveParentId,
      effectiveSuiteId,
      effectiveSuiteVersion,
    ],
    queryFn: async ({ signal }) => {
      const data = await collectFailedPairs(
        async (offset, limit) => {
          const page = await unwrap(
            await api.GET('/api/v1/runs/{run_id}/trials', {
              params: {
                path: { run_id: effectiveParentId },
                query: { offset, limit, verdict: 'FAIL' },
              },
              signal,
            }),
          )
          return page
        },
        { limit: 100, signal },
      )
      return data
    },
    enabled: selectionKind === 'failed' && effectiveParentId !== '',
    retry: false,
  })

  const scope = summarizeRunScope({
    rows: suiteRows,
    selectionKind,
    selectionKeys,
    failedPairs: failedTrialsQuery.data,
    repeats,
  })
  const targetSummary = summarizeRunTarget({ mode: 'imported' })
  const targetSummaryText =
    '导入评测不访问被测对象；观测记录由服务端按测试集标准判定。'
  const targetKey = JSON.stringify([
    effectiveSystemId,
    effectiveBuildId,
    effectiveSuiteId,
    effectiveSuiteVersion,
  ])
  useLayoutEffect(() => {
    currentTargetKeyRef.current = targetKey
  }, [targetKey])
  const sourceLabel = sourceLabelByTarget[targetKey] ?? ''
  const validRepeats = scope.repeatsNumber
  const tooManyTrials = scope.tooManyTrials
  const evidencePlan =
    specVersionConfirmed && versionSpecQuery.data
      ? buildEvidenceTablePlan({
          spec: versionSpecQuery.data.spec,
          pairs: scope.pairs,
          // 超上限时只检查能否用表格，不构造全部计划行，避免渲染上万个输入项。
          repeats: tooManyTrials ? 0 : validRepeats,
        })
      : null
  const tableAvailable = evidencePlan?.tableAvailable ?? false
  const explicitlyExternal =
    versionSpecQuery.data?.spec.execution_binding === 'external_sources'
  const draftRows = draftRowsByTarget[targetKey] ?? {}
  const jsonText = jsonTextByTarget[targetKey] ?? ''
  const jsonDirty = jsonDirtyByTarget[targetKey] ?? false
  const mode: ImportMode = tableAvailable
    ? (modeByTarget[targetKey] ??
      (explicitlyExternal && jsonText.trim() === '' && !jsonDirty ? 'table' : 'json'))
    : 'json'
  const tableRows: ObservationDraftRow[] =
    evidencePlan && validRepeats > 0 && !tooManyTrials
      ? evidencePlan.rows.map(
          (planRow) =>
            draftRows[`${planRow.caseId}/${planRow.rowId}/${planRow.rep}`] ??
            newObservationDraftRow(planRow),
        )
      : []
  const tableConversion =
    evidencePlan && !tooManyTrials
      ? convertEvidenceDraft({ plan: evidencePlan, rows: tableRows })
      : null

  const rawReadinessIssues = runReadinessIssues({
    mode: targetSummary.mode,
    system: { status: systemResolution.status, systemId: effectiveSystemId },
    build: { status: buildResolution.status, systemId: effectiveSystemId },
    suite: { status: suiteResolution.status },
    suiteVersion: { status: suiteVersionResolution.status, suiteId: effectiveSuiteId },
    target: targetSummary,
  })
  const readinessIssues =
    finding && buildPrompt
      ? rawReadinessIssues.filter((issue) => issue.field !== 'build')
      : rawReadinessIssues
  const systemLabel = effectiveSystem
    ? `${effectiveSystem.name}（${effectiveSystem.id}）`
    : effectiveSystemId || '未选择'
  const buildLabel = effectiveBuild
    ? `${effectiveBuild.build}（${effectiveBuild.id}）`
    : effectiveBuildId || '未选择'
  const suiteVersionLabel = effectiveSuiteVersion
    ? `${effectiveSuiteId ? `${effectiveSuiteId} ` : ''}v${effectiveSuiteVersion}${effectiveSuite?.name ? `（${effectiveSuite.name}）` : ''}`
    : '未选择'
  const scopeText =
    selectionKind === 'failed'
      ? `${scope.scopeLabel}（${scope.rowCount} 条）`
      : selectionKind === 'selected'
        ? `${scope.scopeLabel}（局部范围${scope.allRowsSelected ? '，即使全选也属于局部' : ''}）`
        : scope.scopeLabel
  const failedScopePending = selectionKind === 'failed' && failedTrialsQuery.isPending
  const failedScopeUnavailable = selectionKind === 'failed' && failedTrialsQuery.isError
  const specLoading =
    (specVersionConfirmed || suiteVersionResolution.status === 'pending') &&
    versionSpecQuery.isPending
  const specUnavailable = specVersionConfirmed && versionSpecQuery.isError
  const selectedSampleText =
    scope.pairs.length === 0
      ? '未定位到可用样例'
      : scope.pairs
          .map((pair) => {
            const row = suiteRows.find(
              (item) => item.caseId === pair.case_id && item.rowId === pair.row_id,
            )
            return row
              ? `${row.caseName}（${pair.case_id}/${pair.row_id}）`
              : `${pair.case_id}/${pair.row_id}`
          })
          .join('、')
  const entrySummaryText =
    '导入评测（只读取平台内登记的被测对象与版本信息，不访问被测对象）'
  const partialSuffix =
    selectionKind === 'selected' ? '（指定样例属于局部范围，不能代替全量测试）' : ''
  const writeSummaryText = finding
    ? `提交后只写入本次导入运行与观测记录，并尝试关联原测试问题；不调用被测对象，不修改测试集版本或历史报告。本次仅计划 ${scope.plannedCount} 次${partialSuffix}。`
    : `提交后只写入本次导入运行与观测记录；不调用被测对象，不自动关联测试问题，不修改测试集版本或历史报告。本次仅计划 ${scope.plannedCount} 次${partialSuffix}。`

  function clearFieldError(field: ImportField) {
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev
      const next = { ...prev }
      delete next[field]
      return next
    })
  }

  function toggleSelection(key: string) {
    setIgnoreInvalidSelection(true)
    setSelectionKeys((prev) => {
      const validKeys = new Set(suiteRows.map((row) => `${row.caseId}/${row.rowId}`))
      const valid = prev.filter((item) => validKeys.has(item))
      return valid.includes(key)
        ? valid.filter((item) => item !== key)
        : [...valid, key]
    })
    clearFieldError('selection')
  }

  function clearTableState() {
    setModeNotice(null)
    setTableServerError(null)
    setShowTableIssues(false)
    setPreviewOpen(false)
    setObservationImportOpen(false)
  }

  function applyDraftRows(rows: Record<string, ObservationDraftRow>) {
    setDraftRowsByTarget((prev) => ({
      ...prev,
      [targetKey]: { ...(prev[targetKey] ?? {}), ...rows },
    }))
    clearFieldError('observations')
    setTableServerError(null)
    setFormError(null)
    setShowTableIssues(false)
    setPreviewOpen(false)
  }

  function updateDraftRow(row: ObservationDraftRow) {
    const key = observationDraftKey(row)
    setDraftRowsByTarget((prev) => ({
      ...prev,
      [targetKey]: { ...(prev[targetKey] ?? {}), [key]: row },
    }))
    clearFieldError('observations')
    setTableServerError(null)
    setFormError(null)
  }

  function switchMode(next: ImportMode) {
    if (next === mode) return
    clearTableState()
    if (!evidencePlan || !tableAvailable) {
      setModeByTarget((prev) => ({ ...prev, [targetKey]: 'json' }))
      return
    }
    if (next === 'json') {
      if (tableConversion) {
        if (tableConversion.issues.length > 0) {
          setShowTableIssues(true)
          setModeNotice(
            `表格中有 ${tableConversion.issues.length} 项需要在提交前修正，转为 JSON 会丢失未通过校验的输入；已保留当前表格内容，请先修正或继续使用表格。`,
          )
          return
        }
        const hasUnsetEdits = Object.values(draftRowsByTarget[targetKey] ?? {}).some(
          (row) => draftHasUnsetEdits(row, evidencePlan),
        )
        setJsonTextByTarget((prev) => ({
          ...prev,
          [targetKey]: JSON.stringify(tableConversion.observations, null, 2),
        }))
        setJsonDirtyByTarget((prev) => ({ ...prev, [targetKey]: false }))
        if (hasUnsetEdits) {
          setModeNotice(
            '有未采集样例只修改了证据对象或来源编号，这些草稿仅保留在表格中，不会写入当前 JSON；切回表格可继续编辑。',
          )
        }
      }
      setModeByTarget((prev) => ({ ...prev, [targetKey]: 'json' }))
      return
    }
    const text = jsonText.trim()
    if (text === '' || !jsonDirty) {
      setModeByTarget((prev) => ({ ...prev, [targetKey]: 'table' }))
      return
    }
    const decoded = decodeEvidenceRows({ text, plan: evidencePlan })
    if (!decoded.ok) {
      setModeNotice(
        `当前 JSON 无法无损转入观测表格：${decoded.reason}。已保留原 JSON，请继续在 JSON 中编辑。`,
      )
      return
    }
    const decodedKeys = new Set(decoded.rows.map((row) => observationDraftKey(row)))
    const inScopeKeys = new Set(tableRows.map((row) => observationDraftKey(row)))
    const nextRows: Record<string, ObservationDraftRow> = {}
    for (const [key, row] of Object.entries(draftRowsByTarget[targetKey] ?? {})) {
      if (decodedKeys.has(key)) continue
      if (
        !inScopeKeys.has(key) ||
        Object.values(row.sources).every((source) => source.status === 'unset')
      ) {
        nextRows[key] = row
      }
    }
    for (const row of decoded.rows) nextRows[observationDraftKey(row)] = row
    setDraftRowsByTarget((prev) => ({ ...prev, [targetKey]: nextRows }))
    setJsonDirtyByTarget((prev) => ({ ...prev, [targetKey]: false }))
    setModeByTarget((prev) => ({ ...prev, [targetKey]: 'table' }))
  }

  const createImport = useMutation({
    mutationFn: async ({
      body,
      key,
      findingId,
    }: {
      body: ImportRunRequest
      key: string
      targetKey: string
      findingId?: string
    }) => {
      const run = await unwrap(
        await api.POST('/api/v1/runs/import', {
          params: { header: { 'Idempotency-Key': key } },
          body,
        }),
      )
      if (!findingId) return { run, associateError: null as unknown }
      try {
        await ensureRetestAssociation(findingId, run.id)
        return { run, associateError: null as unknown }
      } catch (error) {
        rememberAssociationFailure(findingId, run.id, error)
        return { run, associateError: error }
      }
    },
    onSuccess: ({ run, associateError }, { targetKey: submittedTargetKey }) => {
      delete pendingKeysRef.current[submittedTargetKey]
      void queryClient.invalidateQueries({ queryKey: ['runs'] })
      if (activeFindingId) {
        void queryClient.invalidateQueries({ queryKey: ['findings'] })
      }
      if (associateError && activeFindingId) {
        void navigate({
          to: '/runs/$runId',
          params: { runId: run.id },
          search: { associateFailed: true, findingId: activeFindingId },
        })
        return
      }
      void navigate({ to: '/runs/$runId', params: { runId: run.id }, search: {} })
    },
    onError: (error, variables) => {
      if (currentTargetKeyRef.current !== variables.targetKey) return
      if (isApiError(error) && error.field) {
        if (mode === 'table' && tableAvailable && error.field.startsWith('observations')) {
          const located = locateServerObservationError(
            error.field,
            error.message,
            tableConversion?.observations ?? [],
          )
          if (located) {
            setTableServerError(located)
            setFormError(null)
            return
          }
          setTableServerError(formatApiError(error))
          setFormError(null)
          return
        }
        const mapped = mapServerField(error.field)
        if (mapped) {
          setFieldErrors({ [mapped]: error.message })
          setFormError(null)
          document.getElementById(FIELD_IDS[mapped])?.focus()
          return
        }
      }
      setFieldErrors({})
      setFormError(formatApiError(error))
    },
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    const errors: Partial<Record<ImportField, string>> = {}
    const blocking = (field: (typeof readinessIssues)[number]['field']) =>
      readinessIssues.find((issue) => issue.field === field && issue.blocking)
    const systemIssue = blocking('system')
    if (systemIssue) errors.systemId = systemIssue.message
    else if (!effectiveSystemId) errors.systemId = '请选择被测对象'
    const buildIssue = blocking('build')
    const buildReadiness = readinessIssues.find((issue) => issue.field === 'build')
    if (buildPrompt) errors.buildId = buildPrompt
    else if (!effectiveBuildId) {
      errors.buildId = buildIssue?.message ?? buildReadiness?.message ?? '请选择被测版本'
    } else if (
      buildIssue ||
      (buildResolution.status !== 'valid' && buildResolution.status !== 'defaulted')
    ) {
      errors.buildId =
        buildIssue?.message ??
        buildReadiness?.message ??
        (buildResolution.status === 'pending'
          ? '正在加载被测版本…'
          : '请选择有效的被测版本')
    }
    const suiteIssue = blocking('suite')
    if (suiteIssue) errors.suiteId = suiteIssue.message
    else if (!effectiveSuiteId) errors.suiteId = '请选择测试集'
    const versionIssue = blocking('suiteVersion')
    if (versionIssue) errors.suiteVersion = versionIssue.message
    else if (!effectiveSuiteVersion) errors.suiteVersion = '请选择测试集版本'
    else if (specLoading) errors.suiteVersion = '正在加载测试集定义…'
    else if (specUnavailable) errors.suiteVersion = '读取测试集定义失败，请重查后再提交'
    if (invalidSelection) {
      errors.selection = '链接中的样例参数无效或无法定位，请重新选择样例，或明确改选全量测试'
    }
    const repeatsNumber = Number(repeats)
    if (!Number.isInteger(repeatsNumber) || repeatsNumber < 1 || repeatsNumber > 10) {
      errors.repeats = '重复次数必须是 1 到 10 之间的整数'
    } else if (scope.tooManyTrials) {
      errors.repeats = '选中样例数乘以重复次数不能超过 1000，请缩小范围'
    }
    if (selectionKind === 'selected' && scope.pairs.length === 0) {
      errors.selection = scope.staleKeys.length
        ? '预填的样例引用已失效，请重新选择样例'
        : '请至少选择一个样例'
    }
    if (selectionKind === 'failed') {
      if (!effectiveParentId) {
        errors.parentId =
          parentResolution.status === 'invalid'
            ? '所选原运行已失效，请重新选择'
            : parentResolution.status === 'pending'
              ? '正在加载原运行列表…'
              : '请选择原运行'
      } else if (failedTrialsQuery.isPending) {
        errors.selection = '正在读取原运行失败样例…'
      } else if (failedTrialsQuery.isError) {
        errors.selection = '读取原运行失败样例失败，请重查后再提交'
      } else if (scope.rowCount === 0) {
        errors.selection = '原运行没有失败样例可供复测'
      } else if (
        effectiveParent &&
        Number.isInteger(repeatsNumber) &&
        repeatsNumber !== effectiveParent.repeats
      ) {
        errors.repeats = `复测失败样例需沿用原运行重复次数（${effectiveParent.repeats} 次）`
      }
    }
    if (!sourceLabel.trim()) {
      errors.sourceLabel = '请填写来源标识'
    }
    let parsedObservations: Observation[] | undefined
    let tableHasIssues = false
    if (mode === 'table' && tableAvailable) {
      if (!tableConversion || tableConversion.issues.length > 0) {
        tableHasIssues = true
      } else if (tableConversion.observations.length === 0) {
        errors.observations = '观测记录必须是非空数组'
      } else {
        parsedObservations = tableConversion.observations as Observation[]
      }
    } else {
      const trimmedObs = jsonText.trim()
      if (!trimmedObs) {
        errors.observations = '请填写观测记录 JSON 数组'
      } else {
        try {
          const parsed: unknown = JSON.parse(trimmedObs)
          if (!Array.isArray(parsed) || parsed.length === 0) {
            errors.observations = '观测记录必须是非空 JSON 数组'
          } else {
            const scoped = filterObservationsToPlan(parsed, scope.pairs, repeatsNumber)
            if (scoped.length === 0) {
              errors.observations = '当前选择范围内没有可提交的观测记录'
            } else {
              parsedObservations = scoped as Observation[]
            }
          }
        } catch (error) {
          errors.observations = `观测记录不是合法 JSON：${
            error instanceof Error ? error.message : String(error)
          }`
        }
      }
    }
    if (tableHasIssues) setShowTableIssues(true)
    const firstField = (Object.keys(errors) as ImportField[])[0]
    if (firstField) {
      setFieldErrors(errors)
      document.getElementById(FIELD_IDS[firstField])?.focus()
      return
    }
    if (tableHasIssues) {
      setFieldErrors({})
      setTableServerError(null)
      document.getElementById(FIELD_IDS.observations)?.focus()
      return
    }
    let selection: RunSelection
    if (selectionKind === 'selected') {
      selection = {
        kind: 'selected',
        pairs: [...scope.pairs].sort((a, b) =>
          a.case_id === b.case_id
            ? a.row_id.localeCompare(b.row_id)
            : a.case_id.localeCompare(b.case_id),
        ),
      }
    } else if (selectionKind === 'failed') {
      selection = { kind: 'failed', parent_run_id: effectiveParentId }
    } else {
      selection = { kind: 'all' }
    }
    const body: ImportRunRequest = {
      system_id: effectiveSystemId,
      build_id: effectiveBuildId,
      suite: { id: effectiveSuiteId, version: Number(effectiveSuiteVersion) },
      repeats: repeatsNumber,
      selection,
      source_label: sourceLabel.trim(),
      observations: parsedObservations ?? [],
    }
    const deviceValue = device.trim()
    if (deviceValue) body.device = deviceValue
    const seedText = dataSeed.trim()
    if (seedText) {
      body.data_seed =
        (finding ? seedNumeric : /^-?\d+$/.test(seedText)) && /^-?\d+$/.test(seedText)
          ? Number(seedText)
          : seedText
    }
    const bodyJson = JSON.stringify(body)
    const pending = pendingKeysRef.current[targetKey]
    if (!pending || pending.body !== bodyJson) {
      pendingKeysRef.current[targetKey] = { body: bodyJson, key: newIdempotencyKey() }
    }
    createImport.mutate({
      body,
      key: pendingKeysRef.current[targetKey].key,
      targetKey,
      findingId: activeFindingId ?? undefined,
    })
  }

  if (uiTargetKey !== targetKey) {
    setUiTargetKey(targetKey)
    setModeNotice(null)
    setPreviewOpen(false)
    setObservationImportOpen(false)
    setShowTableIssues(false)
    setTableServerError(null)
    setFieldErrors({})
    setFormError(null)
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="导入评测"
        description="提交外部观测记录与来源标识，同步完成判定、结果汇总与单次报告。"
        actions={
          <Button variant="outline" asChild>
            <Link to="/runs">返回运行列表</Link>
          </Button>
        }
      />

      {finding && (
        <Alert>
          <AlertTitle>从测试问题预填复测条件</AlertTitle>
          <AlertDescription>
            来源测试问题：{finding.title}（原运行{' '}
            <RunLink runId={finding.origin.run_id} short />
            ）。 已保留被测对象、测试集版本、目标样例、执行方式、重复次数与可比执行条件；请提交新的真实交付观测记录，导入成功后自动关联到该测试问题。
            <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
              <span>原被测版本 {originalBuildLabel(finding)}</span>
              <span>设备 {device.trim() || '未设置'}</span>
              <span>数据种子 {dataSeed.trim() || '未设置'}</span>
              {verifiedFixIds.length === 1 && (
                <span>
                  局部复测已验证修复版本{' '}
                  {builds.find((item) => item.id === verifiedFixIds[0])?.build ?? verifiedFixIds[0]}，
                  全量复测优先带入
                </span>
              )}
              {verifiedFixIds.length > 1 && (
                <span>存在多个已验证修复版本，请明确选择</span>
              )}
            </div>
          </AlertDescription>
        </Alert>
      )}

      {!finding && search.selectionKind === 'selected' && search.caseId && search.rowId && (
        <Alert>
          <AlertTitle>单条导入预填（局部范围）</AlertTitle>
          <AlertDescription>
            已预填测试集 <span className="font-mono">{search.suiteId}</span> v
            {search.suiteVersion} 的用例 <span className="font-mono">{search.caseId}</span>、样例{' '}
            <span className="font-mono">{search.rowId}</span>，初始为指定样例、重复{' '}
            {search.repeats ?? 1} 次。打开链接、刷新或返回都不会自动执行；请选择被测对象、被测版本并填写已有观测记录后显式提交。
            提交后仅导入这一条，属于局部范围，不能代替全量测试。单条导入不调用被测对象，也不会自动关联测试问题。
          </AlertDescription>
        </Alert>
      )}
      {!finding && invalidSelection && (
        <ErrorAlert>
          链接中的样例参数无效或无法定位，已阻止按全量提交。请重新选择样例，或明确改选全量测试。
        </ErrorAlert>
      )}
      {invalidSuite && !effectiveSuiteId && (
        <ErrorAlert>链接中的测试集或测试集版本无效，请重新选择。</ErrorAlert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>新建导入评测</CardTitle>
          <CardDescription>
            导入评测不需要 Worker；观测记录列表中的每条记录对应一次计划中的样例测试。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-5">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={fieldErrors.systemId ? true : undefined}>
                <FieldLabel htmlFor="import-system">被测对象</FieldLabel>
                <NativeSelect
                  id="import-system"
                  className="w-full"
                  value={effectiveSystemId}
                  disabled={systemIds.length === 0}
                  aria-invalid={fieldErrors.systemId ? true : undefined}
                  onChange={(event) => {
                    setSystemId(event.target.value)
                    setBuildId('')
                    setParentRunId('')
                    clearFieldError('systemId')
                  }}
                >
                  {effectiveSystemId === '' && (
                    <NativeSelectOption value="" disabled>
                      {systemResolution.status === 'error'
                        ? '加载失败'
                        : systemResolution.status === 'invalid'
                          ? `已失效：${systemId}，请重新选择`
                          : systemResolution.status === 'pending'
                            ? '加载中…'
                            : '暂无被测对象'}
                    </NativeSelectOption>
                  )}
                  {systemResolution.status === 'error' &&
                    systemId &&
                    !systemItems.some((item) => item.id === systemId) && (
                      <NativeSelectOption value={systemId}>
                        {systemId}（加载失败，保留原选择）
                      </NativeSelectOption>
                    )}
                  {systemResolution.status === 'incomplete' && (
                    <NativeSelectOption value={systemId}>
                      {systemId}（未在已加载选项中）
                    </NativeSelectOption>
                  )}
                  {systemResolution.status === 'pending' &&
                    systemId &&
                    !systemItems.some((item) => item.id === systemId) && (
                      <NativeSelectOption value={systemId}>
                        {systemId}（加载中…）
                      </NativeSelectOption>
                    )}
                  {systemItems.map((item) => (
                    <NativeSelectOption key={item.id} value={item.id}>
                      {item.name}（{item.id}）
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldError>{fieldErrors.systemId}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.buildId ? true : undefined}>
                <FieldLabel htmlFor="import-build">被测版本</FieldLabel>
                <NativeSelect
                  id="import-build"
                  className="w-full"
                  value={effectiveBuildId}
                  disabled={builds.length === 0}
                  aria-invalid={fieldErrors.buildId ? true : undefined}
                  onChange={(event) => {
                    setBuildId(event.target.value)
                    clearFieldError('buildId')
                  }}
                >
                  {effectiveBuildId === '' && (
                    <NativeSelectOption value="" disabled>
                      {buildPrompt
                        ? '请选择被测版本'
                        : buildResolution.status === 'error'
                          ? '加载失败'
                          : buildResolution.status === 'invalid'
                            ? `已失效：${buildId}，请重新选择`
                            : buildsQuery.isPending && effectiveSystemId
                              ? '加载中…'
                              : '暂无被测版本'}
                    </NativeSelectOption>
                  )}
                  {buildResolution.status === 'error' &&
                    buildId &&
                    !builds.some((item) => item.id === buildId) && (
                      <NativeSelectOption value={buildId}>
                        {buildId}（加载失败，保留原选择）
                      </NativeSelectOption>
                    )}
                  {buildResolution.status === 'incomplete' && (
                    <NativeSelectOption value={buildId}>
                      {buildId}（未在已加载选项中）
                    </NativeSelectOption>
                  )}
                  {buildResolution.status === 'pending' &&
                    buildId &&
                    !builds.some((item) => item.id === buildId) && (
                      <NativeSelectOption value={buildId}>
                        {buildId}（加载中…）
                      </NativeSelectOption>
                    )}
                  {builds.map((item) => (
                    <NativeSelectOption key={item.id} value={item.id}>
                      {buildOptionText(item, finding, verifiedFixIds)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {finding && (
                  <FieldDescription>
                    原被测版本 {originalBuildLabel(finding)}。
                    {verifiedFixIds.length === 1
                      ? ` 局部复测已验证修复版本 ${
                          builds.find((item) => item.id === verifiedFixIds[0])?.build ??
                          verifiedFixIds[0]
                        }，全量复测将优先带入该版本。`
                      : ''}
                  </FieldDescription>
                )}
                <FieldError>{fieldErrors.buildId ?? buildPrompt}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.suiteId ? true : undefined}>
                <FieldLabel htmlFor="import-suite">测试集</FieldLabel>
                <NativeSelect
                  id="import-suite"
                  className="w-full"
                  value={effectiveSuiteId}
                  disabled={suiteIds.length === 0}
                  aria-invalid={fieldErrors.suiteId ? true : undefined}
                  onChange={(event) => {
                    setIgnoreInvalidSuite(true)
                    setIgnoreInvalidSelection(true)
                    setSuiteId(event.target.value)
                    setSuiteVersion('')
                    setSelectionKeys([])
                    setParentRunId('')
                    clearTableState()
                    clearFieldError('suiteId')
                  }}
                >
                  {suiteResolution.status === 'error' &&
                    suiteId &&
                    !(suites.data?.items ?? []).some((item) => item.id === suiteId) && (
                      <NativeSelectOption value={suiteId}>
                        {suiteId}（加载失败，保留原选择）
                      </NativeSelectOption>
                    )}
                  {suiteResolution.status === 'incomplete' && (
                    <NativeSelectOption value={suiteId}>
                      {suiteId}（未在已加载选项中）
                    </NativeSelectOption>
                  )}
                  {suiteResolution.status === 'pending' &&
                    suiteId &&
                    !(suites.data?.items ?? []).some((item) => item.id === suiteId) && (
                      <NativeSelectOption value={suiteId}>
                        {suiteId}（加载中…）
                      </NativeSelectOption>
                    )}
                  {!effectiveSuiteId && (
                    <NativeSelectOption value="" disabled>
                      {suiteResolution.status === 'error'
                        ? '加载失败'
                        : suiteResolution.status === 'invalid'
                          ? `已失效：${suiteId}，请重新选择`
                          : suites.isPending
                            ? '加载中…'
                            : suiteIds.length
                              ? '请选择测试集'
                              : '暂无测试集'}
                    </NativeSelectOption>
                  )}
                  {suites.data?.items.map((suite) => (
                    <NativeSelectOption key={suite.id} value={suite.id}>
                      {suite.name}（{suite.id}）
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldError>{fieldErrors.suiteId}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.suiteVersion ? true : undefined}>
                <FieldLabel htmlFor="import-suite-version">测试集版本</FieldLabel>
                <NativeSelect
                  id="import-suite-version"
                  className="w-full"
                  value={effectiveSuiteVersion}
                  disabled={suiteVersions.length === 0}
                  aria-invalid={fieldErrors.suiteVersion ? true : undefined}
                  onChange={(event) => {
                    setIgnoreInvalidSuite(true)
                    setIgnoreInvalidSelection(true)
                    setSuiteVersion(event.target.value)
                    setSelectionKeys([])
                    setParentRunId('')
                    clearTableState()
                    clearFieldError('suiteVersion')
                  }}
                >
                  {!effectiveSuiteVersion && (
                    <NativeSelectOption value="" disabled>
                      {suiteVersionResolution.status === 'error'
                        ? '加载失败'
                        : suiteVersionResolution.status === 'invalid'
                          ? `已失效：v${suiteVersion}，请重新选择`
                          : suiteDetailQuery.isPending && effectiveSuiteId
                            ? '加载中…'
                            : '暂无版本'}
                    </NativeSelectOption>
                  )}
                  {suiteVersionResolution.status === 'error' &&
                    suiteVersion &&
                    !suiteVersionItems.some((item) => item.id === suiteVersion) && (
                      <NativeSelectOption value={suiteVersion}>
                        v{suiteVersion}（加载失败，保留原选择）
                      </NativeSelectOption>
                    )}
                  {suiteVersionResolution.status === 'incomplete' && (
                    <NativeSelectOption value={suiteVersion}>
                      v{suiteVersion}（未在已加载选项中）
                    </NativeSelectOption>
                  )}
                  {suiteVersionResolution.status === 'pending' &&
                    suiteVersion &&
                    !suiteVersionItems.some((item) => item.id === suiteVersion) && (
                      <NativeSelectOption value={suiteVersion}>
                        v{suiteVersion}（加载中…）
                      </NativeSelectOption>
                    )}
                  {suiteVersions.map((version) => (
                    <NativeSelectOption key={version.version} value={String(version.version)}>
                      {`v${version.version} · ${version.name}${version.version === suiteDetailQuery.data?.latest_version ? '（最新）' : ''}`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldError>{fieldErrors.suiteVersion}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.repeats ? true : undefined}>
                <FieldLabel htmlFor="import-repeats">重复次数（1-10）</FieldLabel>
                <Input
                  id="import-repeats"
                  type="number"
                  min={1}
                  max={10}
                  step={1}
                  value={repeats}
                  aria-invalid={fieldErrors.repeats ? true : undefined}
                  onChange={(event) => {
                    setRepeats(event.target.value)
                    clearFieldError('repeats')
                  }}
                />
                <FieldError>{fieldErrors.repeats}</FieldError>
              </Field>
              <Field>
                <FieldLabel htmlFor="import-device">设备（可选）</FieldLabel>
                <Input
                  id="import-device"
                  value={device}
                  onChange={(event) => setDevice(event.target.value)}
                  placeholder="例如：desktop"
                  autoComplete="off"
                />
                <FieldDescription>
                  {finding
                    ? '沿用原问题的原运行设备条件；留空表示原运行未设置设备。'
                    : '记录本次导入评测使用的设备条件。'}
                </FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="import-data-seed">数据种子（可选）</FieldLabel>
                <Input
                  id="import-data-seed"
                  value={dataSeed}
                  onChange={(event) => setDataSeed(event.target.value)}
                  placeholder="例如：seed-a"
                  autoComplete="off"
                />
                <FieldDescription>
                  {finding
                    ? '沿用原问题的原运行数据种子；留空表示原运行未设置种子。'
                    : '记录本次导入评测使用的数据种子。'}
                </FieldDescription>
              </Field>
              <Field data-invalid={fieldErrors.sourceLabel ? true : undefined}>
                <FieldLabel htmlFor="import-source-label">来源标识</FieldLabel>
                <Input
                  id="import-source-label"
                  value={sourceLabel}
                  aria-invalid={fieldErrors.sourceLabel ? true : undefined}
                  onChange={(event) => {
                    const value = event.target.value
                    setSourceLabelByTarget((prev) => ({ ...prev, [targetKey]: value }))
                    clearFieldError('sourceLabel')
                  }}
                  placeholder="例如：ci-import-2026-12-18"
                  autoComplete="off"
                />
                <FieldDescription>只标记这批观测记录的来源批次。</FieldDescription>
                <FieldError>{fieldErrors.sourceLabel}</FieldError>
              </Field>
            </FieldGroup>

            <Field data-invalid={fieldErrors.selection || fieldErrors.parentId ? true : undefined}>
              <FieldLabel>选择范围</FieldLabel>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={selectionKind}
                onValueChange={(value) => {
                  if (!value) return
                  const next = value as SelectionKind
                  setIgnoreInvalidSelection(true)
                  setSelectionKind(next)
                  clearTableState()
                  clearFieldError('selection')
                  clearFieldError('parentId')
                  if (next !== 'failed') setParentRunId('')
                  if (next !== 'selected') setSelectionKeys([])
                }}
                aria-label="选择范围"
              >
                <ToggleGroupItem value="all">全量测试</ToggleGroupItem>
                <ToggleGroupItem value="selected">指定样例</ToggleGroupItem>
                <ToggleGroupItem value="failed">复测失败样例</ToggleGroupItem>
              </ToggleGroup>
              <FieldError>{fieldErrors.selection ?? fieldErrors.parentId}</FieldError>
            </Field>

            {selectionKind === 'selected' && (
              <Field data-invalid={fieldErrors.selection ? true : undefined}>
                <FieldLabel htmlFor="import-selection">选择样例（必选）</FieldLabel>
                <div
                  id="import-selection"
                  tabIndex={-1}
                  className="max-h-56 overflow-auto rounded-lg border p-2"
                >
                  {specLoading ? (
                    <p className="px-2 py-1.5 text-sm text-muted-foreground">正在加载测试集定义…</p>
                  ) : specUnavailable ? (
                    <ErrorAlert>{formatApiError(versionSpecQuery.error)}</ErrorAlert>
                  ) : !specVersionConfirmed ? (
                    <EmptyState title="请先选择有效的测试集版本" compact />
                  ) : suiteRows.length === 0 ? (
                    <EmptyState title="该测试集版本没有可选样例" compact />
                  ) : (
                    <>
                      <p className="px-2 pb-1 text-xs text-muted-foreground">
                        已选 {scope.pairs.length} 个样例
                      </p>
                      {suiteRows.map((row, index) => {
                        const key = `${row.caseId}/${row.rowId}`
                        return (
                          <label
                            key={key}
                            htmlFor={`import-selection-${index}`}
                            className="flex items-start gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
                          >
                            <Checkbox
                              id={`import-selection-${index}`}
                              className="mt-0.5"
                              checked={selectionKeys.includes(key)}
                              onCheckedChange={() => toggleSelection(key)}
                            />
                            <span className="min-w-0 flex-1">
                              <span className="flex flex-wrap items-baseline gap-x-1.5">
                                <span className="font-medium">{row.caseName}</span>
                                <span className="font-mono text-xs text-muted-foreground">
                                  {row.rowId}
                                </span>
                              </span>
                              {row.rowSummary && (
                                <span className="block truncate text-xs text-muted-foreground">
                                  {row.rowSummary}
                                </span>
                              )}
                            </span>
                          </label>
                        )
                      })}
                    </>
                  )}
                </div>
                {scope.staleKeys.length > 0 && (
                  <ErrorAlert>
                    预填的样例引用已失效：{scope.staleKeys.join('、')}。请重新选择样例。
                  </ErrorAlert>
                )}
                <FieldError>{fieldErrors.selection}</FieldError>
              </Field>
            )}

            {selectionKind === 'failed' && (
              <Field
                data-invalid={fieldErrors.parentId || fieldErrors.selection ? true : undefined}
              >
                <FieldLabel htmlFor="import-parent">原运行（必选）</FieldLabel>
                <NativeSelect
                  id="import-parent"
                  className="w-full"
                  value={effectiveParentId}
                  aria-invalid={fieldErrors.parentId ? true : undefined}
                  onChange={(event) => {
                    setParentRunId(event.target.value)
                    clearFieldError('parentId')
                    clearFieldError('selection')
                    const parent = parentOptions.find((run) => run.id === event.target.value)
                    if (parent) {
                      setRepeats(String(parent.repeats))
                      clearFieldError('repeats')
                    }
                  }}
                >
                  <NativeSelectOption value="">
                    {parentResolution.status === 'invalid'
                      ? `已失效：${parentRunId}，请重新选择`
                      : '请选择原运行'}
                  </NativeSelectOption>
                  {parentResolution.status === 'incomplete' && (
                    <NativeSelectOption value={parentRunId}>
                      {shortId(parentRunId)}（未在已加载选项中）
                    </NativeSelectOption>
                  )}
                  {parentResolution.status === 'pending' &&
                    parentRunId &&
                    !parentOptions.some((item) => item.id === parentRunId) && (
                      <NativeSelectOption value={parentRunId}>
                        {shortId(parentRunId)}（加载中…）
                      </NativeSelectOption>
                    )}
                  {parentOptions.map((run) => (
                    <NativeSelectOption key={run.id} value={run.id}>
                      {`${shortId(run.id)} · ${run.source.kind === 'imported' ? run.source.source_label : ''} · ${formatMs(run.created_ms)}`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription>
                  仅列出同被测对象、同测试集版本且已完成的导入评测运行；复测失败样例会沿用原运行重复次数。
                </FieldDescription>
                {parentOptionsIncomplete && (
                  <FieldDescription>
                    原运行列表尚未加载完整（共 {parentRunsQuery.data?.total ?? 0} 条）；当前保留已选编号，不会自动切换。
                  </FieldDescription>
                )}
                {effectiveParentId && failedTrialsQuery.isPending && (
                  <LoadingState label="读取原运行失败样例…" />
                )}
                {effectiveParentId && failedTrialsQuery.isError && (
                  <ErrorAlert
                    action={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void failedTrialsQuery.refetch()}
                      >
                        重查
                      </Button>
                    }
                  >
                    读取原运行失败样例失败：{formatApiError(failedTrialsQuery.error)}。输入已保留。
                  </ErrorAlert>
                )}
                <FieldError>{fieldErrors.parentId ?? fieldErrors.selection}</FieldError>
              </Field>
            )}

            <section className="flex flex-col gap-3">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <h3 className="text-sm font-medium">观测记录（必选）</h3>
                  <p className="text-xs text-muted-foreground">
                    {tooManyTrials
                      ? '计划超过 1,000 次样例测试上限，暂不能填写或导入观测。'
                      : tableAvailable
                        ? '当前所选用例声明了外部来源与字段，可按来源与重复序号填写已有观测，也可切换为 JSON 数组。'
                        : evidencePlan
                          ? `当前所选用例包含步骤事实或复杂字段，无法用表格无损表示，沿用 JSON 数组填写。${evidencePlan.reason ? ` ${evidencePlan.reason}` : ''}`
                          : '尚未读取测试集定义，暂不能生成观测表格；可沿用 JSON 数组填写。'}
                  </p>
                </div>
                {tableAvailable && !tooManyTrials && (
                  <ToggleGroup
                    type="single"
                    variant="outline"
                    size="sm"
                    value={mode}
                    onValueChange={(value) => {
                      if (!value) return
                      switchMode(value as ImportMode)
                    }}
                    aria-label="观测记录填写方式"
                  >
                    <ToggleGroupItem value="table">按样例表格填写</ToggleGroupItem>
                    <ToggleGroupItem value="json">JSON 数组</ToggleGroupItem>
                  </ToggleGroup>
                )}
              </div>
              {modeNotice && (
                <Alert>
                  <AlertDescription>{modeNotice}</AlertDescription>
                </Alert>
              )}
              {tooManyTrials ? (
                <div id={FIELD_IDS.observations} tabIndex={-1} className="flex flex-col gap-3">
                  <ErrorAlert>
                    当前计划共 {scope.plannedCount} 次样例测试，超过 1,000 次上限，请缩小范围后再填写或导入观测。
                  </ErrorAlert>
                </div>
              ) : mode === 'table' && evidencePlan && tableAvailable && tableConversion ? (
                <div id={FIELD_IDS.observations} tabIndex={-1} className="flex flex-col gap-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="text-xs text-muted-foreground">
                      可从观测表批量导入已采集的外部记录：确认后只填入下表，不会创建运行；核对后再点击“开始导入”提交，不静默覆盖已手填的行。
                    </p>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setObservationImportOpen((prev) => !prev)}
                    >
                      {observationImportOpen ? '收起批量导入' : '批量导入观测'}
                    </Button>
                  </div>
                  {observationImportOpen && (
                    <ObservationImportPanel
                      key={targetKey}
                      plan={evidencePlan}
                      rows={tableRows}
                      onApplyRows={applyDraftRows}
                      onDone={(notice) => {
                        setObservationImportOpen(false)
                        setModeNotice(
                          notice
                            ? `${notice}。已填入观测表，请核对后点击“开始导入”提交；确认填表不会创建运行。`
                            : '已填入观测表，请核对后点击“开始导入”提交；确认填表不会创建运行。',
                        )
                      }}
                      onCancel={() => setObservationImportOpen(false)}
                    />
                  )}
                  <EvidenceTable
                    plan={evidencePlan}
                    rows={tableRows}
                    onChangeRow={updateDraftRow}
                    issues={tableConversion.issues}
                    showIssues={showTableIssues}
                    preview={tableConversion}
                    previewOpen={previewOpen}
                    onPreview={() => {
                      setPreviewOpen((prev) => !prev)
                      setShowTableIssues(true)
                    }}
                  />
                  {fieldErrors.observations && <FieldError>{fieldErrors.observations}</FieldError>}
                  {tableServerError && <ErrorAlert>{tableServerError}</ErrorAlert>}
                </div>
              ) : (
                <Field data-invalid={fieldErrors.observations ? true : undefined}>
                  <FieldLabel htmlFor="import-observations">观测记录 JSON 数组（必选）</FieldLabel>
                  <FieldDescription>
                    每条观测记录填写 case_id、row_id 和 rep。外部事实用例还需填写 evidence 数组，
                    步骤用例填写 source_id 和 facts。缺少必需证据的检查项记为无法判定（UNKNOWN）。
                  </FieldDescription>
                  <Textarea
                    id="import-observations"
                    value={jsonText}
                    spellCheck={false}
                    aria-invalid={fieldErrors.observations ? true : undefined}
                    onChange={(event) => {
                      const value = event.target.value
                      setJsonTextByTarget((prev) => ({ ...prev, [targetKey]: value }))
                      setJsonDirtyByTarget((prev) => ({ ...prev, [targetKey]: true }))
                      clearFieldError('observations')
                      setTableServerError(null)
                    }}
                    placeholder={
                      '[{"case_id": "metadata", "row_id": "build", "rep": 1, "source_id": "s1", "facts": {"read": {"text": "dev"}, "inspect": {"present": true, "length": 3}}}]'
                    }
                    className="min-h-48 resize-y font-mono text-xs leading-relaxed"
                  />
                  <FieldError>{fieldErrors.observations}</FieldError>
                </Field>
              )}
            </section>

            {systems.isError && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void systems.refetch()}
                  >
                    重查被测对象
                  </Button>
                }
              >
                被测对象列表加载失败：{formatApiError(systems.error)}。输入已保留。
              </ErrorAlert>
            )}
            {suites.isError && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void suites.refetch()}
                  >
                    重查测试集列表
                  </Button>
                }
              >
                测试集列表加载失败：{formatApiError(suites.error)}。输入已保留。
              </ErrorAlert>
            )}
            {buildsQuery.isError && effectiveSystemId && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void buildsQuery.refetch()}
                  >
                    重查被测版本
                  </Button>
                }
              >
                被测版本列表加载失败：{formatApiError(buildsQuery.error)}。输入已保留。
              </ErrorAlert>
            )}
            {suiteDetailQuery.isError && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void suiteDetailQuery.refetch()}
                  >
                    重查测试集
                  </Button>
                }
              >
                测试集详情加载失败：{formatApiError(suiteDetailQuery.error)}。输入已保留。
              </ErrorAlert>
            )}
            {versionSpecQuery.isError && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void versionSpecQuery.refetch()}
                  >
                    重查测试集定义
                  </Button>
                }
              >
                测试集定义加载失败：{formatApiError(versionSpecQuery.error)}。输入已保留。
              </ErrorAlert>
            )}

            {readinessIssues.length > 0 && (
              <div className="flex flex-col gap-2">
                {readinessIssues.map((issue) => (
                  <Alert
                    key={`${issue.field}-${issue.kind}`}
                    variant={issue.blocking ? 'destructive' : 'default'}
                  >
                    <AlertTitle>
                      {issue.kind === 'incomplete' ? '选择尚未确认' : '尚未准备好'}
                    </AlertTitle>
                    <AlertDescription>
                      {issue.message}
                      {issue.href && issue.linkLabel && (
                        <>
                          {' '}
                          <a href={issue.href} className="underline underline-offset-4">
                            {issue.linkLabel}
                          </a>
                        </>
                      )}
                    </AlertDescription>
                  </Alert>
                ))}
              </div>
            )}

            <section aria-label="提交前核对" className="rounded-lg border p-4 text-sm">
              <h3 className="font-medium">提交前核对</h3>
              <dl className="mt-3 grid gap-2 sm:grid-cols-2">
                <div>
                  <dt className="text-muted-foreground">被测对象</dt>
                  <dd>{systemLabel}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">被测版本</dt>
                  <dd>{buildLabel}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">测试集版本</dt>
                  <dd>{suiteVersionLabel}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">执行方式</dt>
                  <dd>{targetSummary.modeLabel}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">目标摘要</dt>
                  <dd>{targetSummaryText}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">实际入口</dt>
                  <dd>{entrySummaryText}</dd>
                </div>
                {selectionKind === 'selected' && (
                  <div className="sm:col-span-2">
                    <dt className="text-muted-foreground">选中样例</dt>
                    <dd>{selectedSampleText}</dd>
                  </div>
                )}
                <div>
                  <dt className="text-muted-foreground">范围</dt>
                  <dd>{scopeText}</dd>
                </div>
                <div className="sm:col-span-2">
                  <dt className="text-muted-foreground">写操作</dt>
                  <dd>{writeSummaryText}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">重复次数</dt>
                  <dd>
                    {scope.repeatsNumber > 0 ? `${scope.repeatsNumber} 次` : repeats || '未填写'}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">设备</dt>
                  <dd>{device.trim() || '未设置'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">数据种子</dt>
                  <dd>{dataSeed.trim() || '未设置'}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">样例数</dt>
                  <dd>
                    {specLoading
                      ? '正在加载测试集定义…'
                      : specUnavailable
                        ? '无法读取测试集定义'
                        : failedScopePending
                          ? '正在读取原运行失败样例…'
                          : failedScopeUnavailable
                            ? '待重查后确定'
                            : `${scope.rowCount} 个样例`}
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">计划次数</dt>
                  <dd>
                    {specLoading
                      ? '正在加载测试集定义…'
                      : specUnavailable
                        ? '无法读取测试集定义'
                        : failedScopePending
                          ? '正在读取原运行失败样例…'
                          : failedScopeUnavailable
                            ? '待重查后确定'
                            : `${scope.plannedCount} 次`}
                  </dd>
                </div>
              </dl>
            </section>

            <div>
              <Button type="submit" disabled={createImport.isPending}>
                {createImport.isPending && <Spinner data-icon="inline-start" />}
                {createImport.isPending ? '导入中…' : '开始导入'}
              </Button>
            </div>
          </form>
          {formError && <ErrorAlert className="mt-3">{formError}</ErrorAlert>}
        </CardContent>
      </Card>
    </div>
  )
}
