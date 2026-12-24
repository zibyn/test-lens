import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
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
import {
  parseBrowserHealthTemplate,
  suiteRequiresBrowser,
} from '@/lib/browser-health-template'
import {
  CHECKLIST_TEMPLATE_NAME,
  parseChecklistTemplate,
  suiteRequiresCatalog,
} from '@/lib/checklist-template'
import { ID_PATTERN } from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'
import { isExternal } from '@/lib/regression'
import {
  activePollInterval,
  isActive,
  runStateMeta,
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

function RunsPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const search = Route.useSearch()
  const regression = useRegressionExport('导出回归测试请求')

  const [systemId, setSystemId] = useState(search.systemId ?? '')
  const [buildId, setBuildId] = useState(search.buildId ?? '')
  const [environmentId, setEnvironmentId] = useState('')
  const [suiteId, setSuiteId] = useState(search.suiteId ?? '')
  const [suiteVersion, setSuiteVersion] = useState(String(search.suiteVersion ?? ''))
  const [repeats, setRepeats] = useState(search.repeats ? String(search.repeats) : '1')
  const [selectionKind, setSelectionKind] = useState<SelectionKind>(
    search.selectionKind ?? 'all',
  )
  const [selectionKeys, setSelectionKeys] = useState<string[]>(
    search.selectionKind === 'selected' && search.caseId && search.rowId
      ? [`${search.caseId}/${search.rowId}`]
      : [],
  )
  const [parentRunId, setParentRunId] = useState('')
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
  })
  const environments = useQuery({
    queryKey: ['environments'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/environments', { params: { query: { limit: 100 } } })),
  })
  const suites = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
  })

  const systemIds = systems.data?.items.map((item) => item.id) ?? []
  const suiteIds = suites.data?.items.map((item) => item.id) ?? []
  const effectiveSystemId = systemIds.includes(systemId) ? systemId : (systemIds[0] ?? '')
  const effectiveSuiteId = suiteId || (search.invalidSuite ? '' : (suiteIds[0] ?? ''))

  const buildsQuery = useQuery({
    queryKey: ['systems', effectiveSystemId, 'builds'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/systems/{system_id}/builds', {
          params: { path: { system_id: effectiveSystemId }, query: { limit: 100 } },
        }),
      ),
    enabled: effectiveSystemId !== '',
  })
  const builds = buildsQuery.data?.items ?? []
  const effectiveBuildId = builds.some((item) => item.id === buildId)
    ? buildId
    : (builds[0]?.id ?? '')

  const suiteDetailQuery = useQuery({
    queryKey: ['suites', effectiveSuiteId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suites/{suite_id}', {
          params: { path: { suite_id: effectiveSuiteId } },
        }),
      ),
    enabled: effectiveSuiteId !== '',
  })
  const suiteVersions = suiteDetailQuery.data?.versions ?? []
  const effectiveSuiteVersion = suiteVersion || String(suiteDetailQuery.data?.latest_version ?? '')
  const versionSpecQuery = useSuiteVersion(effectiveSuiteId, Number(effectiveSuiteVersion))
  const selectedSpec = versionSpecQuery.data
  const checklist = useMemo(
    () => (selectedSpec ? parseChecklistTemplate(selectedSpec.spec) : null),
    [selectedSpec],
  )
  const requiresCatalog = useMemo(
    () => (selectedSpec ? suiteRequiresCatalog(selectedSpec.spec) : false),
    [selectedSpec],
  )
  const requiresBrowser = useMemo(
    () => (selectedSpec ? suiteRequiresBrowser(selectedSpec.spec) : false),
    [selectedSpec],
  )
  const browserTemplate = useMemo(
    () => (selectedSpec ? parseBrowserHealthTemplate(selectedSpec.spec) : null),
    [selectedSpec],
  )
  const compatibleEnvironments = useMemo(() => {
    const requiredAdapter = requiresCatalog ? 'catalog' : requiresBrowser ? 'browser' : null
    return (environments.data?.items ?? []).filter(
      (env) => !requiredAdapter || env.adapter === requiredAdapter,
    )
  }, [environments.data, requiresCatalog, requiresBrowser])
  const environmentIds = compatibleEnvironments.map((item) => item.id)
  const effectiveEnvironmentId = environmentIds.includes(environmentId)
    ? environmentId
    : (environmentIds[0] ?? '')
  const effectiveSystem = systems.data?.items.find((item) => item.id === effectiveSystemId)
  const effectiveBuild = builds.find((item) => item.id === effectiveBuildId)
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
  const hasSteps = suiteRows.some((row) => !row.external)
  const hasExternal = suiteRows.some((row) => row.external)
  const selectedRows = selectionKind === 'selected' && selectionKeys.length
    ? suiteRows.filter((row) => selectionKeys.includes(`${row.caseId}/${row.rowId}`))
    : suiteRows
  const external = selectionKind !== 'failed' && selectedRows.some((row) => row.external)
  const mixed = external && selectedRows.some((row) => !row.external)

  const prefillFinding = useQuery({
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
  const effectiveParentId = parentOptions.some((run) => run.id === parentRunId)
    ? parentRunId
    : ''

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
    setSelectionKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    )
    clearFieldError('selection')
  }

  function handleSystemChange(next: string) {
    setSystemId(next)
    setBuildId('')
    setParentRunId('')
    clearFieldError('systemId')
    clearFieldError('buildId')
  }

  function handleSuiteChange(next: string) {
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
        await unwrap(
          await api.POST('/api/v1/findings/{finding_id}/retests', {
            params: { path: { finding_id: findingId } },
            body: { run_id: run.id },
          }),
        )
        return { run, associateError: null as unknown }
      } catch (error) {
        return { run, associateError: error }
      }
    },
    onSuccess: ({ run, associateError }) => {
      pendingKeyRef.current = null
      void queryClient.invalidateQueries({ queryKey: ['runs'] })
      if (search.findingId) {
        void queryClient.invalidateQueries({ queryKey: ['findings'] })
      }
      if (associateError && search.findingId) {
        void navigate({
          to: '/runs/$runId',
          params: { runId: run.id },
          search: { associateFailed: true, findingId: search.findingId },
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
    if (!effectiveSystemId) errors.systemId = '请选择被测对象'
    if (!effectiveBuildId) errors.buildId = '请选择被测版本'
    if (!external && !effectiveEnvironmentId) {
      errors.environmentId = requiresCatalog
        ? '请选择 catalog 运行环境'
        : requiresBrowser
          ? '请选择浏览器运行环境'
          : '请选择运行环境'
    }
    if (!effectiveSuiteId) errors.suiteId = '请选择测试集'
    if (!effectiveSuiteVersion) errors.suiteVersion = '请选择测试集版本'
    const repeatsNumber = Number(repeats)
    if (!Number.isInteger(repeatsNumber) || repeatsNumber < 1 || repeatsNumber > 10) {
      errors.repeats = '重复次数必须是 1 到 10 之间的整数'
    } else if (external && selectedRows.length * repeatsNumber > 1000) {
      errors.repeats = '选中样例数乘以重复次数不能超过 1000'
    }
    if (selectionKind === 'selected' && selectionKeys.length === 0) {
      errors.selection = '请至少选择一个样例'
    }
    if (selectionKind === 'failed' && !effectiveParentId) {
      errors.parentId = '请选择原运行'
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
        pairs: selectedRows.map((row) => ({ case_id: row.caseId, row_id: row.rowId })),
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
      regression.exportRequest(
        event.currentTarget,
        { ...task, selection },
        `regression-${selectedSpec.id}-v${selectedSpec.version}.json`,
      )
      return
    }
    const body: LiveRunRequest = { ...task, environment_id: effectiveEnvironmentId, selection }
    const bodyJson = JSON.stringify(body)
    if (!pendingKeyRef.current || pendingKeyRef.current.body !== bodyJson) {
      pendingKeyRef.current = { body: bodyJson, key: newIdempotencyKey() }
    }
    createRun.mutate({ body, key: pendingKeyRef.current.key, findingId: search.findingId })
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

      {search.findingId && (
        <Alert>
          <AlertTitle>从测试问题预填复测条件</AlertTitle>
          <AlertDescription>
            {prefillFinding.data && (
              <>
                来源测试问题：{prefillFinding.data.title}（原运行{' '}
                <RunLink runId={prefillFinding.data.origin.run_id} short />
                ）。{' '}
              </>
            )}
            已保留被测对象、测试集版本、目标样例、执行方式、重复次数与可比执行条件；可选用原被测版本或新登记被测版本，提交后自动关联到该测试问题。
          </AlertDescription>
        </Alert>
      )}

      <Card className={search.view === 'history' ? 'hidden' : undefined}>
        <CardHeader>
          <CardTitle>
            {!selectedSpec || mixed || !external ? '开始测试' : '导出回归测试请求'}
          </CardTitle>
          <CardDescription>
            {external && !mixed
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
                  {systemIds.length === 0 && (
                    <NativeSelectOption value="" disabled>
                      {systems.isPending ? '加载中…' : '暂无被测对象'}
                    </NativeSelectOption>
                  )}
                  {systems.data?.items.map((item) => (
                    <NativeSelectOption key={item.id} value={item.id}>
                      {item.name}（{item.id}）
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription>
                  {systemIds.length === 0 && !systems.isPending ? (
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
                  {builds.length === 0 && (
                    <NativeSelectOption value="" disabled>
                      {buildsQuery.isPending && effectiveSystemId ? '加载中…' : '暂无被测版本'}
                    </NativeSelectOption>
                  )}
                  {builds.map((item) => (
                    <NativeSelectOption key={item.id} value={item.id}>
                      {item.build}
                      {item.commit ? `（${item.commit}）` : ''}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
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
                    '被测版本登记后不可修改。'
                  )}
                </FieldDescription>
                <FieldError>{fieldErrors.buildId}</FieldError>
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
                  {suiteId && !suiteIds.includes(suiteId) && (
                    <NativeSelectOption value={suiteId}>
                      {suiteDetailQuery.data?.name}（{suiteId}）
                    </NativeSelectOption>
                  )}
                  {!effectiveSuiteId && (
                    <NativeSelectOption value="" disabled>
                      {suites.isPending ? '加载中…' : suiteIds.length ? '请选择测试集' : '暂无测试集'}
                    </NativeSelectOption>
                  )}
                  {suites.data?.items.map((suite) => (
                    <NativeSelectOption key={suite.id} value={suite.id}>
                      {suite.name}（{suite.id}）
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription>
                  {suiteIds.length === 0 && !suites.isPending ? (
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
                  {suiteVersion && !suiteVersions.some((v) => String(v.version) === suiteVersion) && (
                    <NativeSelectOption value={suiteVersion}>v{suiteVersion}</NativeSelectOption>
                  )}
                  {!effectiveSuiteVersion && (
                    <NativeSelectOption value="" disabled>
                      {suiteDetailQuery.isPending && effectiveSuiteId ? '加载中…' : '暂无版本'}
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
                <Field data-invalid={fieldErrors.environmentId ? true : undefined}>
                  <FieldLabel htmlFor="run-environment">运行环境</FieldLabel>
                  <NativeSelect
                    id="run-environment"
                    className="w-full"
                    value={effectiveEnvironmentId}
                    disabled={environmentIds.length === 0}
                    aria-invalid={fieldErrors.environmentId ? true : undefined}
                    onChange={(event) => {
                      setEnvironmentId(event.target.value)
                      clearFieldError('environmentId')
                    }}
                  >
                    {environmentIds.length === 0 && (
                      <NativeSelectOption value="" disabled>
                        {environments.isPending
                          ? '加载中…'
                          : requiresCatalog
                            ? '暂无 catalog 环境'
                            : requiresBrowser
                              ? '暂无浏览器环境'
                              : '暂无运行环境'}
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
                      environmentIds.length === 0 && !environments.isPending ? (
                        <>
                          缺少可用的 catalog 运行环境：请先到{' '}
                          <Link to="/environments">运行环境页</Link>{' '}
                          新增适配器为 catalog 的环境；目标地址与允许查询的系统由维护者部署配置提供。
                        </>
                      ) : (
                        '此清单使用 catalog 只读核验，只接受已配置的 catalog 环境。'
                      )
                    ) : requiresBrowser ? (
                      environmentIds.length === 0 && !environments.isPending ? (
                        <>
                          缺少可用的浏览器运行环境：请先到{' '}
                          <Link to="/environments">运行环境页</Link>{' '}
                          新增适配器为 browser 的环境；授权站点、被测对象、被测版本关联与执行器由维护者部署配置提供。
                        </>
                      ) : (
                        '此模板使用服务器浏览器步骤，只接受已配置的浏览器环境；模型未配置时也可执行。'
                      )
                    ) : environmentIds.length === 0 && !environments.isPending ? (
                      <>
                        还没有运行环境，先到 <Link to="/environments">运行环境页</Link> 创建。
                      </>
                    ) : (
                      '当前只有 sandbox 时保持默认环境即可。'
                    )}
                  </FieldDescription>
                  <FieldError>{fieldErrors.environmentId}</FieldError>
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
                        已选 {selectionKeys.length} 个样例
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
                <FieldError>{fieldErrors.selection}</FieldError>
              </Field>
            )}

            {selectionKind === 'failed' && (
              <Field data-invalid={fieldErrors.parentId ? true : undefined}>
                <FieldLabel htmlFor="run-parent">原运行（必选）</FieldLabel>
                <NativeSelect
                  id="run-parent"
                  className="w-full"
                  value={effectiveParentId}
                  aria-invalid={fieldErrors.parentId ? true : undefined}
                  onChange={(event) => handleParentChange(event.target.value)}
                >
                  <NativeSelectOption value="">请选择原运行</NativeSelectOption>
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
                <FieldError>{fieldErrors.parentId}</FieldError>
              </Field>
            )}

            {search.invalidSuite && !effectiveSuiteId && (
              <ErrorAlert>链接中的测试集或测试集版本无效，请重新选择。</ErrorAlert>
            )}
            {suiteDetailQuery.isError ? (
              <ErrorAlert>{formatApiError(suiteDetailQuery.error)}</ErrorAlert>
            ) : versionSpecQuery.isError && (
              <ErrorAlert>{formatApiError(versionSpecQuery.error)}</ErrorAlert>
            )}
            {versionSpecQuery.isLoading && <LoadingState label="加载测试集定义…" />}
            {mixed ? (
              <ErrorAlert>平台执行步骤和外部证据用例需分开运行。请用“指定样例”选择同一类用例。</ErrorAlert>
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
