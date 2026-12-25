import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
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
import { useRegressionExport } from '@/components/regression-request'
import { RunLink } from '@/components/run-link'
import { RunTable } from '@/components/run-table'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { parseAssistantOutcomeTemplate } from '@/lib/assistant-outcome-template'
import { parseBrowserHealthTemplate } from '@/lib/browser-health-template'
import {
  CHECKLIST_TEMPLATE_NAME,
  parseChecklistTemplate,
} from '@/lib/checklist-template'
import { ID_PATTERN } from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'
import { isExternal } from '@/lib/regression'
import {
  activePollInterval,
  collectFailedPairs,
  isActive,
  requiredAdapterForSuite,
  resolveEnvironmentSelection,
  resolveOptionSelection,
  resolvePrefillBuild,
  runReadinessIssues,
  runStateMeta,
  summarizeRunScope,
  summarizeRunTarget,
  type BuildOption,
  type RunSelection,
  type RunState,
} from '@/lib/run-status'
import { useSuiteVersion } from '@/lib/use-suite-version'

type LiveRunRequest = components['schemas']['LiveRunRequest']
type RunSearch = {
  suiteId?: string
  suiteVersion?: number
  invalidSuite?: boolean
  state?: RunState
  page?: number
  view?: 'history'
  findingId?: string
  systemId?: string
  buildId?: string
  repeats?: number
  selectionKind?: SelectionKind
  caseId?: string
  rowId?: string
}

type SelectionKind = RunSelection['kind']
type RunField =
  | 'systemId'
  | 'buildId'
  | 'environmentId'
  | 'targetId'
  | 'suiteId'
  | 'suiteVersion'
  | 'repeats'
  | 'selection'
  | 'parentId'

interface SelectionRow {
  caseId: string
  rowId: string
  external: boolean
  caseName: string
  rowSummary: string
}

const RUNS_PAGE_SIZE = 50
const FIELD_IDS: Record<RunField, string> = {
  systemId: 'run-system',
  buildId: 'run-build',
  environmentId: 'run-environment',
  targetId: 'run-target',
  suiteId: 'run-suite',
  suiteVersion: 'run-suite-version',
  repeats: 'run-repeats',
  selection: 'run-selection',
  parentId: 'run-parent',
}

export const Route = createFileRoute('/runs/')({
  validateSearch: ({
    suiteId,
    suiteVersion,
    state,
    page,
    view,
    findingId,
    systemId,
    buildId,
    repeats,
    selectionKind,
    caseId,
    rowId,
  }): RunSearch => {
    const list: RunSearch = {}
    if (view === 'history') list.view = view
    if (typeof state === 'string' && Object.hasOwn(runStateMeta, state)) list.state = state as RunState
    if (typeof page === 'number' && Number.isSafeInteger(page) && page > 1) list.page = page
    if (typeof findingId === 'string' && ID_PATTERN.test(findingId)) list.findingId = findingId
    if (typeof systemId === 'string' && ID_PATTERN.test(systemId)) list.systemId = systemId
    if (typeof buildId === 'string' && ID_PATTERN.test(buildId)) list.buildId = buildId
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
    if (typeof caseId === 'string' && ID_PATTERN.test(caseId)) list.caseId = caseId
    if (typeof rowId === 'string' && ID_PATTERN.test(rowId)) list.rowId = rowId
    if (suiteId === undefined && suiteVersion === undefined) return list
    if (
      typeof suiteId === 'string' &&
      ID_PATTERN.test(suiteId) &&
      typeof suiteVersion === 'number' &&
      Number.isSafeInteger(suiteVersion) &&
      suiteVersion > 0
    ) {
      return { ...list, suiteId, suiteVersion }
    }
    return { ...list, invalidSuite: true }
  },
  remountDeps: ({ search }) => [
    search.suiteId,
    search.suiteVersion,
    search.invalidSuite,
    search.findingId,
    search.systemId,
    search.buildId,
    search.repeats,
    search.selectionKind,
    search.caseId,
    search.rowId,
  ],
  component: RunsPage,
})

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function mapServerField(field: string): RunField | null {
  if (field === 'system_id') return 'systemId'
  if (field === 'build_id') return 'buildId'
  if (field === 'environment_id') return 'environmentId'
  if (field === 'suite' || field.startsWith('suite.')) return 'suiteId'
  if (field === 'repeats') return 'repeats'
  if (field === 'selection.parent_run_id') return 'parentId'
  if (field === 'selection' || field.startsWith('selection.')) return 'selection'
  return null
}

function rowSummaryOf(values: Record<string, boolean | number | string | null>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' · ')
}

function selectionHint(kind: SelectionKind): string {
  if (kind === 'all') return '全量测试覆盖当前测试集版本的全部样例。'
  if (kind === 'selected') {
    return '指定样例属于局部范围，即使选全也属于局部，不能代替全量测试。'
  }
  return '复测失败样例只取原运行中失败过的样例（只出现无法判定的样例不入选），沿用重复次数。'
}

function PrefillGatePage({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="运行"
        description="开始测试或导出回归测试请求，查看执行进度、样例测试明细与单次报告。"
      />
      {children}
    </div>
  )
}

function RunsPrefillGate({ search }: { search: RunSearch }) {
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
      <PrefillGatePage>
        <LoadingState label="读取原问题预填条件…" />
      </PrefillGatePage>
    )
  }
  if (findingQuery.isError) {
    return (
      <PrefillGatePage>
        <ErrorAlert
          action={
            <Button variant="outline" size="sm" asChild>
              <Link to="/runs">重新选择</Link>
            </Button>
          }
        >
          未取得原问题记录：{formatApiError(findingQuery.error)}。不会使用默认条件预填，请返回重新选择。
        </ErrorAlert>
      </PrefillGatePage>
    )
  }
  const finding = findingQuery.data
  const scope: RetestScope | undefined =
    search.selectionKind === 'all'
      ? 'all'
      : search.selectionKind === 'selected'
        ? 'selected'
        : undefined
  const issue = validateRetestPrefill(finding, { source: 'live', scope, search })
  if (issue) {
    return (
      <PrefillGatePage>
        <ErrorAlert
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" asChild>
                <Link to="/runs/$runId" params={{ runId: finding.origin.run_id }}>
                  返回原运行
                </Link>
              </Button>
              <Button variant="outline" size="sm" asChild>
                <Link to="/runs">重新选择</Link>
              </Button>
            </div>
          }
        >
          {issue}
        </ErrorAlert>
      </PrefillGatePage>
    )
  }
  return (
    <RunsWorkspace
      key={`finding:${finding.id}:${scope}`}
      search={search}
      finding={finding}
      prefillScope={scope ?? 'all'}
    />
  )
}

