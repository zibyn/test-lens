import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useMemo, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { RunLink } from '@/components/run-link'
import { StatusBadge } from '@/components/status-badge'
import { Button } from '@/components/ui/button'
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Separator } from '@/components/ui/separator'
import { Spinner } from '@/components/ui/spinner'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { Textarea } from '@/components/ui/textarea'
import { formatMs, shortId } from '@/lib/format'
import { groupRevisions, latestRevOf } from '@/lib/revisions'
import {
  activePollInterval,
  isActive,
  modeLabels,
  runStateMeta,
  scopeLabels,
  type RunMode,
  type RunScope,
  type RunState,
} from '@/lib/run-status'

type StartRun = components['schemas']['StartRun']
type Selection = components['schemas']['Selection']
type Observation = components['schemas']['Observation']
type Run = components['schemas']['Run']
type RunField =
  | 'targetId'
  | 'targetRev'
  | 'suiteId'
  | 'suiteRev'
  | 'repeats'
  | 'scope'
  | 'selection'
  | 'parentId'
  | 'observations'
  | 'basisId'

interface SelectionRow {
  caseId: string
  rowId: string
  caseName: string
  rowSummary: string
}

const RUNS_PAGE_SIZE = 50

const FIELD_IDS: Record<RunField, string> = {
  targetId: 'run-target-id',
  targetRev: 'run-target-rev',
  suiteId: 'run-suite-id',
  suiteRev: 'run-suite-rev',
  repeats: 'run-repeats',
  scope: 'run-scope',
  selection: 'run-selection',
  parentId: 'run-parent-id',
  observations: 'run-observations',
  basisId: 'run-basis-id',
}

export const Route = createFileRoute('/runs/')({ component: RunsPage })

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function mapServerField(field: string): RunField | null {
  if (
    field === 'selection' ||
    field.startsWith('selection[') ||
    field.startsWith('selection.')
  ) {
    return 'selection'
  }
  if (
    field === 'observations' ||
    field.startsWith('observations[') ||
    field.startsWith('observations.')
  ) {
    return 'observations'
  }
  if (field === 'parent_id') {
    return 'parentId'
  }
  if (field === 'basis_id') {
    return 'basisId'
  }
  if (field === 'repeats') {
    return 'repeats'
  }
  if (field === 'scope') {
    return 'scope'
  }
  if (field === 'target' || field.startsWith('target.')) {
    return 'targetId'
  }
  if (field === 'suite' || field.startsWith('suite.')) {
    return 'suiteId'
  }
  return null
}

function describedBy(...ids: Array<string | false | null | undefined>): string | undefined {
  const present = ids.filter((id): id is string => Boolean(id))
  return present.length > 0 ? present.join(' ') : undefined
}

function rowSummaryOf(values: Record<string, boolean | number | string | null>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' · ')
}

function compareSelection(a: Selection, b: Selection): number {
  if (a.case_id !== b.case_id) {
    return a.case_id < b.case_id ? -1 : 1
  }
  if (a.row_id !== b.row_id) {
    return a.row_id < b.row_id ? -1 : 1
  }
  return 0
}

function RunsPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()

  const [targetId, setTargetId] = useState('')
  const [targetRev, setTargetRev] = useState('')
  const [suiteId, setSuiteId] = useState('')
  const [suiteRev, setSuiteRev] = useState('')
  const [repeats, setRepeats] = useState('1')
  const [mode, setMode] = useState<RunMode>('live')
  const [scope, setScope] = useState<RunScope>('all')
  const [selectionKeys, setSelectionKeys] = useState<string[]>([])
  const [basisId, setBasisId] = useState('')
  const [parentId, setParentId] = useState('')
  const [observationsJson, setObservationsJson] = useState('')
  const [fieldErrors, setFieldErrors] = useState<Partial<Record<RunField, string>>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [offset, setOffset] = useState(0)
  const [stateFilter, setStateFilter] = useState<RunState | ''>('')
  const pendingKeyRef = useRef<{ body: string; key: string } | null>(null)

  const targets = useQuery({
    queryKey: ['targets'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/targets', { params: { query: { limit: 100 } } })),
  })

  const suites = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
  })

  const targetGroups = useMemo(
    () => groupRevisions(targets.data?.items ?? []),
    [targets.data],
  )
  const suiteGroups = useMemo(() => groupRevisions(suites.data?.items ?? []), [suites.data])
  const targetIds = useMemo(() => Array.from(targetGroups.keys()), [targetGroups])
  const suiteIds = useMemo(() => Array.from(suiteGroups.keys()), [suiteGroups])

  const effectiveTargetId = targetGroups.has(targetId) ? targetId : (targetIds[0] ?? '')
  const effectiveTargetRevisions = targetGroups.get(effectiveTargetId) ?? []
  const effectiveTargetRev = effectiveTargetRevisions.some(
    (revision) => String(revision.rev) === targetRev,
  )
    ? targetRev
    : String(latestRevOf(effectiveTargetRevisions) ?? '')
  const effectiveSuiteId = suiteGroups.has(suiteId) ? suiteId : (suiteIds[0] ?? '')
  const effectiveSuiteRevisions = suiteGroups.get(effectiveSuiteId) ?? []
  const effectiveSuiteRev = effectiveSuiteRevisions.some(
    (revision) => String(revision.rev) === suiteRev,
  )
    ? suiteRev
    : String(latestRevOf(effectiveSuiteRevisions) ?? '')

  const selectedSuite = useMemo(() => {
    const revisions = suiteGroups.get(effectiveSuiteId) ?? []
    return revisions.find((revision) => String(revision.rev) === effectiveSuiteRev) ?? null
  }, [suiteGroups, effectiveSuiteId, effectiveSuiteRev])

  const suiteRows = useMemo<SelectionRow[]>(() => {
    if (!selectedSuite) {
      return []
    }
    return selectedSuite.spec.cases.flatMap((testCase) =>
      testCase.rows.map((row) => ({
        caseId: testCase.id,
        rowId: row.id,
        caseName: testCase.name,
        rowSummary: rowSummaryOf(row.values),
      })),
    )
  }, [selectedSuite])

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

  const runOptions = useQuery({
    queryKey: ['runs', 'options'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/runs', { params: { query: { limit: 100 } } })),
  })

  const basisOptions = useMemo(
    () => (runOptions.data?.items ?? []).filter((run) => run.state === 'FINISHED'),
    [runOptions.data],
  )
  const parentOptions = useMemo(
    () =>
      (runOptions.data?.items ?? []).filter(
        (run) =>
          run.state === 'FINISHED' &&
          run.target.id === effectiveTargetId &&
          String(run.target.rev) === effectiveTargetRev &&
          run.suite.id === effectiveSuiteId &&
          String(run.suite.rev) === effectiveSuiteRev &&
          run.mode === mode,
      ),
    [runOptions.data, effectiveTargetId, effectiveTargetRev, effectiveSuiteId, effectiveSuiteRev, mode],
  )
  const effectiveParentId = parentOptions.some((run) => run.id === parentId) ? parentId : ''
  const effectiveBasisId = basisOptions.some((run) => run.id === basisId) ? basisId : ''

  function clearFieldError(field: RunField) {
    setFieldErrors((prev) => {
      if (!(field in prev)) {
        return prev
      }
      const next = { ...prev }
      delete next[field]
      return next
    })
  }

  function focusField(field: RunField) {
    if (field === 'selection') {
      const target = document.getElementById(
        suiteRows.length > 0 ? 'run-selection-0' : 'run-selection',
      )
      target?.focus()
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

  function handleTargetChange(nextId: string) {
    setTargetId(nextId)
    clearFieldError('targetId')
    clearFieldError('targetRev')
    setParentId('')
    const revisions = targetGroups.get(nextId) ?? []
    const latest = latestRevOf(revisions)
    setTargetRev(latest === null ? '' : String(latest))
  }

  function handleSuiteChange(nextId: string) {
    setSuiteId(nextId)
    clearFieldError('suiteId')
    clearFieldError('suiteRev')
    clearFieldError('selection')
    setSelectionKeys([])
    setParentId('')
    const revisions = suiteGroups.get(nextId) ?? []
    const latest = latestRevOf(revisions)
    setSuiteRev(latest === null ? '' : String(latest))
  }

  function handleSuiteRevChange(nextRev: string) {
    setSuiteRev(nextRev)
    clearFieldError('suiteRev')
    clearFieldError('selection')
    setSelectionKeys([])
    setParentId('')
  }

  function handleParentChange(nextId: string) {
    setParentId(nextId)
    clearFieldError('parentId')
    const parent = parentOptions.find((run) => run.id === nextId)
    if (parent) {
      setRepeats(String(parent.repeats))
      clearFieldError('repeats')
    }
  }

  const createRun = useMutation({
    mutationFn: async ({ body, key }: { body: StartRun; key: string }) =>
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
    setFormError(null)

    const errors: Partial<Record<RunField, string>> = {}
    if (!effectiveTargetId) {
      errors.targetId = '请选择目标'
    }
    if (!effectiveTargetRev) {
      errors.targetRev = '请选择修订'
    }
    if (!effectiveSuiteId) {
      errors.suiteId = '请选择测试集'
    }
    if (!effectiveSuiteRev) {
      errors.suiteRev = '请选择修订'
    }
    const repeatsNumber = Number(repeats)
    if (!Number.isInteger(repeatsNumber) || repeatsNumber < 1 || repeatsNumber > 10) {
      errors.repeats = '重复次数必须是 1 到 10 之间的整数'
    }
    if (scope === 'selected' && selectionKeys.length === 0) {
      errors.selection = '请至少选择一行'
    }
    if (scope === 'failed' && !effectiveParentId) {
      errors.parentId = '请选择父运行'
    }
    let parsedObservations: Observation[] | null = null
    if (mode === 'import') {
      const trimmed = observationsJson.trim()
      if (!trimmed) {
        errors.observations = '请填写观测数据 JSON 数组'
      } else {
        try {
          const parsed: unknown = JSON.parse(trimmed)
          if (!Array.isArray(parsed)) {
            errors.observations = '观测数据必须是 JSON 数组'
          } else {
            parsedObservations = parsed as Observation[]
          }
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error)
          errors.observations = `观测数据不是合法 JSON：${detail}`
        }
      }
    }

    const firstField = (Object.keys(errors) as RunField[])[0]
    if (firstField) {
      setFieldErrors(errors)
      focusField(firstField)
      return
    }

    const body: StartRun = {
      target: { id: effectiveTargetId, rev: Number(effectiveTargetRev) },
      suite: { id: effectiveSuiteId, rev: Number(effectiveSuiteRev) },
      repeats: repeatsNumber,
      mode,
      scope,
    }
    if (scope === 'selected') {
      body.selection = selectionKeys
        .map((key) => {
          const matched = suiteRows.find((row) => `${row.caseId}/${row.rowId}` === key)
          if (matched) {
            return { case_id: matched.caseId, row_id: matched.rowId }
          }
          const slash = key.indexOf('/')
          return { case_id: key.slice(0, slash), row_id: key.slice(slash + 1) }
        })
        .sort(compareSelection)
    }
    if (effectiveBasisId) {
      body.basis_id = effectiveBasisId
    }
    if (scope === 'failed' && effectiveParentId) {
      body.parent_id = effectiveParentId
    }
    if (mode === 'import' && parsedObservations) {
      body.observations = parsedObservations
    }

    const bodyJson = JSON.stringify(body)
    if (!pendingKeyRef.current || pendingKeyRef.current.body !== bodyJson) {
      pendingKeyRef.current = { body: bodyJson, key: newIdempotencyKey() }
    }

    createRun.mutate({ body, key: pendingKeyRef.current.key })
  }

  const runItems = runs.data?.items ?? []
  const runsTotal = runs.data?.total ?? 0

  const renderRelated = (run: Run) =>
    run.basis_id || run.parent_id ? (
      <div className="flex flex-col gap-0.5">
        {run.basis_id && (
          <span className="whitespace-nowrap text-xs">
            基准 <RunLink runId={run.basis_id} short />
          </span>
        )}
        {run.parent_id && (
          <span className="whitespace-nowrap text-xs">
            父运行 <RunLink runId={run.parent_id} short />
          </span>
        )}
      </div>
    ) : (
      <span className="text-muted-foreground">—</span>
    )

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="运行"
        description="创建评测运行，查看执行进度、试验明细与结构化汇总。"
      />

      <Card>
        <CardHeader>
          <CardTitle>新建评测运行</CardTitle>
          <CardDescription>选择目标与测试集修订，设置执行范围与重复次数。</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-5">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={fieldErrors.targetId ? true : undefined}>
                <FieldLabel htmlFor="run-target-id">目标</FieldLabel>
                <NativeSelect
                  id="run-target-id"
                  className="w-full"
                  value={effectiveTargetId}
                  disabled={targetIds.length === 0}
                  aria-invalid={fieldErrors.targetId ? true : undefined}
                  aria-describedby={describedBy(
                    'run-target-id-description',
                    fieldErrors.targetId && 'run-target-id-error',
                  )}
                  onChange={(event) => handleTargetChange(event.target.value)}
                >
                  {targetIds.length === 0 && (
                    <NativeSelectOption value="" disabled>
                      {targets.isPending ? '加载中…' : '暂无目标'}
                    </NativeSelectOption>
                  )}
                  {targetIds.map((id) => (
                    <NativeSelectOption key={id} value={id}>
                      {id}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription id="run-target-id-description">
                  {targets.isPending
                    ? '正在加载目标列表…'
                    : targets.isError
                      ? '目标列表加载失败，请刷新页面重试。'
                      : targets.data && targetIds.length === 0
                        ? (
                            <>
                              还没有目标，先到
                              <Link to="/targets">目标页</Link>
                              创建。
                            </>
                          )
                        : '选择已有目标与修订。'}
                </FieldDescription>
                <FieldError id="run-target-id-error">{fieldErrors.targetId}</FieldError>
              </Field>

              <Field data-invalid={fieldErrors.targetRev ? true : undefined}>
                <FieldLabel htmlFor="run-target-rev">目标修订</FieldLabel>
                <NativeSelect
                  id="run-target-rev"
                  className="w-full"
                  value={effectiveTargetRev}
                  disabled={!effectiveTargetId}
                  aria-invalid={fieldErrors.targetRev ? true : undefined}
                  aria-describedby={describedBy(
                    fieldErrors.targetRev && 'run-target-rev-error',
                  )}
                  onChange={(event) => {
                    setTargetRev(event.target.value)
                    clearFieldError('targetRev')
                    setParentId('')
                  }}
                >
                  {effectiveTargetRevisions.map((revision) => {
                    const latest = latestRevOf(effectiveTargetRevisions)
                    return (
                      <NativeSelectOption key={revision.rev} value={String(revision.rev)}>
                        {`v${revision.rev}${revision.rev === latest ? '（最新）' : ''}`}
                      </NativeSelectOption>
                    )
                  })}
                </NativeSelect>
                <FieldError id="run-target-rev-error">{fieldErrors.targetRev}</FieldError>
              </Field>

              <Field data-invalid={fieldErrors.suiteId ? true : undefined}>
                <FieldLabel htmlFor="run-suite-id">测试集</FieldLabel>
                <NativeSelect
                  id="run-suite-id"
                  className="w-full"
                  value={effectiveSuiteId}
                  disabled={suiteIds.length === 0}
                  aria-invalid={fieldErrors.suiteId ? true : undefined}
                  aria-describedby={describedBy(
                    'run-suite-id-description',
                    fieldErrors.suiteId && 'run-suite-id-error',
                  )}
                  onChange={(event) => handleSuiteChange(event.target.value)}
                >
                  {suiteIds.length === 0 && (
                    <NativeSelectOption value="" disabled>
                      {suites.isPending ? '加载中…' : '暂无测试集'}
                    </NativeSelectOption>
                  )}
                  {suiteIds.map((id) => (
                    <NativeSelectOption key={id} value={id}>
                      {id}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <FieldDescription id="run-suite-id-description">
                  {suites.isPending
                    ? '正在加载测试集列表…'
                    : suites.isError
                      ? '测试集列表加载失败，请刷新页面重试。'
                      : suites.data && suiteIds.length === 0
                        ? (
                            <>
                              还没有测试集，先到
                              <Link to="/suites">测试集页</Link>
                              创建。
                            </>
                          )
                        : '选择已有测试集与修订。'}
                </FieldDescription>
                <FieldError id="run-suite-id-error">{fieldErrors.suiteId}</FieldError>
              </Field>

              <Field data-invalid={fieldErrors.suiteRev ? true : undefined}>
                <FieldLabel htmlFor="run-suite-rev">测试集修订</FieldLabel>
                <NativeSelect
                  id="run-suite-rev"
                  className="w-full"
                  value={effectiveSuiteRev}
                  disabled={!effectiveSuiteId}
                  aria-invalid={fieldErrors.suiteRev ? true : undefined}
                  aria-describedby={describedBy(
                    fieldErrors.suiteRev && 'run-suite-rev-error',
                  )}
                  onChange={(event) => handleSuiteRevChange(event.target.value)}
                >
                  {effectiveSuiteRevisions.map((revision) => {
                    const latest = latestRevOf(effectiveSuiteRevisions)
                    return (
                      <NativeSelectOption key={revision.rev} value={String(revision.rev)}>
                        {`v${revision.rev}${revision.rev === latest ? '（最新）' : ''}`}
                      </NativeSelectOption>
                    )
                  })}
                </NativeSelect>
                <FieldError id="run-suite-rev-error">{fieldErrors.suiteRev}</FieldError>
              </Field>
            </FieldGroup>

            <FieldGroup className="grid gap-4 sm:grid-cols-3">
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
                  aria-describedby={describedBy(fieldErrors.repeats && 'run-repeats-error')}
                  onChange={(event) => {
                    setRepeats(event.target.value)
                    clearFieldError('repeats')
                  }}
                />
                <FieldError id="run-repeats-error">{fieldErrors.repeats}</FieldError>
              </Field>

              <Field>
                <FieldLabel htmlFor="run-mode">模式</FieldLabel>
                <NativeSelect
                  id="run-mode"
                  className="w-full"
                  value={mode}
                  onChange={(event) => {
                    setMode(event.target.value as RunMode)
                    clearFieldError('observations')
                    setParentId('')
                  }}
                >
                  <NativeSelectOption value="live">实时</NativeSelectOption>
                  <NativeSelectOption value="import">导入</NativeSelectOption>
                </NativeSelect>
              </Field>

              <Field data-invalid={fieldErrors.scope ? true : undefined}>
                <FieldLabel htmlFor="run-scope">范围</FieldLabel>
                <NativeSelect
                  id="run-scope"
                  className="w-full"
                  value={scope}
                  aria-invalid={fieldErrors.scope ? true : undefined}
                  aria-describedby={describedBy(fieldErrors.scope && 'run-scope-error')}
                  onChange={(event) => {
                    const next = event.target.value as RunScope
                    setScope(next)
                    clearFieldError('scope')
                    clearFieldError('selection')
                    clearFieldError('parentId')
                    if (next !== 'failed') {
                      setParentId('')
                    }
                  }}
                >
                  <NativeSelectOption value="all">全部</NativeSelectOption>
                  <NativeSelectOption value="selected">选定行</NativeSelectOption>
                  <NativeSelectOption value="failed">失败复跑</NativeSelectOption>
                </NativeSelect>
                <FieldError id="run-scope-error">{fieldErrors.scope}</FieldError>
              </Field>
            </FieldGroup>

            {scope === 'selected' && (
              <Field data-invalid={fieldErrors.selection ? true : undefined}>
                <FieldLabel htmlFor="run-selection">选择用例行（必选）</FieldLabel>
                <FieldDescription id="run-selection-description">
                  {selectedSuite ? (
                    <span className="font-mono">{`${effectiveSuiteId}@${effectiveSuiteRev}`}</span>
                  ) : (
                    '请先选择测试集与修订。'
                  )}
                </FieldDescription>
                <div
                  id="run-selection"
                  tabIndex={-1}
                  aria-invalid={fieldErrors.selection ? true : undefined}
                  aria-describedby={describedBy(
                    'run-selection-description',
                    fieldErrors.selection && 'run-selection-error',
                  )}
                  className="max-h-56 overflow-auto rounded-lg border p-2"
                >
                  {suites.isPending ? (
                    <p className="px-2 py-1.5 text-sm text-muted-foreground">正在加载测试集列表…</p>
                  ) : !selectedSuite ? (
                    <p className="px-2 py-1.5 text-sm text-muted-foreground">请先选择测试集修订。</p>
                  ) : suiteRows.length === 0 ? (
                    <EmptyState title="该测试集修订没有可选用例行" compact />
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
                <FieldError id="run-selection-error">{fieldErrors.selection}</FieldError>
              </Field>
            )}

            {mode === 'import' && (
              <Field data-invalid={fieldErrors.observations ? true : undefined}>
                <FieldLabel htmlFor="run-observations">
                  观测数据 JSON 数组（必选）
                </FieldLabel>
                <FieldDescription id="run-observations-description">
                  导入模式需要提供每次试验的观测记录，数组元素包含 case_id、row_id、rep、source_id、facts。
                </FieldDescription>
                <Textarea
                  id="run-observations"
                  value={observationsJson}
                  spellCheck={false}
                  aria-invalid={fieldErrors.observations ? true : undefined}
                  aria-describedby={describedBy(
                    'run-observations-description',
                    fieldErrors.observations && 'run-observations-error',
                  )}
                  onChange={(event) => {
                    setObservationsJson(event.target.value)
                    clearFieldError('observations')
                  }}
                  placeholder={
                    '[{"case_id": "approval", "row_id": "low", "rep": 1, "source_id": "s1", "facts": {}}]'
                  }
                  className="min-h-36 resize-y font-mono text-xs leading-relaxed"
                />
                <FieldError id="run-observations-error">{fieldErrors.observations}</FieldError>
              </Field>
            )}

            <Separator />

            <div className="flex flex-col gap-4">
              <p className="text-xs text-muted-foreground">关联运行用于对比或复跑，按需填写。</p>
              <FieldGroup className="grid gap-4 sm:grid-cols-2">
                <Field data-invalid={fieldErrors.basisId ? true : undefined}>
                  <FieldLabel htmlFor="run-basis-id">基准运行（可选）</FieldLabel>
                  <NativeSelect
                    id="run-basis-id"
                    className="w-full"
                    value={effectiveBasisId}
                    aria-invalid={fieldErrors.basisId ? true : undefined}
                    aria-describedby={describedBy(
                      'run-basis-id-description',
                      fieldErrors.basisId && 'run-basis-id-error',
                    )}
                    onChange={(event) => {
                      setBasisId(event.target.value)
                      clearFieldError('basisId')
                    }}
                  >
                    <NativeSelectOption value="">不选择基准</NativeSelectOption>
                    {basisOptions.map((run) => (
                      <NativeSelectOption key={run.id} value={run.id}>
                        {`${shortId(run.id)} · ${run.target.id}@${run.target.rev} / ${run.suite.id}@${run.suite.rev} · ${formatMs(run.created_ms)}`}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription id="run-basis-id-description">
                    选择一次已结束的运行作为对比基准。
                  </FieldDescription>
                  <FieldError id="run-basis-id-error">{fieldErrors.basisId}</FieldError>
                </Field>

                {scope === 'failed' && (
                  <Field data-invalid={fieldErrors.parentId ? true : undefined}>
                    <FieldLabel htmlFor="run-parent-id">父运行（必选）</FieldLabel>
                    <NativeSelect
                      id="run-parent-id"
                      className="w-full"
                      value={effectiveParentId}
                      aria-invalid={fieldErrors.parentId ? true : undefined}
                      aria-describedby={describedBy(
                        'run-parent-id-description',
                        parentOptions.length === 0 && 'run-parent-id-empty',
                        fieldErrors.parentId && 'run-parent-id-error',
                      )}
                      onChange={(event) => handleParentChange(event.target.value)}
                    >
                      <NativeSelectOption value="">请选择父运行</NativeSelectOption>
                      {parentOptions.map((run) => (
                        <NativeSelectOption key={run.id} value={run.id}>
                          {`${shortId(run.id)} · ${formatMs(run.created_ms)}`}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                    <FieldDescription id="run-parent-id-description">
                      仅列出同目标、同测试集修订、同模式且已结束的运行。
                    </FieldDescription>
                    {parentOptions.length === 0 && (
                      <FieldDescription id="run-parent-id-empty">
                        当前条件下没有可作为父运行的已结束运行。
                      </FieldDescription>
                    )}
                    <FieldError id="run-parent-id-error">{fieldErrors.parentId}</FieldError>
                  </Field>
                )}
              </FieldGroup>
            </div>

            <div>
              <Button type="submit" disabled={createRun.isPending}>
                {createRun.isPending && <Spinner data-icon="inline-start" />}
                开始运行
              </Button>
            </div>
          </form>
          {formError && <ErrorAlert className="mt-3">{formError}</ErrorAlert>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>运行列表</CardTitle>
          <CardDescription>进行中的运行每 2 秒自动刷新状态。</CardDescription>
          <CardAction>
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
                stateFilter ? '调整状态筛选或新建一次运行。' : '使用上方表单创建第一次运行。'
              }
            />
          )}
          {runs.data && runItems.length > 0 && (
            <>
              <div className="hidden md:block">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>运行</TableHead>
                      <TableHead>目标 / 测试集</TableHead>
                      <TableHead>模式 / 范围</TableHead>
                      <TableHead>状态</TableHead>
                      <TableHead>进度</TableHead>
                      <TableHead>创建时间</TableHead>
                      <TableHead>关联</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {runItems.map((run) => (
                      <TableRow key={run.id}>
                        <TableCell>
                          <div className="flex items-center gap-1">
                            <RunLink runId={run.id} short className="font-medium" />
                            <CopyButton value={run.id} label="复制运行 ID" />
                          </div>
                        </TableCell>
                        <TableCell className="max-w-44 font-mono text-xs">
                          <div
                            className="max-w-44 truncate"
                            title={`${run.target.id}@${run.target.rev}`}
                          >
                            {run.target.id}@{run.target.rev}
                          </div>
                          <div
                            className="max-w-44 truncate text-muted-foreground"
                            title={`${run.suite.id}@${run.suite.rev}`}
                          >
                            {run.suite.id}@{run.suite.rev}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-nowrap">
                          {`${modeLabels[run.mode]} · ${scopeLabels[run.scope]}`}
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
                        <TableCell>{renderRelated(run)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>

              <div className="flex flex-col gap-3 md:hidden">
                {runItems.map((run) => (
                  <div key={run.id} className="rounded-lg border p-3">
                    <div className="flex items-center justify-between gap-2">
                      <RunLink runId={run.id} short className="font-medium" />
                      <StatusBadge meta={runStateMeta} code={run.state} />
                    </div>
                    <div className="mt-2 flex flex-col gap-1 text-xs">
                      <div className="font-mono text-muted-foreground">
                        {run.target.id}@{run.target.rev}
                      </div>
                      <div className="font-mono text-muted-foreground">
                        {run.suite.id}@{run.suite.rev}
                      </div>
                      <div>{`${modeLabels[run.mode]} · ${scopeLabels[run.scope]}`}</div>
                      <div className="tabular-nums">
                        {run.settled} / {run.expected}
                        <span className="text-muted-foreground">
                          {' · '}
                          {formatMs(run.created_ms)}
                        </span>
                      </div>
                      {(run.basis_id || run.parent_id) && renderRelated(run)}
                    </div>
                  </div>
                ))}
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
