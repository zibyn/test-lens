import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { useRegressionExport } from '@/components/regression-request'
import { RunLink } from '@/components/run-link'
import { StatusBadge } from '@/components/status-badge'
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
import { ID_PATTERN } from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'
import { isExternal } from '@/lib/regression'
import {
  activePollInterval,
  isActive,
  runStateMeta,
  selectionLabel,
  sourceLabel,
  type Run,
  type RunSelection,
  type RunState,
} from '@/lib/run-status'
import { useSuiteVersion } from '@/lib/use-suite-version'

type LiveRunRequest = components['schemas']['LiveRunRequest']
type RunSearch = { suiteId?: string; suiteVersion?: number; invalidSuite?: boolean }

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
  validateSearch: ({ suiteId, suiteVersion }): RunSearch => {
    if (suiteId === undefined && suiteVersion === undefined) return {}
    if (
      typeof suiteId === 'string' &&
      ID_PATTERN.test(suiteId) &&
      typeof suiteVersion === 'number' &&
      Number.isSafeInteger(suiteVersion) &&
      suiteVersion > 0
    ) {
      return { suiteId, suiteVersion }
    }
    return { invalidSuite: true }
  },
  remountDeps: ({ search }) => search,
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

function describeSelection(kind: SelectionKind): string {
  if (kind === 'all') return '全部用例行'
  if (kind === 'selected') return '选定用例行'
  return '失败复跑'
}

function RunsPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const search = Route.useSearch()
  const regression = useRegressionExport('导出回归请求')

  const [systemId, setSystemId] = useState('')
  const [buildId, setBuildId] = useState('')
  const [environmentId, setEnvironmentId] = useState('')
  const [suiteId, setSuiteId] = useState(search.suiteId ?? '')
  const [suiteVersion, setSuiteVersion] = useState(String(search.suiteVersion ?? ''))
  const [repeats, setRepeats] = useState('1')
  const [selectionKind, setSelectionKind] = useState<SelectionKind>('all')
  const [selectionKeys, setSelectionKeys] = useState<string[]>([])
  const [parentRunId, setParentRunId] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<RunField, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [offset, setOffset] = useState(0)
  const [stateFilter, setStateFilter] = useState<RunState | ''>('')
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
  const environmentIds = environments.data?.items.map((item) => item.id) ?? []
  const suiteIds = suites.data?.items.map((item) => item.id) ?? []
  const effectiveSystemId = systemIds.includes(systemId) ? systemId : (systemIds[0] ?? '')
  const effectiveEnvironmentId = environmentIds.includes(environmentId)
    ? environmentId
    : (environmentIds[0] ?? '')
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
    mutationFn: async ({ body, key }: { body: LiveRunRequest; key: string }) =>
      unwrap(
        await api.POST('/api/v1/runs', {
          params: { header: { 'Idempotency-Key': key } },
          body,
        }),
      ),
    onSuccess: (run) => {
      pendingKeyRef.current = null
      void queryClient.invalidateQueries({ queryKey: ['runs'] })
      void navigate({ to: '/runs/$runId', params: { runId: run.id } })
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
    if (!effectiveSystemId) errors.systemId = '请选择被测系统'
    if (!effectiveBuildId) errors.buildId = '请选择构建版本'
    if (!external && !effectiveEnvironmentId) errors.environmentId = '请选择运行环境'
    if (!effectiveSuiteId) errors.suiteId = '请选择测试集'
    if (!effectiveSuiteVersion) errors.suiteVersion = '请选择测试集版本'
    const repeatsNumber = Number(repeats)
    if (!Number.isInteger(repeatsNumber) || repeatsNumber < 1 || repeatsNumber > 10) {
      errors.repeats = '重复次数必须是 1 到 10 之间的整数'
    } else if (external && selectedRows.length * repeatsNumber > 1000) {
      errors.repeats = '选中行数乘以重复次数不能超过 1000'
    }
    if (selectionKind === 'selected' && selectionKeys.length === 0) {
      errors.selection = '请至少选择一行'
    }
    if (selectionKind === 'failed' && !effectiveParentId) {
      errors.parentId = '请选择父运行'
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
    createRun.mutate({ body, key: pendingKeyRef.current.key })
  }

  const runItems = runs.data?.items ?? []
  const runsTotal = runs.data?.total ?? 0

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="运行"
        description="创建实时运行或导出浏览器回归请求，查看执行进度、试验明细与封存结果。"
        actions={
          <Button variant="outline" asChild>
            <Link to="/runs/import">导入评测</Link>
          </Button>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>
            {!selectedSpec || mixed ? '新建运行' : external ? '浏览器回归' : '新建实时运行'}
          </CardTitle>
          <CardDescription>
            {external && !mixed
              ? '外部事实用例由项目脚本执行。请确认目标和授权范围，导出请求后在项目内运行。'
              : '选择被测系统、构建和测试集版本，设置运行范围与重复次数。'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} onChange={regression.clear} className="flex flex-col gap-5">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={fieldErrors.systemId ? true : undefined}>
                <FieldLabel htmlFor="run-system">被测系统</FieldLabel>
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
                      {systems.isPending ? '加载中…' : '暂无被测系统'}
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
                      还没有被测系统，先到 <Link to="/systems">被测系统页</Link> 创建。
                    </>
                  ) : (
                    '选择已登记的被测系统。'
                  )}
                </FieldDescription>
                <FieldError>{fieldErrors.systemId}</FieldError>
              </Field>

              <Field data-invalid={fieldErrors.buildId ? true : undefined}>
                <FieldLabel htmlFor="run-build">构建版本</FieldLabel>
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
                      {buildsQuery.isPending && effectiveSystemId ? '加载中…' : '暂无构建版本'}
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
                        被测系统页
                      </Link>{' '}
                      登记构建。
                    </>
                  ) : (
                    '构建版本登记后不可修改。'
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
                    '选择已有测试集与版本。'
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
                        {environments.isPending ? '加载中…' : '暂无运行环境'}
                      </NativeSelectOption>
                    )}
                    {environments.data?.items.map((env) => (
                      <NativeSelectOption key={env.id} value={env.id}>
                        {env.name}（{env.adapter}）
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription>
                    {environmentIds.length === 0 && !environments.isPending ? (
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
                <ToggleGroupItem value="all">全部</ToggleGroupItem>
                <ToggleGroupItem value="selected">选定行</ToggleGroupItem>
                {hasSteps && <ToggleGroupItem value="failed">失败复跑</ToggleGroupItem>}
              </ToggleGroup>
              <FieldDescription>
                当前模式为{describeSelection(selectionKind)}。
                {selectionKind === 'selected' ? '即使选中所有行，也只记为局部运行。' : '全量运行覆盖测试集的所有用例行。'}
              </FieldDescription>
              <FieldError>{fieldErrors.selection ?? fieldErrors.parentId}</FieldError>
            </Field>

            {selectionKind === 'selected' && selectedSpec && (
              <Field data-invalid={fieldErrors.selection ? true : undefined}>
                <FieldLabel htmlFor="run-selection">选择用例行（必选）</FieldLabel>
                <div
                  id="run-selection"
                  tabIndex={-1}
                  aria-invalid={fieldErrors.selection ? true : undefined}
                  className="max-h-56 overflow-auto rounded-lg border p-2"
                >
                  {suiteRows.length === 0 ? (
                    <EmptyState title="该测试集版本没有可选用例行" compact />
                  ) : (
                    <>
                      <p className="px-2 pb-1 text-xs text-muted-foreground">
                        已选 {selectionKeys.length} 行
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
                                    {row.external ? '外部事实' : '实时步骤'}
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
                <FieldLabel htmlFor="run-parent">父运行（必选）</FieldLabel>
                <NativeSelect
                  id="run-parent"
                  className="w-full"
                  value={effectiveParentId}
                  aria-invalid={fieldErrors.parentId ? true : undefined}
                  onChange={(event) => handleParentChange(event.target.value)}
                >
                  <NativeSelectOption value="">请选择父运行</NativeSelectOption>
                  {parentOptions.map((run) => (
                    <NativeSelectOption key={run.id} value={run.id}>
                      {`${shortId(run.id)} · ${run.build.build} · ${formatMs(run.created_ms)}`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription>
                  仅列出同系统、同测试集版本且已完成的实时运行；复跑会沿用父运行重复次数。
                </FieldDescription>
                {parentOptions.length === 0 && (
                  <FieldDescription>当前条件下没有可作为父运行的已结束运行。</FieldDescription>
                )}
                <FieldError>{fieldErrors.parentId}</FieldError>
              </Field>
            )}

            {search.invalidSuite && !effectiveSuiteId && (
              <ErrorAlert>链接中的测试集或版本无效，请重新选择。</ErrorAlert>
            )}
            {suiteDetailQuery.isError ? (
              <ErrorAlert>{formatApiError(suiteDetailQuery.error)}</ErrorAlert>
            ) : versionSpecQuery.isError && (
              <ErrorAlert>{formatApiError(versionSpecQuery.error)}</ErrorAlert>
            )}
            {versionSpecQuery.isLoading && <LoadingState label="加载测试集定义…" />}
            {mixed ? (
              <ErrorAlert>实时步骤和外部事实用例需分开运行。请用“选定行”选择同一类用例。</ErrorAlert>
            ) : external ? regression.fields : selectedSpec && (
              <div>
                <Button type="submit" disabled={createRun.isPending}>
                  {createRun.isPending && <Spinner data-icon="inline-start" />}
                  开始运行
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
              onChange={(event) => {
                setStateFilter(event.target.value as RunState | '')
                setOffset(0)
              }}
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
              title={stateFilter ? '没有符合条件的运行' : '还没有评测运行'}
              description={
                stateFilter ? '调整状态筛选或新建一次运行。' : '使用上方表单创建运行或导出回归请求。'
              }
            />
          )}
          {runs.data && runItems.length > 0 && (
            <>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>运行</TableHead>
                      <TableHead>被测系统 / 构建</TableHead>
                      <TableHead>测试集</TableHead>
                      <TableHead>来源 / 范围</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead>进度</TableHead>
                      <TableHead>创建时间</TableHead>
                      <TableHead>父运行</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {runItems.map((run: Run) => (
                      <TableRow key={run.id}>
                        <TableCell>
                          <div className="flex items-center gap-1">
                            <RunLink runId={run.id} short className="font-medium" />
                            <CopyButton value={run.id} label="复制运行 ID" />
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-xs">
                          <div>{run.system.id}</div>
                          <div className="text-muted-foreground">{run.build.build}</div>
                        </TableCell>
                        <TableCell className="font-mono text-xs">
                          {run.suite.id} v{run.suite.version}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs">
                          <div>{sourceLabel(run.source)}</div>
                          <div className="text-muted-foreground">{selectionLabel(run.selection)}</div>
                        </TableCell>
                        <TableCell>
                          <StatusBadge meta={runStateMeta} code={run.state} />
                        </TableCell>
                        <TableCell className="tabular-nums">
                          {run.settled} / {run.expected}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                          {formatMs(run.created_ms)}
                        </TableCell>
                        <TableCell>
                          {run.selection.kind === 'failed' ? (
                            <RunLink runId={run.selection.parent_run_id} short />
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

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
                      onClick={() => setOffset(Math.max(0, offset - RUNS_PAGE_SIZE))}
                    >
                      上一页
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={offset + RUNS_PAGE_SIZE >= runsTotal}
                      onClick={() => setOffset(offset + RUNS_PAGE_SIZE)}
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