function RunsPage() {
  const search = Route.useSearch()
  if (search.findingId) return <RunsPrefillGate search={search} />
  return <RunsWorkspace key="plain" search={search} finding={null} prefillScope={null} />
}

function RunsWorkspace({
  search,
  finding,
  prefillScope,
}: {
  search: RunSearch
  finding: components['schemas']['Finding'] | null
  prefillScope: RetestScope | null
}) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const regression = useRegressionExport('导出回归测试请求')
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
  const [environmentId, setEnvironmentId] = useState(
    finding && origin?.source === 'live' && typeof origin.environment_id === 'string'
      ? origin.environment_id
      : '',
  )
  const [targetId, setTargetId] = useState(
    finding &&
      origin?.source === 'live' &&
      typeof initialConditions?.target_id === 'string'
      ? initialConditions.target_id
      : '',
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
      ? finding.origin.source === 'live' && prefillScope === 'selected'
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
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<RunField, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const stateFilter = search.state ?? ''
  const page = search.page ?? 1
  const offset = (page - 1) * RUNS_PAGE_SIZE

  function showRuns(state: RunState | '', nextPage = 1) {
    void navigate({
      to: '/runs',
      search: { ...search, state: state || undefined, page: nextPage > 1 ? nextPage : undefined },
      replace: true,
      resetScroll: false,
    })
  }
  const pendingKeyRef = useRef<{ body: string; key: string } | null>(null)

  const systems = useQuery({
    queryKey: ['systems'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/systems', { params: { query: { limit: 100 } } })),
    retry: false,
  })
  const environments = useQuery({
    queryKey: ['environments'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/environments', { params: { query: { limit: 100 } } })),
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

  const rawSuiteResolution = resolveOptionSelection({
    selectedId: suiteId,
    items: suites.data?.items ?? [],
    total: suites.data?.total,
    pending: suites.isPending,
    error: suites.isError,
  })
  const suiteResolution =
    search.invalidSuite && !ignoreInvalidSuite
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
  const selectedSpec = versionSpecQuery.data
  const checklist = useMemo(
    () => (selectedSpec ? parseChecklistTemplate(selectedSpec.spec) : null),
    [selectedSpec],
  )
  const browserTemplate = useMemo(
    () => (selectedSpec ? parseBrowserHealthTemplate(selectedSpec.spec) : null),
    [selectedSpec],
  )
  const assistantTemplate = useMemo(
    () => (selectedSpec ? parseAssistantOutcomeTemplate(selectedSpec.spec) : null),
    [selectedSpec],
  )
  const requiredAdapter = useMemo(
    () => (selectedSpec ? requiredAdapterForSuite(selectedSpec.spec) : null),
    [selectedSpec],
  )
  const requiresCatalog = requiredAdapter === 'catalog'
  const requiresBrowser = requiredAdapter === 'browser'
  const expectedAdapter =
    finding &&
    origin?.source === 'live' &&
    typeof origin.conditions?.environment_adapter === 'string'
      ? origin.conditions.environment_adapter
      : null
  const environmentResolution = resolveEnvironmentSelection({
    selectedId: environmentId,
    environments: environments.data?.items ?? [],
    total: environments.data?.total,
    pending: environments.isPending,
    error: environments.isError,
    requiredAdapter,
    expectedAdapter,
    allowDefault: !finding,
  })
  const effectiveEnvironmentId = environmentResolution.value
  const effectiveEnvironment = environmentResolution.item
  const compatibleEnvironments = useMemo(
    () =>
      (environments.data?.items ?? []).filter(
        (env) =>
          (!requiredAdapter || env.adapter === requiredAdapter) &&
          (!expectedAdapter || env.adapter === expectedAdapter),
      ),
    [environments.data, requiredAdapter, expectedAdapter],
  )
  const environmentIds = compatibleEnvironments.map((item) => item.id)
  const suiteRows = useMemo<SelectionRow[]>(() => {
    if (!selectedSpec) return []
    return selectedSpec.spec.cases.flatMap((testCase) =>
      testCase.rows.map((row) => ({
        caseId: testCase.id,
        rowId: row.id,
        external: isExternal(testCase),
        caseName: testCase.name,
        rowSummary: rowSummaryOf(row.values),
      })),
    )
  }, [selectedSpec])
  const catalogQuerySystems = useMemo(() => {
    const systemsList: string[] = []
    for (const testCase of selectedSpec?.spec.cases ?? []) {
      for (const row of testCase.rows) {
        const value = row.values.system_id
        if (typeof value === 'string' && value !== '' && !systemsList.includes(value)) {
          systemsList.push(value)
        }
      }
    }
    return systemsList
  }, [selectedSpec])
  const hasSteps = suiteRows.some((row) => !row.external)
  const hasExternal = suiteRows.some((row) => row.external)
  const selectedRows = selectionKind === 'selected'
    ? suiteRows.filter((row) => selectionKeys.includes(`${row.caseId}/${row.rowId}`))
    : suiteRows
  const external = selectionKind !== 'failed' && selectedRows.some((row) => row.external)
  const mixed = external && selectedRows.some((row) => !row.external)
  let environmentPrefillPrompt: string | null = null
  if (
    finding &&
    origin?.source === 'live' &&
    !external &&
    !mixed &&
    environmentResolution.status !== 'pending' &&
    environmentResolution.status !== 'error'
  ) {
    if (environmentResolution.status === 'valid') {
      environmentPrefillPrompt = null
    } else if (typeof origin.environment_id !== 'string' || origin.environment_id === '') {
      environmentPrefillPrompt = '原问题缺少原运行环境编号，无法自动带入，请显式重新选择运行环境。'
    } else if (environmentResolution.status === 'incomplete') {
      environmentPrefillPrompt = `原运行环境 ${origin.environment_id} 尚未加载完整，无法确认是否可用，请显式重新选择运行环境。`
    } else if (environmentResolution.status === 'invalid') {
      environmentPrefillPrompt = `原运行环境 ${origin.environment_id} 已失效或不适用于当前测试集，请显式重新选择运行环境。`
    } else {
      environmentPrefillPrompt = `原运行环境 ${origin.environment_id} 无法确认，请显式重新选择运行环境。`
    }
  }

  const runs = useQuery({
    queryKey: ['runs', { offset, state: stateFilter }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs', {
          params: {
            query: {
              limit: RUNS_PAGE_SIZE,
              offset,
              state: stateFilter || undefined,
            },
          },
        }),
      ),
    refetchInterval: (query) =>
      query.state.data?.items.some((run) => isActive(run.state)) ? activePollInterval() : false,
    refetchIntervalInBackground: true,
  })

  const parentRunsQuery = useQuery({
    queryKey: ['runs', 'finished-options'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs', {
          params: { query: { limit: 100, state: 'FINISHED' } },
        }),
      ),
  })
  const parentOptions = useMemo(
    () =>
      (parentRunsQuery.data?.items ?? []).filter(
        (run) =>
          run.system.id === effectiveSystemId &&
          run.suite.id === effectiveSuiteId &&
          String(run.suite.version) === effectiveSuiteVersion &&
          run.source.kind === 'live',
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

  const environmentIsBrowser = effectiveEnvironment?.adapter === 'browser'
  const browserExecution = requiresBrowser || environmentIsBrowser
  const browserTargetsQuery = useQuery({
    queryKey: ['browser-targets'],
    queryFn: async () => unwrap(await api.GET('/api/v1/browser-targets')),
    enabled: Boolean(selectedSpec) && browserExecution && !external,
  })
  const systemBrowserTargets = useMemo(
    () =>
      effectiveSystemId
        ? (browserTargetsQuery.data?.items ?? []).filter(
            (target) => target.system_id === effectiveSystemId,
          )
        : [],
    [browserTargetsQuery.data, effectiveSystemId],
  )
  const targetResolution = resolveOptionSelection({
    selectedId: targetId,
    items: systemBrowserTargets,
    total: systemBrowserTargets.length,
    pending: browserTargetsQuery.isPending,
    error: browserTargetsQuery.isError,
    allowDefault: false,
  })
  const effectiveTargetId = targetResolution.value
  const effectiveTarget = targetResolution.item
  let targetPrefillPrompt: string | null = null
  if (
    finding &&
    origin?.source === 'live' &&
    browserExecution &&
    !browserTargetsQuery.isPending &&
    !browserTargetsQuery.isError
  ) {
    if (targetResolution.status === 'valid') {
      targetPrefillPrompt = null
    } else if (
      typeof origin.conditions?.target_id !== 'string' ||
      origin.conditions.target_id === ''
    ) {
      targetPrefillPrompt = '原问题缺少原访问入口编号，无法自动带入，请显式重新选择访问入口。'
    } else if (targetResolution.status === 'invalid') {
      targetPrefillPrompt = `原访问入口 ${origin.conditions.target_id} 已失效或不属于当前被测对象，请显式重新选择访问入口。`
    } else {
      targetPrefillPrompt = `原访问入口 ${origin.conditions.target_id} 无法确认，请显式重新选择访问入口。`
    }
  }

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

  const targetSummary = summarizeRunTarget({
    mode: external && !mixed ? (assistantTemplate ? 'imported' : 'export') : 'live',
    environment: effectiveEnvironment,
    browserTargets: browserTargetsQuery.data?.items,
    browserTargetsPending: browserTargetsQuery.isPending && browserExecution,
    browserTargetsUnavailable: browserTargetsQuery.isError && browserExecution,
    systemId: effectiveSystemId || null,
    targetId: effectiveTargetId || null,
    catalogQuerySystems,
  })

  const rawReadinessIssues = runReadinessIssues({
    mode: targetSummary.mode,
    system: { status: systemResolution.status, systemId: effectiveSystemId },
    build: { status: buildResolution.status, systemId: effectiveSystemId },
    suite: { status: suiteResolution.status },
    suiteVersion: { status: suiteVersionResolution.status, suiteId: effectiveSuiteId },
    environment: {
      status: environmentResolution.status,
      adapter: effectiveEnvironment?.adapter ?? requiredAdapter,
    },
    target: targetSummary,
    environmentRequired: !external && !mixed,
    requiredAdapter,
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
  let targetSummaryText: string
  if (targetSummary.status === 'import') {
    targetSummaryText = '导入评测不访问运行环境；观测记录由服务端按测试集标准判定。'
  } else if (targetSummary.status === 'export') {
    targetSummaryText = '外部事实用例由项目脚本执行；不创建平台运行。'
  } else if (!targetSummary.environment) {
    targetSummaryText = '未选择运行环境'
  } else if (targetSummary.adapter === 'browser') {
    const envLabel = `${targetSummary.environment.name}（${targetSummary.environment.id}）`
    if (targetSummary.status === 'ready' && targetSummary.browserTarget) {
      targetSummaryText = `运行环境：${envLabel} · 访问入口：${targetSummary.browserTarget.name}（${targetSummary.browserTarget.id}） · 入口：${targetSummary.browserTarget.entry_url}`
    } else if (targetSummary.status === 'target-mismatch' && targetSummary.browserTarget) {
      targetSummaryText = `运行环境：${envLabel} · 访问入口 ${targetSummary.browserTarget.name}（${targetSummary.browserTarget.id}）属于其他被测对象（${targetSummary.browserTarget.system_id ?? '未知'}），与本次被测对象不符`
    } else if (targetSummary.status === 'target-pending') {
      targetSummaryText = `运行环境：${envLabel} · 正在读取访问入口摘要…`
    } else if (targetSummary.status === 'target-unavailable') {
      targetSummaryText = `运行环境：${envLabel} · 无法读取访问入口摘要，请稍后重试`
    } else if (targetSummary.status === 'target-unconfigured') {
      targetSummaryText = `运行环境：${envLabel} · 请选择访问入口`
    } else {
      targetSummaryText = `运行环境：${envLabel} · 访问入口 ${targetSummary.targetId ?? ''} 已失效或未授权`
    }
  } else if (targetSummary.adapter === 'catalog') {
    const envLabel = `${targetSummary.environment.name}（${targetSummary.environment.id}）`
    const queryObjects = targetSummary.catalogQuerySystems.length
      ? targetSummary.catalogQuerySystems.join('、')
      : '未声明'
    targetSummaryText = `运行环境：${envLabel} · 查询对象：${queryObjects} · 配置状态：提交时由服务端核对（不读取管理员配置详情）`
  } else {
    targetSummaryText = `运行环境：${targetSummary.environment.name}（${targetSummary.environment.id}，适配器 ${targetSummary.environment.adapter}）`
  }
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

  function clearFieldError(field: RunField) {
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev
      const next = { ...prev }
      delete next[field]
      return next
    })
  }

  function focusField(field: RunField) {
    if (field === 'selection') {
      document.getElementById(suiteRows.length > 0 ? 'run-selection-0' : 'run-selection')?.focus()
      return
    }
    document.getElementById(FIELD_IDS[field])?.focus()
  }

  function toggleSelection(key: string) {
    setSelectionKeys((prev) => {
      const validKeys = new Set(suiteRows.map((row) => `${row.caseId}/${row.rowId}`))
      const valid = prev.filter((item) => validKeys.has(item))
      return valid.includes(key)
        ? valid.filter((item) => item !== key)
        : [...valid, key]
    })
    clearFieldError('selection')
  }

  function handleSystemChange(next: string) {
    setSystemId(next)
    setBuildId('')
    setTargetId('')
    setParentRunId('')
    clearFieldError('systemId')
    clearFieldError('buildId')
    clearFieldError('targetId')
    clearFieldError('parentId')
    if (browserExecution && !external) void browserTargetsQuery.refetch()
  }

  function handleSuiteChange(next: string) {
    setIgnoreInvalidSuite(true)
    setSuiteId(next)
    handleSuiteVersionChange('')
    clearFieldError('suiteId')
  }

  function handleSuiteVersionChange(next: string) {
    setSuiteVersion(next)
    setSelectionKind('all')
    setSelectionKeys([])
    setParentRunId('')
    clearFieldError('suiteVersion')
    clearFieldError('selection')
    clearFieldError('parentId')
  }

  function handleParentChange(next: string) {
    setParentRunId(next)
    clearFieldError('parentId')
    clearFieldError('selection')
    const parent = parentOptions.find((run) => run.id === next)
    if (parent) {
      setRepeats(String(parent.repeats))
      clearFieldError('repeats')
    }
  }

  const createRun = useMutation({
    mutationFn: async ({
      body,
      key,
      findingId,
    }: {
      body: LiveRunRequest
      key: string
      findingId?: string
    }) => {
      const run = await unwrap(
        await api.POST('/api/v1/runs', {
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
    onSuccess: ({ run, associateError }) => {
      pendingKeyRef.current = null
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
    onError: (error) => {
      if (isApiError(error) && error.field) {
        const mapped = mapServerField(error.field)
        if (mapped) {
          setFieldErrors({ [mapped]: error.message })
          setFormError(null)
          focusField(mapped)
          return
        }
      }
      setFieldErrors({})
      setFormError(formatApiError(error))
    },
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!selectedSpec || mixed) return
    setFormError(null)
    const errors: Partial<Record<RunField, string>> = {}
    const blocking = (field: (typeof readinessIssues)[number]['field']) =>
      readinessIssues.find((issue) => issue.field === field && issue.blocking)
    const systemIssue = blocking('system')
    if (systemIssue) errors.systemId = systemIssue.message
    else if (!effectiveSystemId) errors.systemId = '请选择被测对象'
    const buildIssue = blocking('build')
    if (buildPrompt) errors.buildId = buildPrompt
    else if (!effectiveBuildId) errors.buildId = buildIssue?.message ?? '请选择被测版本'
    else if (buildIssue) errors.buildId = buildIssue.message
    const suiteIssue = blocking('suite')
    if (suiteIssue) errors.suiteId = suiteIssue.message
    else if (!effectiveSuiteId) errors.suiteId = '请选择测试集'
    const versionIssue = blocking('suiteVersion')
    if (versionIssue) errors.suiteVersion = versionIssue.message
    else if (!effectiveSuiteVersion) errors.suiteVersion = '请选择测试集版本'
    if (!external && !mixed) {
      const envIssue = blocking('environment')
      if (environmentPrefillPrompt) errors.environmentId = environmentPrefillPrompt
      else if (envIssue) errors.environmentId = envIssue.message
      else if (!effectiveEnvironmentId) {
        errors.environmentId = requiresCatalog
          ? '请选择 catalog 运行环境'
          : requiresBrowser
            ? '请选择浏览器运行环境'
            : '请选择运行环境'
      }
      if (browserExecution) {
        const targetIssue = blocking('target')
        if (targetPrefillPrompt) errors.targetId = targetPrefillPrompt
        else if (targetIssue) errors.targetId = targetIssue.message
        else if (!effectiveTargetId) errors.targetId = '请选择访问入口'
      }
    }
    const repeatsNumber = Number(repeats)
    if (!Number.isInteger(repeatsNumber) || repeatsNumber < 1 || repeatsNumber > 10) {
      errors.repeats = '重复次数必须是 1 到 10 之间的整数'
    } else if (scope.tooManyTrials) {
      errors.repeats = '选中样例数乘以重复次数不能超过 1000'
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
    const firstField = (Object.keys(errors) as RunField[])[0]
    if (firstField) {
      setFieldErrors(errors)
      focusField(firstField)
      return
    }
    let selection: RunSelection
    if (selectionKind === 'selected') {
      selection = {
        kind: 'selected',
        pairs: scope.pairs,
      }
    } else if (selectionKind === 'failed') {
      selection = { kind: 'failed', parent_run_id: effectiveParentId }
    } else {
      selection = { kind: 'all' }
    }
    const task = {
      system_id: effectiveSystemId,
      build_id: effectiveBuildId,
      suite: { id: selectedSpec.id, version: selectedSpec.version },
      repeats: repeatsNumber,
    }
    if (external && selection.kind !== 'failed') {
      if (!assistantTemplate) {
        regression.exportRequest(
          event.currentTarget,
          { ...task, selection },
          `regression-${selectedSpec.id}-v${selectedSpec.version}.json`,
        )
      }
      return
    }
    const body: LiveRunRequest = { ...task, environment_id: effectiveEnvironmentId, selection }
    if (browserExecution) body.target_id = effectiveTargetId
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
    if (!pendingKeyRef.current || pendingKeyRef.current.body !== bodyJson) {
      pendingKeyRef.current = { body: bodyJson, key: newIdempotencyKey() }
    }
    createRun.mutate({ body, key: pendingKeyRef.current.key, findingId: activeFindingId ?? undefined })
  }

  const runItems = runs.data?.items ?? []
  const runsTotal = runs.data?.total ?? 0

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="运行"
        description="开始测试或导出回归测试请求，查看执行进度、样例测试明细与单次报告。"
        actions={
          <>
            <Button variant="outline" asChild>
              <Link
                to="/runs"
                search={{ ...search, view: search.view === 'history' ? undefined : 'history' }}
              >
                {search.view === 'history' ? '开始测试' : '查看运行列表'}
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link to="/runs/import">导入评测</Link>
            </Button>
          </>
        }
      />

      {finding && (
        <Alert>
          <AlertTitle>从测试问题预填复测条件</AlertTitle>
          <AlertDescription>
            来源测试问题：{finding.title}（原运行{' '}
            <RunLink runId={finding.origin.run_id} short />
            ）。 已保留被测对象、测试集版本、目标样例、执行方式、重复次数与可比执行条件；可选用原被测版本或新登记被测版本，提交后自动关联到该测试问题。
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

      <Card className={search.view === 'history' ? 'hidden' : undefined}>
        <CardHeader>
          <CardTitle>
            {assistantTemplate && selectedSpec
              ? '导入评测外部证据'
              : !selectedSpec || mixed || !external
                ? '开始测试'
                : '导出回归测试请求'}
          </CardTitle>
          <CardDescription>
            {assistantTemplate && selectedSpec
              ? '此测试集版本使用“助手重试后只创建一次”标准，由导入评测填写助手答复与独立业务记录；不会启动浏览器脚本或调用模型。'
              : external && !mixed
                ? '外部事实用例由项目脚本执行。请确认目标和授权范围，导出回归测试请求后在项目内运行。'
                : '选择被测对象、被测版本和测试集版本，设置样例范围与重复次数。'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} onChange={regression.clear} className="flex flex-col gap-5">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={fieldErrors.systemId ? true : undefined}>
                <FieldLabel htmlFor="run-system">被测对象</FieldLabel>
                <NativeSelect
                  id="run-system"
                  className="w-full"
                  value={effectiveSystemId}
                  disabled={systemIds.length === 0}
                  aria-invalid={fieldErrors.systemId ? true : undefined}
                  onChange={(event) => handleSystemChange(event.target.value)}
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
                <FieldDescription>
                  {systems.isSuccess && systemIds.length === 0 ? (
                    <>
                      还没有被测对象，先到 <Link to="/systems">被测对象页</Link> 创建。
                    </>
                  ) : (
                    '选择已登记的被测对象。'
                  )}
                </FieldDescription>
                <FieldError>{fieldErrors.systemId}</FieldError>
              </Field>

              <Field data-invalid={fieldErrors.buildId ? true : undefined}>
                <FieldLabel htmlFor="run-build">被测版本</FieldLabel>
                <NativeSelect
                  id="run-build"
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
                <FieldDescription>
                  {effectiveSystemId && buildsQuery.isSuccess && builds.length === 0 ? (
                    <>
                      请先到{' '}
                      <Link to="/systems/$systemId" params={{ systemId: effectiveSystemId }}>
                        被测对象页
                      </Link>{' '}
                      登记被测版本。
                    </>
                  ) : (
                    '被测版本登记后不可修改；局部复测可选择原被测版本复现或修复版本复测。'
                  )}
                </FieldDescription>
                <FieldError>{fieldErrors.buildId ?? buildPrompt}</FieldError>
              </Field>

              <Field data-invalid={fieldErrors.suiteId ? true : undefined}>
                <FieldLabel htmlFor="run-suite">测试集</FieldLabel>
                <NativeSelect
                  id="run-suite"
                  className="w-full"
                  value={effectiveSuiteId}
                  disabled={suiteIds.length === 0}
                  aria-invalid={fieldErrors.suiteId ? true : undefined}
                  onChange={(event) => handleSuiteChange(event.target.value)}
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
                          ? `已失效：${suiteId || '链接中的测试集'}，请重新选择`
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
                <FieldDescription>
                  {suites.isSuccess && suiteIds.length === 0 ? (
                    <>
                      还没有测试集，先到 <Link to="/suites">测试集页</Link> 创建。
                    </>
                  ) : (
                    '选择已有测试集与测试集版本。'
                  )}
                </FieldDescription>
                <FieldError>{fieldErrors.suiteId}</FieldError>
              </Field>

              <Field data-invalid={fieldErrors.suiteVersion ? true : undefined}>
                <FieldLabel htmlFor="run-suite-version">测试集版本</FieldLabel>
                <NativeSelect
                  id="run-suite-version"
                  className="w-full"
                  value={effectiveSuiteVersion}
                  disabled={suiteVersions.length === 0}
                  aria-invalid={fieldErrors.suiteVersion ? true : undefined}
                  onChange={(event) => handleSuiteVersionChange(event.target.value)}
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
                    <NativeSelectOption value={suiteVersion}>v{suiteVersion}（未在已加载选项中）</NativeSelectOption>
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
                <FieldDescription>
                  {suiteDetailQuery.data
                    ? `用例数 ${suiteVersions.find((v) => String(v.version) === effectiveSuiteVersion)?.case_count ?? 0}`
                    : '选择测试集后加载版本。'}
                </FieldDescription>
                <FieldError>{fieldErrors.suiteVersion}</FieldError>
              </Field>

              {selectedSpec && !external && (
                <Field
                  data-invalid={
                    fieldErrors.environmentId || environmentPrefillPrompt ? true : undefined
                  }
                >
                  <FieldLabel htmlFor="run-environment">运行环境</FieldLabel>
                  <NativeSelect
                    id="run-environment"
                    className="w-full"
                    value={effectiveEnvironmentId}
                    disabled={compatibleEnvironments.length === 0}
                    aria-invalid={
                      fieldErrors.environmentId || environmentPrefillPrompt ? true : undefined
                    }
                    onChange={(event) => {
                      setEnvironmentId(event.target.value)
                      clearFieldError('environmentId')
                    }}
                  >
                    {effectiveEnvironmentId === '' && (
                      <NativeSelectOption value="" disabled>
                        {environmentResolution.status === 'error'
                          ? '加载失败'
                          : environmentResolution.status === 'invalid'
                            ? `已失效或不适用：${environmentId}，请重新选择`
                            : environments.isPending
                              ? '加载中…'
                              : finding
                                ? '请显式选择运行环境'
                                : requiresCatalog
                                  ? '暂无 catalog 环境'
                                  : requiresBrowser
                                    ? '暂无浏览器环境'
                                    : requiredAdapter === 'sandbox'
                                      ? '暂无 sandbox 环境'
                                      : '暂无运行环境'}
                      </NativeSelectOption>
                    )}
                    {environmentResolution.status === 'error' &&
                      environmentId &&
                      !(environments.data?.items ?? []).some((item) => item.id === environmentId) && (
                        <NativeSelectOption value={environmentId}>
                          {environmentId}（加载失败，保留原选择）
                        </NativeSelectOption>
                      )}
                    {environmentResolution.status === 'incomplete' && (
                      <NativeSelectOption value={environmentId}>
                        {environmentId}（未在已加载选项中）
                      </NativeSelectOption>
                    )}
                    {environmentResolution.status === 'pending' &&
                      environmentId &&
                      !(environments.data?.items ?? []).some((item) => item.id === environmentId) && (
                        <NativeSelectOption value={environmentId}>
                          {environmentId}（加载中…）
                        </NativeSelectOption>
                      )}
                    {compatibleEnvironments.map((env) => (
                      <NativeSelectOption key={env.id} value={env.id}>
                        {env.name}（{env.adapter}）
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription>
                    {requiresCatalog ? (
                      environmentIds.length === 0 && environments.isSuccess ? (
                        <>
                          缺少可用的 catalog 运行环境：请先到{' '}
                          <Link to="/environments">运行环境页</Link>{' '}
                          新增适配器为 catalog 的环境；目标地址与允许查询的系统由维护者部署配置提供。
                        </>
                      ) : (
                        '此清单使用 catalog 只读核验，只接受已配置的 catalog 环境。'
                      )
                    ) : requiresBrowser ? (
                      environmentIds.length === 0 && environments.isSuccess ? (
                        <>
                          缺少可用的浏览器运行环境：请先到{' '}
                          <Link to="/environments">运行环境页</Link>{' '}
                          新增适配器为 browser 的环境；访问入口在被测对象页维护，执行器由维护者部署配置提供。
                        </>
                      ) : (
                        '此模板使用服务器浏览器步骤，只接受已配置的浏览器环境；模型未配置时也可执行。'
                      )
                    ) : requiredAdapter === 'sandbox' ? (
                      environmentIds.length === 0 && environments.isSuccess ? (
                        <>
                          缺少可用的 sandbox 运行环境：请先到{' '}
                          <Link to="/environments">运行环境页</Link>{' '}
                          新增适配器为 sandbox 的环境。
                        </>
                      ) : (
                        '此测试集使用 sandbox 步骤，只接受 sandbox 运行环境。'
                      )
                    ) : environmentIds.length === 0 && environments.isSuccess ? (
                      <>
                        还没有运行环境，先到 <Link to="/environments">运行环境页</Link> 创建。
                      </>
                    ) : (
                      '当前只有 sandbox 时保持默认环境即可。'
                    )}
                  </FieldDescription>
                  <FieldError>{fieldErrors.environmentId ?? environmentPrefillPrompt}</FieldError>
                </Field>
              )}

              {selectedSpec && !external && browserExecution && (
                <Field
                  data-invalid={fieldErrors.targetId || targetPrefillPrompt ? true : undefined}
                >
                  <FieldLabel htmlFor="run-target">访问入口</FieldLabel>
                  <NativeSelect
                    id="run-target"
                    className="w-full"
                    value={effectiveTargetId}
                    disabled={systemBrowserTargets.length === 0}
                    aria-invalid={
                      fieldErrors.targetId || targetPrefillPrompt ? true : undefined
                    }
                    onChange={(event) => {
                      setTargetId(event.target.value)
                      clearFieldError('targetId')
                    }}
                  >
                    {effectiveTargetId === '' && (
                      <NativeSelectOption value="" disabled>
                        {browserTargetsQuery.isPending
                          ? '加载中…'
                          : browserTargetsQuery.isError
                            ? '加载失败'
                            : !effectiveSystemId
                              ? '请先选择被测对象'
                              : systemBrowserTargets.length === 0
                                ? '当前被测对象暂无访问入口'
                                : '请选择访问入口'}
                      </NativeSelectOption>
                    )}
                    {targetId && !systemBrowserTargets.some((item) => item.id === targetId) && (
                      <NativeSelectOption value={targetId}>
                        {browserTargetsQuery.isPending
                          ? `${targetId}（加载中…）`
                          : browserTargetsQuery.isError
                            ? `${targetId}（加载失败，保留原选择）`
                            : `已失效：${targetId}`}
                      </NativeSelectOption>
                    )}
                    {systemBrowserTargets.map((target) => (
                      <NativeSelectOption key={target.id} value={target.id}>
                        {target.name}（{target.entry_url}）
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription>
                    {browserTargetsQuery.isSuccess &&
                    effectiveSystemId &&
                    systemBrowserTargets.length === 0 ? (
                      <>
                        当前被测对象还没有访问入口，请先到{' '}
                        <Link to="/systems/$systemId" params={{ systemId: effectiveSystemId }}>
                          被测对象页
                        </Link>{' '}
                        新增访问入口。
                      </>
                    ) : (
                      '只能选择当前被测对象的访问入口；入口地址与登录策略沿用访问入口配置。'
                    )}
                    {effectiveTarget ? ` 入口地址：${effectiveTarget.entry_url}` : ''}
                  </FieldDescription>
                  <FieldError>{fieldErrors.targetId ?? targetPrefillPrompt}</FieldError>
                </Field>
              )}

              <Field data-invalid={fieldErrors.repeats ? true : undefined}>
                <FieldLabel htmlFor="run-repeats">重复次数（1-10）</FieldLabel>
                <Input
                  id="run-repeats"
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
                <FieldLabel htmlFor="run-device">设备（可选）</FieldLabel>
                <Input
                  id="run-device"
                  value={device}
                  onChange={(event) => setDevice(event.target.value)}
                  placeholder="例如：desktop"
                  autoComplete="off"
                />
                <FieldDescription>
                  {finding
                    ? '沿用原问题的原运行设备条件；留空表示原运行未设置设备。'
                    : '记录本次运行使用的设备条件。'}
                </FieldDescription>
              </Field>

              <Field>
                <FieldLabel htmlFor="run-data-seed">数据种子（可选）</FieldLabel>
                <Input
                  id="run-data-seed"
                  value={dataSeed}
                  onChange={(event) => setDataSeed(event.target.value)}
                  placeholder="例如：seed-a"
                  autoComplete="off"
                />
                <FieldDescription>
                  {finding
                    ? '沿用原问题的原运行数据种子；留空表示原运行未设置种子。'
                    : '记录本次运行使用的数据种子。'}
                </FieldDescription>
              </Field>
            </FieldGroup>

            {selectedSpec && !mixed && (checklist || requiresCatalog || browserTemplate) && (
              <Alert>
                <AlertTitle>
                  {checklist
                    ? `模板：${CHECKLIST_TEMPLATE_NAME}`
                    : browserTemplate
                      ? `模板：${browserTemplate.name}`
                      : 'catalog 只读核验'}
                </AlertTitle>
                <AlertDescription className="flex flex-col gap-4">
                  {browserTemplate && (
                    <div>
                      <div className="mb-2 font-medium text-foreground">
                        模板样例（期望由模板独立提供，不取自页面展示值）
                      </div>
                      <div className="@container">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>样例 ID</TableHead>
                              <TableHead>显示项</TableHead>
                              <TableHead>稳定测试标识</TableHead>
                              <TableHead>期望显示</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {browserTemplate.rows.map((row) => (
                              <TableRow key={row.id}>
                                <TableCell className="font-mono text-xs">{row.id}</TableCell>
                                <TableCell className="text-xs">{row.label}</TableCell>
                                <TableCell className="font-mono text-xs">{row.testid}</TableCell>
                                <TableCell className="text-xs">{row.expected}</TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    </div>
                  )}
                  {checklist && (
                    <div>
                      <div className="mb-2 font-medium text-foreground">
                        样例记录（清单内核对，不取自本次被测对象）
                      </div>
                      <div className="@container">
                        <Table>
                          <TableHeader>
                            <TableRow>
                              <TableHead>样例 ID</TableHead>
                              <TableHead>在哪个被测对象查</TableHead>
                              <TableHead>查哪个被测版本记录编号</TableHead>
                              <TableHead>期望的版本号</TableHead>
                            </TableRow>
                          </TableHeader>
                          <TableBody>
                            {checklist.samples.map((sample, index) => (
                              <TableRow key={`${sample.id}-${index}`}>
                                <TableCell className="font-mono text-xs">{sample.id}</TableCell>
                                <TableCell className="font-mono text-xs">
                                  {sample.systemId}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                  {sample.buildId}
                                </TableCell>
                                <TableCell className="font-mono text-xs">
                                  {sample.expectedBuild}
                                </TableCell>
                              </TableRow>
                            ))}
                          </TableBody>
                        </Table>
                      </div>
                    </div>
                  )}
                  <div>
                    <div className="mb-1 font-medium text-foreground">
                      本次运行选择（被测对象与被测版本）
                    </div>
                    <p className="text-sm">
                      被测对象{' '}
                      {effectiveSystem
                        ? `${effectiveSystem.name}（${effectiveSystem.id}）`
                        : '未选择'}{' '}
                      / 被测版本{' '}
                      {effectiveBuild
                        ? `${effectiveBuild.build}（${effectiveBuild.id}）`
                        : '未选择'}
                    </p>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {browserTemplate
                        ? '浏览器环境按部署配置打开受限自测视图，点击“展开”后逐行读取稳定标识状态；只对界面显示作结论。'
                        : 'catalog 环境按本次选择的被测版本记录选择受信任的查询目标，再按上面的样例记录核对被测对象、编号与期望版本。'}
                    </p>
                  </div>
                </AlertDescription>
              </Alert>
            )}

            <Field data-invalid={fieldErrors.selection || fieldErrors.parentId ? true : undefined}>
              <FieldLabel>选择范围</FieldLabel>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={selectionKind}
                onValueChange={(value) => {
                  if (!value) return
                  regression.clear()
                  const next = value as SelectionKind
                  setSelectionKind(next)
                  clearFieldError('selection')
                  clearFieldError('parentId')
                  if (next !== 'failed') setParentRunId('')
                  if (next !== 'selected') setSelectionKeys([])
                }}
                aria-label="选择范围"
              >
                <ToggleGroupItem value="all">全量测试</ToggleGroupItem>
                <ToggleGroupItem value="selected">指定样例</ToggleGroupItem>
                {hasSteps && <ToggleGroupItem value="failed">复测失败样例</ToggleGroupItem>}
              </ToggleGroup>
              <FieldDescription>{selectionHint(selectionKind)}</FieldDescription>
              <FieldError>{fieldErrors.selection ?? fieldErrors.parentId}</FieldError>
            </Field>

            {selectionKind === 'selected' && selectedSpec && (
              <Field data-invalid={fieldErrors.selection ? true : undefined}>
                <FieldLabel htmlFor="run-selection">选择样例（必选）</FieldLabel>
                <div
                  id="run-selection"
                  tabIndex={-1}
                  aria-invalid={fieldErrors.selection ? true : undefined}
                  className="max-h-56 overflow-auto rounded-lg border p-2"
                >
                  {suiteRows.length === 0 ? (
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
                            htmlFor={`run-selection-${index}`}
                            className="flex items-start gap-2 rounded-md px-2 py-1.5 text-sm hover:bg-muted"
                          >
                            <Checkbox
                              id={`run-selection-${index}`}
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
                                {hasExternal && hasSteps && (
                                  <span className="text-xs text-muted-foreground">
                                    {row.external ? '外部事实' : '平台执行步骤'}
                                  </span>
                                )}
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
                <FieldLabel htmlFor="run-parent">原运行（必选）</FieldLabel>
                <NativeSelect
                  id="run-parent"
                  className="w-full"
                  value={effectiveParentId}
                  aria-invalid={fieldErrors.parentId ? true : undefined}
                  onChange={(event) => handleParentChange(event.target.value)}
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
                      {`${shortId(run.id)} · ${run.build.build} · ${formatMs(run.created_ms)}`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription>
                  仅列出同被测对象、同测试集版本且已完成的平台执行运行；复测失败样例会沿用原运行重复次数。
                </FieldDescription>
                {parentOptions.length === 0 && (
                  <FieldDescription>当前条件下没有可作为原运行的已结束运行。</FieldDescription>
                )}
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

            {search.invalidSuite && !effectiveSuiteId && (
              <ErrorAlert>链接中的测试集或测试集版本无效，请重新选择。</ErrorAlert>
            )}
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
            {environments.isError && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void environments.refetch()}
                  >
                    重查运行环境
                  </Button>
                }
              >
                运行环境列表加载失败：{formatApiError(environments.error)}。输入已保留。
              </ErrorAlert>
            )}
            {suiteDetailQuery.isError ? (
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
                {formatApiError(suiteDetailQuery.error)}
              </ErrorAlert>
            ) : versionSpecQuery.isError && (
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
                {formatApiError(versionSpecQuery.error)}
              </ErrorAlert>
            )}
            {browserTargetsQuery.isError && environmentIsBrowser && !external && (
              <ErrorAlert>
                读取访问入口摘要失败：{formatApiError(browserTargetsQuery.error)}。输入已保留。
              </ErrorAlert>
            )}
            {versionSpecQuery.isLoading && <LoadingState label="加载测试集定义…" />}
            {!mixed && readinessIssues.length > 0 && (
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
                      {issue.field === 'target' && issue.kind === 'error' && (
                        <>
                          {' '}
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            onClick={() => void browserTargetsQuery.refetch()}
                          >
                            重查访问入口摘要
                          </Button>
                        </>
                      )}
                    </AlertDescription>
                  </Alert>
                ))}
              </div>
            )}
            {!mixed && (
              <section
                aria-label="提交前核对"
                className="rounded-lg border p-4 text-sm"
              >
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
                  <div>
                    <dt className="text-muted-foreground">范围</dt>
                    <dd>{scopeText}</dd>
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
            )}
            {mixed ? (
              <ErrorAlert>平台执行步骤和外部证据用例需分开运行。请用“指定样例”选择同一类用例。</ErrorAlert>
            ) : external && assistantTemplate ? (
              <div className="flex flex-col gap-2">
                <p className="text-sm text-muted-foreground">
                  此测试集版本使用外部证据来源，请前往导入评测逐样例填写观测记录；不通过项目回归脚本执行。
                </p>
                <div>
                  <Button asChild>
                    <Link
                      to="/runs/import"
                      search={{
                        suiteId: effectiveSuiteId,
                        suiteVersion: Number(effectiveSuiteVersion),
                        ...(effectiveSystemId ? { systemId: effectiveSystemId } : {}),
                        ...(effectiveBuildId ? { buildId: effectiveBuildId } : {}),
                      }}
                    >
                      前往导入评测
                    </Link>
                  </Button>
                </div>
              </div>
            ) : external ? regression.fields : selectedSpec && (
              <div>
                <Button type="submit" disabled={createRun.isPending}>
                  {createRun.isPending && <Spinner data-icon="inline-start" />}
                  开始测试
                </Button>
              </div>
            )}
          </form>
          {formError && <ErrorAlert className="mt-3">{formError}</ErrorAlert>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>运行列表</CardTitle>
          <CardDescription>进行中的运行每 2 秒自动刷新状态。</CardDescription>
          <CardAction className="flex items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => void runs.refetch()}>
              刷新列表
            </Button>
            <NativeSelect
              id="runs-state-filter"
              size="sm"
              aria-label="按状态筛选"
              value={stateFilter}
              onChange={(event) => showRuns(event.target.value as RunState | '')}
            >
              <NativeSelectOption value="">全部状态</NativeSelectOption>
              {(Object.entries(runStateMeta) as Array<[RunState, (typeof runStateMeta)[RunState]]>).map(
                ([state, meta]) => (
                  <NativeSelectOption key={state} value={state}>
                    {meta.label}
                  </NativeSelectOption>
                ),
              )}
            </NativeSelect>
          </CardAction>
        </CardHeader>
        <CardContent>
          {runs.isPending && <LoadingState />}
          {runs.isError && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void runs.refetch()}
                >
                  重试
                </Button>
              }
            >
              加载失败：{formatApiError(runs.error)}
            </ErrorAlert>
          )}
          {runs.data && runItems.length === 0 && (
            <EmptyState
              title={stateFilter ? '没有符合条件的运行' : '还没有测试运行'}
              description={
                stateFilter ? '调整状态筛选或开始一次测试。' : '开始一次测试或导出回归测试请求。'
              }
            />
          )}
          {runs.data && runItems.length > 0 && (
            <>
              <RunTable runs={runItems} />

              {runsTotal > RUNS_PAGE_SIZE && (
                <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm">
                  <span className="text-muted-foreground">
                    第 {offset + 1}-{Math.min(offset + RUNS_PAGE_SIZE, runsTotal)} 条，共 {runsTotal}{' '}
                    条
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={offset === 0}
                      onClick={() => showRuns(stateFilter, page - 1)}
                    >
                      上一页
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={offset + RUNS_PAGE_SIZE >= runsTotal}
                      onClick={() => showRuns(stateFilter, page + 1)}
                    >
                      下一页
                    </Button>
                  </div>
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
