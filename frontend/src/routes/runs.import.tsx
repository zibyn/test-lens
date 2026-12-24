import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert } from '@/components/feedback'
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
import { ID_PATTERN } from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'
import type { RunSelection } from '@/lib/run-status'

type ImportRunRequest = components['schemas']['ImportRunRequest']
type Observation = components['schemas']['Observation']

type SelectionKind = RunSelection['kind']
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
    if (typeof findingId === 'string' && ID_PATTERN.test(findingId)) list.findingId = findingId
    if (typeof systemId === 'string' && ID_PATTERN.test(systemId)) list.systemId = systemId
    if (typeof buildId === 'string' && ID_PATTERN.test(buildId)) list.buildId = buildId
    if (typeof suiteId === 'string' && ID_PATTERN.test(suiteId)) list.suiteId = suiteId
    if (
      typeof suiteVersion === 'number' &&
      Number.isSafeInteger(suiteVersion) &&
      suiteVersion > 0
    ) {
      list.suiteVersion = suiteVersion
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
    if (typeof caseId === 'string' && ID_PATTERN.test(caseId)) list.caseId = caseId
    if (typeof rowId === 'string' && ID_PATTERN.test(rowId)) list.rowId = rowId
    return list
  },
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

function rowSummaryOf(values: Record<string, boolean | number | string | null>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' · ')
}

function ImportRunPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const search = Route.useSearch()

  const [systemId, setSystemId] = useState(search.systemId ?? '')
  const [buildId, setBuildId] = useState(search.buildId ?? '')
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
  const [sourceLabel, setSourceLabel] = useState('')
  const [observationsJson, setObservationsJson] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<ImportField, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const pendingKeyRef = useRef<{ body: string; key: string } | null>(null)

  const systems = useQuery({
    queryKey: ['systems'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/systems', { params: { query: { limit: 100 } } })),
  })
  const suites = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
  })
  const systemIds = systems.data?.items.map((item) => item.id) ?? []
  const suiteIds = suites.data?.items.map((item) => item.id) ?? []
  const effectiveSystemId = systemIds.includes(systemId) ? systemId : (systemIds[0] ?? '')
  const effectiveSuiteId = suiteIds.includes(suiteId) ? suiteId : (suiteIds[0] ?? '')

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
  const effectiveSuiteVersion = suiteVersions.some(
    (item) => String(item.version) === suiteVersion,
  )
    ? suiteVersion
    : String(suiteDetailQuery.data?.latest_version ?? '')

  const versionSpecQuery = useQuery({
    queryKey: ['suites', effectiveSuiteId, 'versions', effectiveSuiteVersion],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suites/{suite_id}/versions/{version}', {
          params: {
            path: {
              suite_id: effectiveSuiteId,
              version: Number(effectiveSuiteVersion),
            },
          },
        }),
      ),
    enabled: selectionKind === 'selected' && effectiveSuiteVersion !== '',
  })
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
  const effectiveParentId = parentOptions.some((run) => run.id === parentRunId)
    ? parentRunId
    : ''

  function clearFieldError(field: ImportField) {
    setFieldErrors((prev) => {
      if (!(field in prev)) return prev
      const next = { ...prev }
      delete next[field]
      return next
    })
  }

  function toggleSelection(key: string) {
    setSelectionKeys((prev) =>
      prev.includes(key) ? prev.filter((item) => item !== key) : [...prev, key],
    )
    clearFieldError('selection')
  }

  const createImport = useMutation({
    mutationFn: async ({ body, key }: { body: ImportRunRequest; key: string }) =>
      unwrap(
        await api.POST('/api/v1/runs/import', {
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
    if (!effectiveSystemId) errors.systemId = '请选择被测对象'
    if (!effectiveBuildId) errors.buildId = '请选择被测版本'
    if (!effectiveSuiteId) errors.suiteId = '请选择测试集'
    if (!effectiveSuiteVersion) errors.suiteVersion = '请选择测试集版本'
    const repeatsNumber = Number(repeats)
    if (!Number.isInteger(repeatsNumber) || repeatsNumber < 1 || repeatsNumber > 10) {
      errors.repeats = '重复次数必须是 1 到 10 之间的整数'
    }
    if (selectionKind === 'selected' && selectionKeys.length === 0) {
      errors.selection = '请至少选择一个样例'
    }
    if (selectionKind === 'failed' && !effectiveParentId) {
      errors.parentId = '请选择原运行'
    }
    if (!sourceLabel.trim()) {
      errors.sourceLabel = '请填写来源标识'
    }
    let parsedObservations: Observation[] | undefined
    const trimmedObs = observationsJson.trim()
    if (!trimmedObs) {
      errors.observations = '请填写观测记录 JSON 数组'
    } else {
      try {
        const parsed: unknown = JSON.parse(trimmedObs)
        if (!Array.isArray(parsed) || parsed.length === 0) {
          errors.observations = '观测记录必须是非空 JSON 数组'
        } else {
          parsedObservations = parsed as Observation[]
        }
      } catch (error) {
        errors.observations = `观测记录不是合法 JSON：${
          error instanceof Error ? error.message : String(error)
        }`
      }
    }
    const firstField = (Object.keys(errors) as ImportField[])[0]
    if (firstField) {
      setFieldErrors(errors)
      document.getElementById(FIELD_IDS[firstField])?.focus()
      return
    }
    let selection: RunSelection
    if (selectionKind === 'selected') {
      selection = {
        kind: 'selected',
        pairs: selectionKeys
          .map((key) => {
            const slash = key.indexOf('/')
            return { case_id: key.slice(0, slash), row_id: key.slice(slash + 1) }
          })
          .sort((a, b) =>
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
    const bodyJson = JSON.stringify(body)
    if (!pendingKeyRef.current || pendingKeyRef.current.body !== bodyJson) {
      pendingKeyRef.current = { body: bodyJson, key: newIdempotencyKey() }
    }
    createImport.mutate({ body, key: pendingKeyRef.current.key })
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
            已保留被测对象、测试集版本、目标样例、执行方式、重复次数与可比执行条件；请选择修复后的被测版本并提交新的真实交付观测记录。
          </AlertDescription>
        </Alert>
      )}

      <Card>
        <CardHeader>
          <CardTitle>新建导入评测</CardTitle>
          <CardDescription>
            导入评测不需要运行环境或 Worker；观测记录列表中的每条记录对应一次计划中的样例测试。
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
                <FieldError>{fieldErrors.buildId}</FieldError>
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
                    setSuiteId(event.target.value)
                    setSuiteVersion('')
                    setSelectionKeys([])
                    setParentRunId('')
                    clearFieldError('suiteId')
                  }}
                >
                  {suiteIds.length === 0 && (
                    <NativeSelectOption value="" disabled>
                      {suites.isPending ? '加载中…' : '暂无测试集'}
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
                    setSuiteVersion(event.target.value)
                    setSelectionKeys([])
                    setParentRunId('')
                    clearFieldError('suiteVersion')
                  }}
                >
                  {suiteVersions.length === 0 && (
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
              <Field data-invalid={fieldErrors.sourceLabel ? true : undefined}>
                <FieldLabel htmlFor="import-source-label">来源标识</FieldLabel>
                <Input
                  id="import-source-label"
                  value={sourceLabel}
                  aria-invalid={fieldErrors.sourceLabel ? true : undefined}
                  onChange={(event) => {
                    setSourceLabel(event.target.value)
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
                  {versionSpecQuery.isPending ? (
                    <p className="px-2 py-1.5 text-sm text-muted-foreground">正在加载测试集定义…</p>
                  ) : versionSpecQuery.isError ? (
                    <ErrorAlert>{formatApiError(versionSpecQuery.error)}</ErrorAlert>
                  ) : suiteRows.length === 0 ? (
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
                <FieldError>{fieldErrors.selection}</FieldError>
              </Field>
            )}

            {selectionKind === 'failed' && (
              <Field data-invalid={fieldErrors.parentId ? true : undefined}>
                <FieldLabel htmlFor="import-parent">原运行（必选）</FieldLabel>
                <NativeSelect
                  id="import-parent"
                  className="w-full"
                  value={effectiveParentId}
                  aria-invalid={fieldErrors.parentId ? true : undefined}
                  onChange={(event) => {
                    setParentRunId(event.target.value)
                    clearFieldError('parentId')
                    const parent = parentOptions.find((run) => run.id === event.target.value)
                    if (parent) {
                      setRepeats(String(parent.repeats))
                      clearFieldError('repeats')
                    }
                  }}
                >
                  <NativeSelectOption value="">请选择原运行</NativeSelectOption>
                  {parentOptions.map((run) => (
                    <NativeSelectOption key={run.id} value={run.id}>
                      {`${shortId(run.id)} · ${run.source.kind === 'imported' ? run.source.source_label : ''} · ${formatMs(run.created_ms)}`}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription>
                  仅列出同被测对象、同测试集版本且已完成的导入评测运行；复测失败样例会沿用原运行重复次数。
                </FieldDescription>
                <FieldError>{fieldErrors.parentId}</FieldError>
              </Field>
            )}

            <Field data-invalid={fieldErrors.observations ? true : undefined}>
              <FieldLabel htmlFor="import-observations">观测记录 JSON 数组（必选）</FieldLabel>
              <FieldDescription>
                每条观测记录填写 case_id、row_id 和 rep。外部事实用例还需填写 evidence 数组，
                步骤用例填写 source_id 和 facts。缺少必需证据的检查项记为无法判定（UNKNOWN）。
              </FieldDescription>
              <Textarea
                id="import-observations"
                value={observationsJson}
                spellCheck={false}
                aria-invalid={fieldErrors.observations ? true : undefined}
                onChange={(event) => {
                  setObservationsJson(event.target.value)
                  clearFieldError('observations')
                }}
                placeholder={
                  '[{"case_id": "metadata", "row_id": "build", "rep": 1, "source_id": "s1", "facts": {"read": {"text": "dev"}, "inspect": {"present": true, "length": 3}}}]'
                }
                className="min-h-48 resize-y font-mono text-xs leading-relaxed"
              />
              <FieldError>{fieldErrors.observations}</FieldError>
            </Field>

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
