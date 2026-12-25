import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { ChevronRightIcon, DownloadIcon, XIcon } from 'lucide-react'
import {
  Fragment,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { EvidenceMediaList } from '@/components/evidence-media'
import {
  FindingCreateForm,
  FindingPanel,
  RegressionCollectForm,
  clearAssociationFailure,
  ensureRetestAssociation,
  readAssociationFailure,
} from '@/components/finding-panel'
import { BrowserLivePanel } from '@/components/live-view'
import { PageHeader } from '@/components/page-header'
import { RetestRequest } from '@/components/retest-request'
import { ReturnToRuns, RunLink } from '@/components/run-link'
import { runOutcomeNextStep } from '@/components/run-outcome'
import { StatusBadge } from '@/components/status-badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import { Badge } from '@/components/ui/badge'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { Button, buttonVariants } from '@/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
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
import type { RegressionOrigin } from '@/lib/collect-regression'
import { ID_PATTERN } from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'
import {
  activePollInterval,
  attemptStateMeta,
  checkStatusMeta,
  countHelp,
  decisionMeta,
  isActive,
  reasonLabel,
  reasonLabels,
  rowStateMeta,
  runStateMeta,
  selectionLabel,
  executionModeLabel,
  sourceLabel,
  trialStateMeta,
  verdictMeta,
  type Run,
  type Stability,
  type Verdict,
} from '@/lib/run-status'
import { cn } from '@/lib/utils'

type Counts = components['schemas']['Counts']
type Summary = components['schemas']['Summary']
type TrialDetail = components['schemas']['TrialDetail']
type GateDecision = components['schemas']['GateDecision']
type CompareResult = components['schemas']['CompareResult']
type Comparison = components['schemas']['Comparison']
type Delta = components['schemas']['Delta']
type RuleEvidence = components['schemas']['RuleEvidence']
type RunListItem = components['schemas']['RunListItem']
type Trial = components['schemas']['Trial']
type LiveRunRequest = components['schemas']['LiveRunRequest']

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `key-${Date.now()}-${Math.random().toString(36).slice(2)}`
}

type RunDetailSearch = {
  associateFailed?: boolean
  findingId?: string
}

export const Route = createFileRoute('/runs/$runId')({
  validateSearch: ({ associateFailed, findingId }): RunDetailSearch => {
    if (
      associateFailed !== true ||
      typeof findingId !== 'string' ||
      !ID_PATTERN.test(findingId)
    ) {
      return {}
    }
    return { associateFailed: true, findingId }
  },
  component: RunDetailRoute,
})

const TRIALS_PAGE_SIZE = 50

const VERDICT_FILTERS: Array<{ value: Verdict | 'ALL'; label: string }> = [
  { value: 'ALL', label: '全部' },
  { value: 'PASS', label: '通过' },
  { value: 'FAIL', label: '失败' },
  { value: 'UNKNOWN', label: '无法判定' },
]

const OUTCOME_FIELDS = [
  { key: 'passed', label: '通过', hint: countHelp.passed, color: 'text-success' },
  { key: 'failed', label: '失败', hint: countHelp.failed, color: 'text-destructive' },
  { key: 'unknown', label: '无法判定', hint: countHelp.unknown, color: 'text-warning' },
  { key: 'blocked', label: '关键项阻断', hint: countHelp.blocked, color: 'text-destructive' },
] as const

const TOTAL_FIELDS: Array<{ key: keyof Counts; label: string; hint: string }> = [
  { key: 'planned', label: '计划次数', hint: countHelp.planned },
  ...OUTCOME_FIELDS,
  { key: 'stable', label: '全部通过样例', hint: countHelp.stable },
  { key: 'rows', label: '样例数', hint: countHelp.rows },
]

function formatValue(value: unknown): string {
  if (value === undefined) {
    return '—'
  }
  if (value === null) {
    return 'null'
  }
  if (typeof value === 'string') {
    return value
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function formatFacts(facts: Record<string, unknown> | undefined): string {
  const entries = Object.entries(facts ?? {})
  if (entries.length === 0) {
    return '—'
  }
  return entries.map(([key, value]) => `${key}=${formatValue(value)}`).join('；')
}

const comparisonReasonLabels: Record<string, string> = {
  WINDOW_UNKNOWN: '观察窗口未核实',
  WINDOW_INCOMPLETE: '观察窗口不完整',
  CONTRADICTORY_EVIDENCE: '事实与缺证声明矛盾',
  MISSING_SOURCE: '缺少必需来源记录',
}

function ReasonValue({ code }: { code: string | null | undefined }) {
  if (!code) {
    return <>—</>
  }
  const label = Object.hasOwn(reasonLabels, code)
    ? reasonLabels[code]
    : Object.hasOwn(comparisonReasonLabels, code)
      ? comparisonReasonLabels[code]
      : undefined
  if (!label) {
    return <>{code}</>
  }
  return (
    <span title={`${label}（${code}）`}>
      {label}（<span className="font-mono">{code}</span>）
    </span>
  )
}

function trialDisplay(trial: Trial): { label: string | null; expected: string; actual: string } {
  const rawLabel = trial.row?.values.label
  const label = typeof rawLabel === 'string' && rawLabel ? rawLabel : null
  const checks = trial.result?.checks ?? []
  const primary = checks.find((check) => !check.id.startsWith('sys_')) ?? checks[0]
  const actual = primary?.actual
  return {
    label,
    expected: primary && primary.expected !== null ? formatValue(primary.expected) : '—',
    actual: actual === undefined || actual === null ? '—' : formatValue(actual),
  }
}

function reportPending(error: unknown) {
  return isApiError(error) && error.code === 'REPORT_PENDING'
}

function RunDetailRoute() {
  const { runId } = Route.useParams()
  return <RunDetailPage key={runId} runId={runId} />
}

function RunDetailPage({ runId }: { runId: string }) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const search = Route.useSearch()

  const [verdictFilter, setVerdictFilter] = useState<Verdict | 'ALL'>('ALL')
  const [offset, setOffset] = useState(0)
  const [selectedTrialId, setSelectedTrialId] = useState<string | null>(null)
  const [cancelOpen, setCancelOpen] = useState(false)
  const detailRef = useRef<HTMLDivElement | null>(null)
  const rerunKeyRef = useRef<{ body: string; key: string } | null>(null)

  useEffect(() => {
    if (!selectedTrialId) {
      return
    }
    const frame = requestAnimationFrame(() => {
      detailRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedTrialId])

  const runQuery = useQuery({
    queryKey: ['runs', runId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs/{run_id}', { params: { path: { run_id: runId } } }),
      ),
    retry: false,
    refetchInterval: (query) => {
      const state = query.state.data?.state
      return state && isActive(state) ? activePollInterval() : false
    },
    refetchIntervalInBackground: true,
  })

  const associateFinding = useQuery({
    queryKey: ['findings', 'prefill', search.findingId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/findings/{finding_id}', {
          params: { path: { finding_id: search.findingId ?? '' } },
        }),
      ),
    enabled: Boolean(search.associateFailed && search.findingId),
    retry: false,
  })
  const linkedRetest = associateFinding.data?.retests.find((retest) => retest.run_id === runId)
  const [associationError, setAssociationError] = useState<string | null>(() =>
    search.associateFailed && search.findingId
      ? readAssociationFailure(search.findingId, runId)
      : null,
  )
  const retryAssociation = useMutation({
    mutationFn: async () => {
      if (!search.findingId) throw new Error('缺少测试问题编号，无法重试关联')
      return ensureRetestAssociation(search.findingId, runId)
    },
    onSuccess: ({ finding }) => {
      if (search.findingId) clearAssociationFailure(search.findingId, runId)
      setAssociationError(null)
      void queryClient.invalidateQueries({ queryKey: ['findings'] })
      void queryClient.invalidateQueries({ queryKey: ['runs'] })
      void navigate({
        to: '/runs/$runId',
        params: { runId: finding.origin.run_id },
        search: {},
      })
    },
    onError: (error) => {
      setAssociationError(formatApiError(error))
    },
  })

  useEffect(() => {
    if (search.associateFailed && search.findingId && linkedRetest) {
      clearAssociationFailure(search.findingId, runId)
    }
  }, [linkedRetest, runId, search.associateFailed, search.findingId])

  const run = runQuery.data
  const active = run !== undefined && isActive(run.state)
  const terminal = run !== undefined && !active
  const liveBrowser =
    run !== undefined && run.source.kind === 'live' && run.execution_mode === 'browser'
  const liveActive = run?.state === 'QUEUED' || run?.state === 'RUNNING'

  useEffect(() => {
    if (!terminal) {
      return
    }
    void queryClient.invalidateQueries({ queryKey: ['runs', runId, 'trials'] })
  }, [queryClient, runId, terminal])

  const summaryQuery = useQuery({
    queryKey: ['runs', runId, 'summary'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs/{run_id}/summary', { params: { path: { run_id: runId } } }),
      ),
    enabled: terminal,
    retry: false,
    refetchInterval: (query) =>
      reportPending(query.state.error) ? activePollInterval() : false,
    refetchIntervalInBackground: true,
  })

  const gateQuery = useRunGate(runId, terminal)

  const cancelRun = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/runs/{run_id}/cancel', { params: { path: { run_id: runId } } }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(['runs', runId], updated)
      void queryClient.invalidateQueries({ queryKey: ['runs'], exact: true })
    },
    onSettled: () => {
      setCancelOpen(false)
    },
  })

  const rerunRun = useMutation({
    mutationFn: async ({ body, key }: { body: LiveRunRequest; key: string }) =>
      unwrap(
        await api.POST('/api/v1/runs', {
          params: { header: { 'Idempotency-Key': key } },
          body,
        }),
      ),
    onSuccess: (newRun) => {
      rerunKeyRef.current = null
      void queryClient.invalidateQueries({ queryKey: ['runs'] })
      void navigate({ to: '/runs/$runId', params: { runId: newRun.id } })
    },
  })

  function handleRerun() {
    if (!run || run.source.kind !== 'live') return
    const body: LiveRunRequest = {
      system_id: run.system.id,
      build_id: run.build.id,
      suite: { id: run.suite.id, version: run.suite.version },
      repeats: run.repeats,
      selection: run.selection,
    }
    if (run.execution_mode === 'browser' && run.target) body.target_id = run.target.id
    const bodyJson = JSON.stringify(body)
    if (!rerunKeyRef.current || rerunKeyRef.current.body !== bodyJson) {
      rerunKeyRef.current = { body: bodyJson, key: newIdempotencyKey() }
    }
    rerunRun.mutate({ body, key: rerunKeyRef.current.key })
  }

  const trialsQuery = useQuery({
    queryKey: ['runs', runId, 'trials', verdictFilter, offset],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs/{run_id}/trials', {
          params: {
            path: { run_id: runId },
            query: {
              limit: TRIALS_PAGE_SIZE,
              offset,
              verdict: verdictFilter === 'ALL' ? undefined : verdictFilter,
            },
          },
        }),
      ),
    enabled: run !== undefined,
    refetchInterval: () => (active ? activePollInterval() : false),
    refetchIntervalInBackground: true,
  })

  function changeVerdictFilter(next: Verdict | 'ALL') {
    setVerdictFilter(next)
    setOffset(0)
    setSelectedTrialId(null)
  }

  function toggleTrial(trialId: string) {
    setSelectedTrialId((prev) => (prev === trialId ? null : trialId))
  }

  function handleTrialRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, trialId: string) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      toggleTrial(trialId)
    }
  }

  const trialsTotal = trialsQuery.data?.total ?? 0
  const safeRunId = encodeURIComponent(runId)
  const cancelling = cancelRun.isPending || run?.state === 'CANCELLING'

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="测试运行"
        description={
          <span className="inline-flex items-center gap-1">
            <span className="font-mono text-xs">{runId}</span>
            <CopyButton value={runId} label="复制运行 ID" />
          </span>
        }
        actions={
          <>
            {run && active && (
              <AlertDialog open={cancelOpen} onOpenChange={setCancelOpen}>
                <AlertDialogTrigger asChild>
                  <Button type="button" variant="destructive" disabled={cancelling}>
                    {cancelling && <Spinner data-icon="inline-start" />}
                    {cancelling ? '取消中…' : '取消运行'}
                  </Button>
                </AlertDialogTrigger>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>取消这次运行？</AlertDialogTitle>
                    <AlertDialogDescription>
                      运行 <span className="font-mono">{runId}</span>{' '}
                      将中止执行的浏览器会话，取消后不再启动新动作；已观察到的事实会保留在样例测试中。此操作不可撤销。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel disabled={cancelRun.isPending}>继续运行</AlertDialogCancel>
                    <AlertDialogAction
                      className={buttonVariants({ variant: 'destructive' })}
                      disabled={cancelRun.isPending}
                      onClick={(event) => {
                        event.preventDefault()
                        cancelRun.mutate()
                      }}
                    >
                      {cancelRun.isPending ? '正在取消…' : '确认取消'}
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            )}
            {run && terminal && run.source.kind === 'live' && (
              <Button
                type="button"
                variant="outline"
                disabled={rerunRun.isPending}
                onClick={handleRerun}
              >
                {rerunRun.isPending && <Spinner data-icon="inline-start" />}
                重新运行
              </Button>
            )}
            <ReturnToRuns />
          </>
        }
      />

      {search.associateFailed && associateFinding.isPending && (
        <LoadingState label="核对测试问题关联状态…" />
      )}
      {search.associateFailed && associateFinding.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void associateFinding.refetch()}
            >
              重试读取
            </Button>
          }
        >
          核对测试问题关联状态失败：{formatApiError(associateFinding.error)}。不会重新创建运行。
        </ErrorAlert>
      )}
      {search.associateFailed && associateFinding.data && linkedRetest && (
        <Alert>
          <AlertTitle>该运行已关联到测试问题</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
            <span>
              已确认测试问题“{associateFinding.data.title}”与本次运行的关系，不会重复创建运行或关系。
            </span>
            <Button variant="outline" size="sm" asChild>
              <Link to="/runs/$runId" params={{ runId: associateFinding.data.origin.run_id }}>
                返回原问题
              </Link>
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {search.associateFailed && associateFinding.data && !linkedRetest && (
        <ErrorAlert
          action={
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={retryAssociation.isPending}
                onClick={() => retryAssociation.mutate()}
              >
                {retryAssociation.isPending && <Spinner data-icon="inline-start" />}
                重试关联
              </Button>
              <Button variant="outline" size="sm" asChild>
                <Link to="/runs/$runId" params={{ runId: associateFinding.data.origin.run_id }}>
                  返回原问题
                </Link>
              </Button>
            </div>
          }
        >
          新运行已创建，但自动关联到测试问题失败，本次运行状态不受影响。只重试关联，不会重新创建运行。
          {associationError ? ` 原因：${associationError}` : ''}
        </ErrorAlert>
      )}
      {cancelRun.isError && (
        <ErrorAlert>取消失败：{formatApiError(cancelRun.error)}</ErrorAlert>
      )}
      {rerunRun.isError && (
        <ErrorAlert>重新运行失败：{formatApiError(rerunRun.error)}</ErrorAlert>
      )}

      {runQuery.isPending && <LoadingState />}
      {runQuery.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void runQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载失败：{formatApiError(runQuery.error)}
        </ErrorAlert>
      )}

      {run && (
        <>
          <Card>
            <CardHeader className="flex flex-wrap justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-2">
                {terminal ? <RunGate gateQuery={gateQuery} /> : <CardTitle>运行进度</CardTitle>}
                <CardDescription className="break-all">
                  {run.system.name} / {run.build.build} · {run.suite.name} v{run.suite.version}
                </CardDescription>
              </div>
              {summaryQuery.data && (
                <CardAction>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" size="sm" asChild>
                      <a
                        href={`/api/v1/runs/${safeRunId}/reports/test`}
                        download={`${runId}-test-report.md`}
                      >
                        下载测试报告（单次）
                        <DownloadIcon data-icon="inline-end" />
                      </a>
                    </Button>
                    <Button variant="outline" size="sm" asChild>
                      <a
                        href={`/api/v1/runs/${safeRunId}/reports/analysis`}
                        download={`${runId}-analysis-report.md`}
                      >
                        下载分析报告（单次）
                        <DownloadIcon data-icon="inline-end" />
                      </a>
                    </Button>
                  </div>
                </CardAction>
              )}
            </CardHeader>
            <CardContent className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                <span className="flex items-center gap-1.5">
                  执行状态 <StatusBadge meta={runStateMeta} code={run.state} />
                </span>
                <span className="tabular-nums">进度 {run.settled} / {run.expected}</span>
                <span>范围 {selectionLabel(run.selection)}</span>
              </div>
              {run.selection.kind !== 'all' && (
                <Alert className="border-warning/30">
                  <AlertTitle className="text-warning">
                    {run.selection.kind === 'failed'
                      ? '复测失败样例不能代替全量测试'
                      : '指定样例属于局部范围'}
                  </AlertTitle>
                  <AlertDescription>
                    {run.selection.kind === 'failed'
                      ? '本次只复测原运行中失败过的样例，结论仅适用于复测结果；通过后仍需运行全量测试。'
                      : '指定样例即使选全也属于局部；本次结论只适用于所选样例，不能代替全量测试。'}
                  </AlertDescription>
                </Alert>
              )}
              {run.state === 'CANCELLING' && (
                <Alert className="border-warning/30">
                  <AlertTitle className="text-warning">正在取消运行</AlertTitle>
                  <AlertDescription>
                    取消意图已保存，正在中止执行的浏览器会话；不再启动新动作，已观察到的事实会保留。
                  </AlertDescription>
                </Alert>
              )}
              {run.state === 'CANCELLED' && (
                <Alert>
                  <AlertTitle>运行已取消</AlertTitle>
                  <AlertDescription>
                    取消前已观察到的事实与无法判定的结果已保留在样例测试明细中；可查看原因或使用相同条件重新运行。
                  </AlertDescription>
                </Alert>
              )}
              {summaryQuery.data && summaryQuery.data.totals.unknown > 0 && (
                <Alert className="border-warning/30">
                  <AlertTitle className="text-warning">存在无法判定的样例测试</AlertTitle>
                  <AlertDescription>
                    未执行、未读到或执行器失联的部分记为无法判定，不视为业务失败或通过。可查看各样例测试原因后重新运行。
                  </AlertDescription>
                </Alert>
              )}
              {summaryQuery.data &&
                typeof summaryQuery.data.unknown_checks === 'number' &&
                summaryQuery.data.unknown_checks > 0 && (
                  <Alert className="border-warning/30">
                    <AlertTitle className="text-warning">存在缺证检查项</AlertTitle>
                    <AlertDescription>
                      本次运行有 {summaryQuery.data.unknown_checks}{' '}
                      项检查缺少必要证据。即使样例测试已因其他检查失败，也需在修复失败项的同时补充证据；请在
                      <a href="#trials" className="mx-1 font-medium underline underline-offset-4">
                        样例测试列表
                      </a>
                      展开带“缺证检查项”标记的样例定位具体检查项。
                    </AlertDescription>
                  </Alert>
                )}
              {!terminal && (
                <p className="text-sm text-muted-foreground">
                  运行尚未结束，进入终态后自动加载汇总与报告。
                </p>
              )}
              {terminal && summaryQuery.isPending && <LoadingState label="加载汇总…" />}
              {terminal &&
                summaryQuery.isError &&
                (reportPending(summaryQuery.error) ? (
                  <LoadingState label="报告生成中，正在等待…" />
                ) : (
                  <ErrorAlert
                    action={
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => void summaryQuery.refetch()}
                      >
                        重试
                      </Button>
                    }
                  >
                    汇总加载失败：{formatApiError(summaryQuery.error)}
                  </ErrorAlert>
                ))}
              {summaryQuery.data && (
                <>
                  <RunResultSummary
                    run={run}
                    summary={summaryQuery.data}
                    gate={gateQuery.data}
                  />
                  <SummaryView summary={summaryQuery.data} />
                </>
              )}
              <details open={active}>
                <summary className="cursor-pointer text-sm font-medium">基本信息</summary>
                <dl className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  <Meta label="被测对象">
                    <span className="text-sm">{run.system.name}</span>{' '}
                    <span className="font-mono text-xs text-muted-foreground">
                      {run.system.id}
                    </span>
                  </Meta>
                  <Meta label="被测版本">
                    <span className="text-sm">{run.build.build}</span>{' '}
                    <span className="font-mono text-xs text-muted-foreground">
                      {run.build.commit ?? run.build.id}
                    </span>
                  </Meta>
                  <Meta label="执行方式">
                    {run.execution_mode ? (
                      <>
                        <span className="text-sm">{executionModeLabel(run.execution_mode)}</span>{' '}
                        <span className="font-mono text-xs text-muted-foreground">
                          {run.execution_mode}
                        </span>
                      </>
                    ) : (
                      '—'
                    )}
                  </Meta>
                  {run.target && (
                    <Meta label="访问入口">
                      <span className="text-sm">{run.target.name ?? run.target.id}</span>{' '}
                      <span className="font-mono text-xs text-muted-foreground">
                        {run.target.id}
                      </span>
                      {run.target.entry_url && (
                        <div className="mt-1 font-mono text-xs text-muted-foreground">
                          {run.target.entry_url}
                        </div>
                      )}
                    </Meta>
                  )}
                  <Meta label="测试集">
                    <span className="text-sm">{run.suite.name}</span>{' '}
                    <span className="font-mono text-xs text-muted-foreground">
                      {run.suite.id}
                    </span>
                  </Meta>
                  <Meta label="测试集版本">
                    <span className="font-mono text-xs">v{run.suite.version}</span>
                  </Meta>
                  <Meta label="运行来源">{sourceLabel(run.source)}</Meta>
                  {run.selection.kind === 'failed' && (
                    <Meta label="原运行">
                      <RunLink runId={run.selection.parent_run_id} short />
                    </Meta>
                  )}
                  <Meta label="重复次数">{run.repeats}</Meta>
                  <Meta label="创建时间">{formatMs(run.created_ms)}</Meta>
                  <Meta label="结束时间">{formatMs(run.ended_ms)}</Meta>
                </dl>
              </details>
            </CardContent>
          </Card>

          {liveBrowser && (
            <BrowserLivePanel target={{ kind: 'run', runId }} active={liveActive} />
          )}

          {terminal && <BaselineComparison run={run} />}

          {terminal && <FindingPanel run={run} />}

          <Card id="trials">
            <CardHeader>
              <CardTitle>样例测试列表</CardTitle>
              <CardDescription>
                {trialsQuery.data
                  ? `共 ${trialsTotal} 次样例测试，点击一行展开样例测试详情。`
                  : '点击一行展开样例测试详情。'}
              </CardDescription>
              <CardAction>
                <ToggleGroup
                  type="single"
                  variant="outline"
                  size="sm"
                  value={verdictFilter}
                  onValueChange={(value) => {
                    if (value) {
                      changeVerdictFilter(value as Verdict | 'ALL')
                    }
                  }}
                  aria-label="判定筛选"
                >
                  {VERDICT_FILTERS.map((option) => (
                    <ToggleGroupItem key={option.value} value={option.value}>
                      {option.label}
                    </ToggleGroupItem>
                  ))}
                </ToggleGroup>
              </CardAction>
            </CardHeader>
            <CardContent>
              {trialsQuery.isPending && <LoadingState />}
              {trialsQuery.isError && (
                <ErrorAlert
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void trialsQuery.refetch()}
                    >
                      重试
                    </Button>
                  }
                >
                  加载失败：{formatApiError(trialsQuery.error)}
                </ErrorAlert>
              )}
              {trialsQuery.data && trialsQuery.data.items.length === 0 && (
                <EmptyState title="没有匹配的样例测试" />
              )}
              {trialsQuery.data && trialsQuery.data.items.length > 0 && (
                <>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>用例</TableHead>
                        <TableHead>样例</TableHead>
                        <TableHead>显示项</TableHead>
                        <TableHead>预期</TableHead>
                        <TableHead>实际</TableHead>
                        <TableHead>重复次数</TableHead>
                        <TableHead>状态</TableHead>
                        <TableHead>执行尝试</TableHead>
                        <TableHead>样例测试结果</TableHead>
                        <TableHead>原因</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {trialsQuery.data.items.map((trial) => {
                        const isSelected = selectedTrialId === trial.id
                        const display = trialDisplay(trial)
                        const missingChecks = (trial.result?.checks ?? []).filter(
                          (check) => check.status === 'UNKNOWN',
                        ).length
                        return (
                          <Fragment key={trial.id}>
                            <TableRow
                              data-state={isSelected ? 'selected' : undefined}
                              aria-expanded={isSelected}
                              tabIndex={0}
                              className="cursor-pointer"
                              onClick={() => toggleTrial(trial.id)}
                              onKeyDown={(event) => handleTrialRowKeyDown(event, trial.id)}
                            >
                              <TableCell
                                className={cn(
                                  'border-l-2 border-l-transparent font-mono text-xs',
                                  isSelected && 'border-l-primary',
                                )}
                              >
                                <span className="inline-flex items-center gap-1.5">
                                  <ChevronRightIcon
                                    className={cn(
                                      'size-3.5 shrink-0 text-muted-foreground transition-transform',
                                      isSelected && 'rotate-90',
                                    )}
                                  />
                                  {trial.case_id}
                                </span>
                              </TableCell>
                              <TableCell className="font-mono text-xs">{trial.row_id}</TableCell>
                              <TableCell className="text-xs">
                                {display.label ?? '—'}
                              </TableCell>
                              <TableCell className="max-w-40 font-mono text-xs whitespace-normal wrap-anywhere">
                                {display.expected}
                              </TableCell>
                              <TableCell className="max-w-40 font-mono text-xs whitespace-normal wrap-anywhere">
                                {display.actual}
                              </TableCell>
                              <TableCell className="tabular-nums">{trial.rep}</TableCell>
                              <TableCell>
                                <StatusBadge meta={trialStateMeta} code={trial.state} />
                              </TableCell>
                              <TableCell className="tabular-nums">{trial.epoch}</TableCell>
                              <TableCell>
                                {trial.verdict ? (
                                  <StatusBadge meta={verdictMeta} code={trial.verdict} />
                                ) : (
                                  <span className="text-muted-foreground">—</span>
                                )}
                                {missingChecks > 0 && (
                                  <div className="mt-1 text-xs text-warning">
                                    缺证检查 {missingChecks} 项
                                  </div>
                                )}
                              </TableCell>
                              <TableCell
                                className="max-w-xs truncate text-muted-foreground"
                                title={trial.reason ? reasonLabel(trial.reason) : undefined}
                              >
                                <ReasonValue code={trial.reason} />
                              </TableCell>
                            </TableRow>
                            {isSelected && (
                              <TableRow>
                                <TableCell
                                  colSpan={10}
                                  className="whitespace-normal bg-muted/30 p-4"
                                >
                                  <div ref={detailRef} className="flex flex-col gap-4">
                                    <div className="flex flex-wrap items-start justify-between gap-2">
                                      <div className="flex flex-wrap items-center gap-2 text-sm">
                                        <span className="font-mono text-xs text-muted-foreground">
                                          {trial.id}
                                        </span>
                                        <StatusBadge meta={trialStateMeta} code={trial.state} />
                                        {trial.verdict ? (
                                          <StatusBadge meta={verdictMeta} code={trial.verdict} />
                                        ) : (
                                          <span className="text-muted-foreground">未判定</span>
                                        )}
                                        <span>
                                          用例{' '}
                                          <span className="font-mono text-xs">
                                            {trial.case_id}
                                          </span>
                                        </span>
                                        <span>
                                          样例{' '}
                                          <span className="font-mono text-xs">
                                            {trial.row_id}
                                          </span>
                                        </span>
                                        <span>第 {trial.rep} 次</span>
                                        <span>执行尝试 {trial.epoch}</span>
                                        {trial.reason && (
                                          <span className="text-muted-foreground">
                                            原因：<ReasonValue code={trial.reason} />
                                          </span>
                                        )}
                                      </div>
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        onClick={() => setSelectedTrialId(null)}
                                      >
                                        <XIcon />
                                        关闭
                                      </Button>
                                    </div>
                                    <TrialContent trialId={trial.id} active={active} run={run} />
                                  </div>
                                </TableCell>
                              </TableRow>
                            )}
                          </Fragment>
                        )
                      })}
                    </TableBody>
                  </Table>

                  {trialsTotal > TRIALS_PAGE_SIZE && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-3 text-sm">
                      <span className="text-muted-foreground">
                        第 {offset + 1}-{Math.min(offset + TRIALS_PAGE_SIZE, trialsTotal)} 次，共{' '}
                        {trialsTotal} 次
                      </span>
                      <div className="flex items-center gap-2">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={offset === 0}
                          onClick={() => {
                            setOffset(Math.max(0, offset - TRIALS_PAGE_SIZE))
                            setSelectedTrialId(null)
                          }}
                        >
                          上一页
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={offset + TRIALS_PAGE_SIZE >= trialsTotal}
                          onClick={() => {
                            setOffset(offset + TRIALS_PAGE_SIZE)
                            setSelectedTrialId(null)
                          }}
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
        </>
      )}
    </div>
  )
}

function Meta({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-1 text-sm break-all">{children}</dd>
    </div>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  )
}

function RowStateValue({
  value,
  counts,
}: {
  value: Stability
  counts?: components['schemas']['RowCounts']
}) {
  if (value === 'STABLE' && counts?.planned === 1 && counts.passed === 1) {
    return <Badge variant="success">通过 1/1</Badge>
  }
  return <StatusBadge meta={rowStateMeta} code={value} />
}

function useRunGate(runId: string, enabled = true) {
  return useQuery({
    queryKey: ['runs', runId, 'gate-decision'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs/{run_id}/gate-decision', {
          params: { path: { run_id: runId } },
        }),
      ),
    enabled,
    retry: false,
    refetchInterval: (query) =>
      reportPending(query.state.error) ? activePollInterval() : false,
    refetchIntervalInBackground: true,
  })
}

function RunResultSummary({
  run,
  summary,
  gate,
}: {
  run: Run
  summary: Summary
  gate: GateDecision | undefined
}) {
  const totals = summary.totals
  const unknownChecks =
    typeof summary.unknown_checks === 'number' ? summary.unknown_checks : null
  const nextStep = gate
    ? runOutcomeNextStep(run, {
        decision: gate.decision,
        passed: totals.passed,
        failed: totals.failed,
        unknown: totals.unknown,
        unknown_checks: unknownChecks,
      })
    : '等待单次结论…'
  return (
    <div className="rounded-lg border bg-muted/20 p-4 text-sm">
      <div className="font-medium">本次结果摘要</div>
      <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 tabular-nums">
        <span>范围：{selectionLabel(run.selection)}</span>
        <span>
          失败：{totals.failed} 次（关键项阻断 {totals.blocked} 次）
        </span>
        <span>无法判定：{totals.unknown} 次</span>
        {unknownChecks !== null && <span>缺证检查：{unknownChecks} 项</span>}
      </div>
      <p className="mt-2 text-muted-foreground">下一步：{nextStep}</p>
    </div>
  )
}

function RunGate({ gateQuery }: { gateQuery: ReturnType<typeof useRunGate> }) {
  if (gateQuery.isPending || reportPending(gateQuery.error)) {
    return <LoadingState label="单次结论加载中…" />
  }
  if (gateQuery.isError) {
    return (
      <ErrorAlert
        action={
          <Button variant="outline" size="sm" onClick={() => void gateQuery.refetch()}>
            重试
          </Button>
        }
      >
        单次结论获取失败：{formatApiError(gateQuery.error)}
      </ErrorAlert>
    )
  }
  return <GateBadge gate={gateQuery.data} />
}

function GateBadge({
  gate,
  label = '单次结论',
}: {
  gate: GateDecision
  label?: string
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 font-medium [&>[data-slot=badge]]:h-7 [&>[data-slot=badge]]:text-sm">
      <span>{label}</span>
      <StatusBadge meta={decisionMeta} code={gate.decision} />
      <span className="font-mono text-xs text-muted-foreground">
        策略 {gate.policy_version}
      </span>
    </div>
  )
}

function RowCountSummary({
  counts,
}: {
  counts: components['schemas']['RowCounts']
}) {
  return (
    <div className="flex flex-col gap-0.5 text-xs tabular-nums">
      <span>
        {counts.passed}/{counts.planned} 通过
      </span>
      <span className="text-muted-foreground">
        失败 {counts.failed}，无法判定 {counts.unknown}
      </span>
    </div>
  )
}

function BaselineComparison({ run }: { run: Run }) {
  const [baselineId, setBaselineId] = useState('')
  const baselines = useInfiniteQuery({
    queryKey: ['runs', run.id, 'baselines'],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) =>
      unwrap(
        await api.GET('/api/v1/runs', {
          params: { query: { baseline_for: run.id, offset: pageParam, limit: 100 } },
        }),
      ),
    getNextPageParam: (lastPage, _pages, offset) => {
      const next = offset + lastPage.items.length
      return next < lastPage.total ? next : undefined
    },
    retry: false,
  })
  const items = baselines.data?.pages.flatMap((page) => page.items) ?? []
  const options = items.filter((item) => item.mismatches.length === 0)
  const excluded = items.filter((item) => item.mismatches.length > 0)
  const selected = options.find((item) => item.id === baselineId)
  const sameDeployment = (item: Pick<RunListItem, 'build'>) => item.build.id === run.build.id

  const compareMutation = useMutation({
    mutationFn: async (basisRunId: string) =>
      unwrap(
        await api.POST('/api/v1/runs/{run_id}/comparisons', {
          params: { path: { run_id: run.id } },
          body: { basis_run_id: basisRunId, policy_version: 'v1' },
        }),
      ),
  })
  const comparison =
    compareMutation.data && compareMutation.data.comparison.basis_run_id === baselineId
      ? compareMutation.data
      : undefined

  return (
    <Card>
      <CardHeader>
        <CardTitle>版本对比</CardTitle>
        <CardDescription>
          选择与本次运行的测试集版本、样例范围和重复次数及执行条件一致的对照运行；同版本对比与不同版本对比会分别标注。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {baselines.isPending && <LoadingState label="加载对照运行…" />}
        {baselines.isError && (
          <ErrorAlert
            action={
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  if (baselines.isFetchNextPageError) void baselines.fetchNextPage()
                  else void baselines.refetch()
                }}
              >
                重试
              </Button>
            }
          >
            对照运行加载失败：{formatApiError(baselines.error)}
          </ErrorAlert>
        )}
        {baselines.isSuccess && options.length === 0 && (
          <EmptyState
            compact
            title={
              baselines.hasNextPage ? '已加载的运行中没有可对比的对照运行' : '暂无可对比的对照运行'
            }
            description={
              baselines.hasNextPage
                ? '加载更早的运行，查找匹配的对照运行。'
                : '使用同一测试集版本、范围和重复次数再运行一次。'
            }
          />
        )}
        {options.length > 0 && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
              <label htmlFor="baseline-run" className="text-xs text-muted-foreground">
                对照运行
              </label>
              <NativeSelect
                id="baseline-run"
                className="w-full"
                value={selected?.id ?? ''}
                onChange={(event) => {
                  setBaselineId(event.target.value)
                  compareMutation.reset()
                }}
              >
                <NativeSelectOption value="">请选择对照运行</NativeSelectOption>
                {options.map((item) => (
                  <NativeSelectOption key={item.id} value={item.id}>
                    {sameDeployment(item) ? '同版本对比' : '不同版本对比'} · {item.build.build} ·{' '}
                    {shortId(item.id)} · {selectionLabel(item.selection)} · 重复次数{' '}
                    {item.repeats} 次 · {formatMs(item.created_ms)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <Button
              disabled={!selected || compareMutation.isPending}
              onClick={() => selected && compareMutation.mutate(selected.id)}
            >
              {compareMutation.isPending && <Spinner data-icon="inline-start" />}
              计算对比
            </Button>
          </div>
        )}
        {selected && selected.selection.kind !== 'all' && (
          <p className="text-sm text-warning">
            该对照运行只覆盖局部范围，对比结果可用于定位问题，发布前仍需全量测试。
          </p>
        )}
        {!comparison && !compareMutation.isPending && (
          <div className="rounded-lg border border-dashed p-3 text-sm">
            <div className="font-medium">尚未比较</div>
            <p className="mt-1 text-muted-foreground">
              当前只展示本次单次结论，不据此推断版本改善或退化。
              {options.length > 0
                ? '选择对照运行并计算对比后查看逐样例差异与证据。'
                : '没有满足条件的可比对照运行时不能做版本判断。'}
            </p>
          </div>
        )}
        {compareMutation.isPending && !comparison && (
          <LoadingState label="计算对比中…" />
        )}
        {excluded.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground">
              查看不可对比的运行（{excluded.length}）
            </summary>
            <ul className="mt-2 max-h-56 divide-y overflow-y-auto">
              {excluded.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <RunLink runId={item.id} short />
                  <span className="break-all">
                    {sameDeployment(item) ? '同版本对比' : '不同版本对比'} · {item.system.id}/
                    {item.build.build} · {item.suite.id} v{item.suite.version} ·{' '}
                    {selectionLabel(item.selection)} · 重复次数 {item.repeats} 次
                  </span>
                  <span className="text-muted-foreground">
                    不可对比原因：{item.mismatches.join('、')}不一致
                  </span>
                </li>
              ))}
            </ul>
          </details>
        )}
        {baselines.hasNextPage && !baselines.isError && (
          <Button
            className="self-start"
            size="sm"
            variant="outline"
            disabled={baselines.isFetching}
            onClick={() => void baselines.fetchNextPage()}
          >
            {baselines.isFetchingNextPage && <Spinner data-icon="inline-start" />}
            加载更早的运行
          </Button>
        )}
        {compareMutation.isError && (
          <ErrorAlert>对比失败：{formatApiError(compareMutation.error)}</ErrorAlert>
        )}
        {comparison && selected && (
          <ComparisonView
            key={`${comparison.comparison.basis_run_id}:${comparison.comparison.created_ms}`}
            result={comparison}
            run={run}
            baseline={selected}
          />
        )}
      </CardContent>
    </Card>
  )
}

function formatRowCounts(counts: components['schemas']['RowCounts']): string {
  return `通过 ${counts.passed}/${counts.planned}，失败 ${counts.failed}，无法判定 ${counts.unknown}`
}

function rowCheckLabels(evidence: RuleEvidence[], change: Delta): string[] {
  return Array.from(
    new Set(
      evidence
        .filter(
          (entry) =>
            entry.side === 'candidate' &&
            entry.case_id === change.case_id &&
            entry.row_id === change.row_id,
        )
        .map((entry) => `${entry.check_id} ${entry.status === 'FAIL' ? '失败' : '无法判定'}`),
    ),
  )
}

function describeDelta(change: Delta, evidence: RuleEvidence[], status: 'FAIL' | 'UNKNOWN'): string {
  const checks = Array.from(
    new Set(
      evidence
        .filter(
          (entry) =>
            entry.side === 'candidate' &&
            entry.status === status &&
            entry.case_id === change.case_id &&
            entry.row_id === change.row_id,
        )
        .map((entry) => entry.check_id),
    ),
  )
  const checkText = checks.length > 0 ? `；检查项 ${checks.join('、')}` : ''
  return (
    `${change.case_id}/${change.row_id}：对照 ${formatRowCounts(change.before_counts)} → ` +
    `当前 ${formatRowCounts(change.after_counts)}${checkText}`
  )
}

function comparisonNextStep({
  decision,
  hasNewViolation,
  hasCandidateFailure,
  hasGapIncrease,
  hasCandidateGap,
  hasBaselineGap,
  partial,
}: {
  decision: string
  hasNewViolation: boolean
  hasCandidateFailure: boolean
  hasGapIncrease: boolean
  hasCandidateGap: boolean
  hasBaselineGap: boolean
  partial: boolean
}): string {
  const steps: string[] = []
  const violation = hasNewViolation || hasCandidateFailure || decision === 'BLOCKED'
  if (violation) {
    steps.push(
      decision === 'BLOCKED'
        ? '关键项阻断优先：先修复关键项阻断或新增失败后重新运行对比'
        : '修复新增失败后重新运行对比',
    )
  }
  if (hasGapIncrease || hasCandidateGap) {
    steps.push(
      violation
        ? '同时补齐列出的缺证，不会因关键项阻断而消失'
        : '缺证增加：补充缺失证据或补跑无法判定的样例测试（补证），结论保持依据不完整',
    )
  }
  if (hasBaselineGap) {
    steps.push('对照运行存在缺证：补齐对照运行证据或改用完整对照运行，不能据此放行')
  }
  if (partial) {
    steps.push('运行全量测试；指定样例或复测失败样例的局部对比不能代替全量测试')
  }
  if (steps.length === 0) {
    return decision === 'CLEAR'
      ? '未发现新增失败或缺证，可继续观察。'
      : '查看逐样例变化与证据定位。'
  }
  return `${steps.join('；')}。`
}

function ComparisonView({
  result,
  run,
  baseline,
}: {
  result: CompareResult
  run: Run
  baseline: RunListItem
}) {
  const { comparison, sealed_decision, comparison_decision } = result
  const evidence = comparison.rule_evidence
  const changes = comparison.changes
  const [expanded, setExpanded] = useState<number | null>(null)
  const [selectedChange, setSelectedChange] = useState<string | null>(null)
  const newViolationChanges = changes.filter(
    (change) => change.after_counts.failed > change.before_counts.failed,
  )
  const gapIncreaseChanges = changes.filter(
    (change) => change.after_counts.unknown > change.before_counts.unknown,
  )
  const hasCandidateFailure = evidence.some(
    (entry) => entry.side === 'candidate' && entry.status === 'FAIL',
  )
  const hasCandidateGap = evidence.some(
    (entry) => entry.side === 'candidate' && entry.status === 'UNKNOWN',
  )
  const hasBaselineGap = evidence.some(
    (entry) => entry.side === 'baseline' && entry.status === 'UNKNOWN',
  )
  const sameDeployment = baseline.build.id === run.build.id
  const partial = run.selection.kind !== 'all' || baseline.selection.kind !== 'all'
  const nextStep = comparisonNextStep({
    decision: comparison_decision.decision,
    hasNewViolation: newViolationChanges.length > 0,
    hasCandidateFailure,
    hasGapIncrease: gapIncreaseChanges.length > 0,
    hasCandidateGap,
    hasBaselineGap,
    partial,
  })
  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm">
          <div>
            候选运行 <RunLink runId={run.id} short /> 与对照运行{' '}
            <RunLink runId={comparison.basis_run_id} /> 对比
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            对比方式：{sameDeployment ? '同版本对比（相同被测版本）' : '不同版本对比'} · 候选{' '}
            {run.build.build}，对照运行 {baseline.build.build} · 范围 候选{' '}
            {selectionLabel(run.selection)} / 对照运行 {selectionLabel(baseline.selection)}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <GateBadge gate={sealed_decision} label="单次结论" />
          <GateBadge gate={comparison_decision} label="对比结论" />
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        单次结论读取原封存报告，不修改原报告；本次对比按当前规则重新检查双方证据，不补回已丢失的事实。
        {comparison.recomputed
          ? ` 本次对比在已保存的对比记录上按当前规则重新计算（首次对比记录时间 ${formatMs(comparison.created_ms)}，本次评估时间 ${formatMs(comparison.evaluated_ms)}），不能视为首次比较时的结论。`
          : ` 本次评估时间 ${formatMs(comparison.evaluated_ms)}。`}
      </p>
      {partial && (
        <p className="text-sm text-warning">
          {run.selection.kind === 'failed' || baseline.selection.kind === 'failed'
            ? '本次或对照运行只复测原运行中失败过的样例；复测失败样例不能代替全量测试。'
            : '本次或对照运行为指定样例（局部范围）；局部对比只用于定位问题，发布前仍需全量测试。'}
        </p>
      )}
      <div className="grid gap-3 md:grid-cols-2">
        <div className="rounded-md border p-3">
          <div className="text-sm font-medium">新增失败（{newViolationChanges.length} 个样例）</div>
          {newViolationChanges.length === 0 ? (
            <p className="mt-1 text-xs text-muted-foreground">无</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1 text-xs">
              {newViolationChanges.map((change) => (
                <li key={`${change.case_id}:${change.row_id}`}>
                  {describeDelta(change, evidence, 'FAIL')}
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="rounded-md border p-3">
          <div className="text-sm font-medium">缺证增加（{gapIncreaseChanges.length} 个样例）</div>
          {gapIncreaseChanges.length === 0 ? (
            <p className="mt-1 text-xs text-muted-foreground">无</p>
          ) : (
            <ul className="mt-2 flex flex-col gap-1 text-xs">
              {gapIncreaseChanges.map((change) => (
                <li key={`${change.case_id}:${change.row_id}`}>
                  {describeDelta(change, evidence, 'UNKNOWN')}
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
      <div className="rounded-md border bg-muted/20 p-3 text-sm">
        <span className="font-medium">下一步：</span>
        {nextStep}
      </div>
      {changes.length === 0 ? (
        <EmptyState title="无样例计数变化" compact />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>用例</TableHead>
              <TableHead>样例</TableHead>
              <TableHead>变化的检查项</TableHead>
              <TableHead>通过变化</TableHead>
              <TableHead>对照结果</TableHead>
              <TableHead>当前结果</TableHead>
              <TableHead>对照计数</TableHead>
              <TableHead>当前计数</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {changes.map((change) => {
              const key = `${change.case_id}:${change.row_id}`
              const selected = selectedChange === key
              const checks = rowCheckLabels(evidence, change)
              return (
                <Fragment key={key}>
                  <TableRow
                    data-state={selected ? 'selected' : undefined}
                    aria-expanded={selected}
                    aria-label={`差异 ${change.case_id}/${change.row_id}`}
                    tabIndex={0}
                    className="cursor-pointer"
                    onClick={() => setSelectedChange(selected ? null : key)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        setSelectedChange(selected ? null : key)
                      }
                    }}
                  >
                    <TableCell className="font-mono text-xs">
                      <span className="inline-flex items-center gap-1.5">
                        <ChevronRightIcon
                          className={cn(
                            'size-3.5 shrink-0 text-muted-foreground transition-transform',
                            selected && 'rotate-90',
                          )}
                        />
                        {change.case_id}
                      </span>
                    </TableCell>
                    <TableCell className="font-mono text-xs">{change.row_id}</TableCell>
                    <TableCell className="text-xs whitespace-normal">
                      {checks.length > 0 ? checks.join('、') : '—'}
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-medium tabular-nums">
                      {change.before_counts.passed}/{change.before_counts.planned} →{' '}
                      {change.after_counts.passed}/{change.after_counts.planned}
                    </TableCell>
                    <TableCell>
                      <RowStateValue value={change.before} counts={change.before_counts} />
                    </TableCell>
                    <TableCell>
                      <RowStateValue value={change.after} counts={change.after_counts} />
                    </TableCell>
                    <TableCell>
                      <RowCountSummary counts={change.before_counts} />
                    </TableCell>
                    <TableCell>
                      <RowCountSummary counts={change.after_counts} />
                    </TableCell>
                  </TableRow>
                  {selected && (
                    <TableRow>
                      <TableCell colSpan={8} className="whitespace-normal bg-muted/30 p-4">
                        <ChangeDetail
                          key={`${change.case_id}:${change.row_id}`}
                          change={change}
                          evidence={evidence}
                          run={run}
                          comparison={comparison}
                        />
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              )
            })}
          </TableBody>
        </Table>
      )}
      {evidence.length > 0 ? (
        <div className="flex flex-col gap-2">
          <div className="text-sm font-medium">检查项与证据定位（每次失败与缺证）</div>
          <div className="@container">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>侧 / 所属运行</TableHead>
                  <TableHead>样例测试</TableHead>
                  <TableHead>检查项与结果</TableHead>
                  <TableHead>样例</TableHead>
                  <TableHead>实际 / 预期</TableHead>
                  <TableHead>定位</TableHead>
                  <TableHead>来源与附件</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {evidence.map((entry, index) => (
                  <Fragment key={`${entry.side}:${entry.trial_id}:${entry.check_id}:${index}`}>
                    <TableRow>
                      <TableCell className="text-xs whitespace-normal">
                        <div>{entry.side === 'candidate' ? '候选' : '对照'}</div>
                        <RunLink runId={entry.run_id} short />
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="link"
                          size="xs"
                          className="px-0 font-mono"
                          title={entry.trial_id}
                          aria-label={`查看样例测试 ${entry.trial_id}`}
                          aria-expanded={expanded === index}
                          onClick={() => setExpanded(expanded === index ? null : index)}
                        >
                          <ChevronRightIcon className={cn(expanded === index && 'rotate-90')} />
                          {shortId(entry.trial_id)}
                        </Button>
                      </TableCell>
                      <TableCell className="text-xs whitespace-normal">
                        <div className="flex flex-wrap items-center gap-1">
                          <span className="font-mono">{entry.check_id}</span>
                          <StatusBadge meta={verdictMeta} code={entry.status} />
                        </div>
                        {entry.reason ? (
                          <span className="block text-muted-foreground">
                            <ReasonValue code={entry.reason} />
                          </span>
                        ) : null}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {entry.case_id}/{entry.row_id}#{entry.rep}
                      </TableCell>
                      <TableCell className="font-mono text-xs whitespace-normal wrap-anywhere">
                        实际 {formatValue(entry.actual)}；预期 {formatValue(entry.expected)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {entry.blocking
                          ? entry.status === 'FAIL'
                            ? '关键项阻断'
                            : '关键检查项（未成立）'
                          : '非关键检查项'}
                        {entry.first_failure ? ' · 首次失败' : ''}
                        {entry.first_unknown ? ' · 首次缺证' : ''}
                      </TableCell>
                      <TableCell className="whitespace-normal text-xs">
                        {entry.source_id || entry.sources.join('、') || '无'}
                        {entry.artifact_ids.length > 0 && (
                          <span className="block font-mono text-muted-foreground">
                            附件 {entry.artifact_ids.join('、')}
                          </span>
                        )}
                      </TableCell>
                    </TableRow>
                    {expanded === index && (
                      <TableRow>
                        <TableCell colSpan={7} className="bg-muted/30 p-0 whitespace-normal">
                          <div className="sticky left-0 w-[100cqi] p-3">
                            <div className="mb-3 flex items-center gap-2 font-mono text-xs break-all">
                              {entry.trial_id}
                              <CopyButton value={entry.trial_id} label="复制样例测试 ID" />
                            </div>
                            <TrialContent trialId={entry.trial_id} />
                          </div>
                        </TableCell>
                      </TableRow>
                    )}
                  </Fragment>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      ) : null}
      <RetestRequest run={run} result={result} />
    </div>
  )
}

function ChangeDetail({
  change,
  evidence,
  run,
  comparison,
}: {
  change: Delta
  evidence: RuleEvidence[]
  run: Run
  comparison: Comparison
}) {
  const rowEvidence = evidence.filter(
    (entry) => entry.case_id === change.case_id && entry.row_id === change.row_id,
  )
  const defaultTrialId =
    (rowEvidence.find((entry) => entry.side === 'candidate') ?? rowEvidence[0])?.trial_id ?? ''
  const [trialId, setTrialId] = useState(defaultTrialId)
  const activeEvidence =
    rowEvidence.find((entry) => entry.trial_id === trialId) ??
    rowEvidence.find((entry) => entry.trial_id === defaultTrialId) ??
    rowEvidence[0]
  const effectiveTrialId = activeEvidence?.trial_id ?? ''
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs">
        <span>
          所属运行：候选 <RunLink runId={run.id} short /> / 对照运行{' '}
          <RunLink runId={comparison.basis_run_id} short />
        </span>
        <span>
          用例 <span className="font-mono">{change.case_id}</span>
        </span>
        <span>
          样例 <span className="font-mono">{change.row_id}</span>
        </span>
        <span>
          对照计数 {formatRowCounts(change.before_counts)} → 当前计数{' '}
          {formatRowCounts(change.after_counts)}
        </span>
      </div>
      {rowEvidence.length === 0 ? (
        <p className="text-xs text-muted-foreground">该样例没有失败或缺证检查记录。</p>
      ) : (
        <>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>侧 / 所属运行</TableHead>
                <TableHead>重复次数</TableHead>
                <TableHead>检查项</TableHead>
                <TableHead>结果</TableHead>
                <TableHead>预期</TableHead>
                <TableHead>实际</TableHead>
                <TableHead>证据或缺口</TableHead>
                <TableHead>样例测试</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rowEvidence.map((entry, index) => (
                <TableRow
                  key={`${entry.side}:${entry.trial_id}:${entry.check_id}:${index}`}
                  data-state={effectiveTrialId === entry.trial_id ? 'selected' : undefined}
                >
                  <TableCell className="text-xs whitespace-normal">
                    <div>{entry.side === 'candidate' ? '候选' : '对照'}</div>
                    <RunLink runId={entry.run_id} short />
                  </TableCell>
                  <TableCell className="tabular-nums">{entry.rep}</TableCell>
                  <TableCell className="font-mono text-xs whitespace-normal">
                    {entry.check_id}
                  </TableCell>
                  <TableCell>
                    <StatusBadge meta={verdictMeta} code={entry.status} />
                  </TableCell>
                  <TableCell className="font-mono text-xs whitespace-normal wrap-anywhere">
                    {formatValue(entry.expected)}
                  </TableCell>
                  <TableCell className="font-mono text-xs whitespace-normal wrap-anywhere">
                    {formatValue(entry.actual)}
                  </TableCell>
                  <TableCell className="text-xs whitespace-normal">
                    <div>
                      {entry.status === 'UNKNOWN' ? '缺证' : '证据'}
                      {entry.reason ? (
                        <>
                          {' · '}
                          <ReasonValue code={entry.reason} />
                        </>
                      ) : null}
                    </div>
                    <div className="text-muted-foreground">
                      {entry.source_id || entry.sources.join('、') || '无来源'}
                      {entry.artifact_ids.length > 0
                        ? ` · 附件 ${entry.artifact_ids.join('、')}`
                        : ''}
                    </div>
                  </TableCell>
                  <TableCell>
                    <Button
                      variant="link"
                      size="xs"
                      className="px-0 font-mono"
                      aria-label={`查看差异样例测试 ${entry.trial_id}`}
                      onClick={() => setTrialId(entry.trial_id)}
                    >
                      {shortId(entry.trial_id)}
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {effectiveTrialId && (
            <div className="flex flex-col gap-2 rounded-md border bg-background p-3">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className="font-medium">样例测试详情</span>
                <span className="font-mono">{effectiveTrialId}</span>
                <CopyButton value={effectiveTrialId} label="复制样例测试 ID" />
                <span className="text-muted-foreground">
                  所属运行 {activeEvidence?.side === 'candidate' ? '候选' : '对照'}{' '}
                  {activeEvidence?.run_id}
                </span>
              </div>
              <TrialContent trialId={effectiveTrialId} />
            </div>
          )}
        </>
      )}
    </div>
  )
}

function SummaryView({ summary }: { summary: Summary }) {
  const { totals } = summary
  const byCase = Object.entries(summary.by_case)
  const unknownChecks =
    typeof summary.unknown_checks === 'number' ? summary.unknown_checks : null

  return (
    <div className="flex flex-col gap-5">
      <Section
        title={`共 ${totals.rows} 个样例 · 计划 ${totals.planned} 次样例测试，全部通过 ${totals.stable} 个样例`}
      >
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {OUTCOME_FIELDS.map(({ key, label, hint, color }) => (
            <Card key={key} size="sm">
              <CardContent className="flex flex-col gap-1">
                <div className="cursor-help text-xs text-muted-foreground" title={hint}>
                  {label}
                </div>
                <div className={cn('text-xl font-semibold tabular-nums', totals[key] > 0 && color)}>
                  {totals[key]}
                </div>
              </CardContent>
            </Card>
          ))}
          {unknownChecks !== null && (
            <Card size="sm">
              <CardContent className="flex flex-col gap-1">
                <div
                  className="cursor-help text-xs text-muted-foreground"
                  title="缺证检查项数（按已保存的 UNKNOWN 检查记录计项，与无法判定次数分开统计）"
                >
                  缺证检查项
                </div>
                <div
                  className={cn(
                    'text-xl font-semibold tabular-nums',
                    unknownChecks > 0 && 'text-warning',
                  )}
                >
                  {unknownChecks}
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      </Section>

      <Section title="按用例统计">
        {byCase.length === 0 ? (
          <EmptyState title="无" compact />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>用例</TableHead>
                {TOTAL_FIELDS.map(({ key, label, hint }) => (
                  <TableHead key={key} title={hint}>
                    {label}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {byCase.map(([caseId, counts]) => (
                <TableRow key={caseId}>
                  <TableCell className="font-mono text-xs">{caseId}</TableCell>
                  {TOTAL_FIELDS.map(({ key }) => (
                    <TableCell key={key} className="tabular-nums">
                      {counts[key]}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      {summary.scores.length > 0 && (
        <Section title="评分项（单独统计）">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>用例</TableHead>
                <TableHead>评分项</TableHead>
                <TableHead>均值</TableHead>
                <TableHead>有效数</TableHead>
                <TableHead>缺失</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {summary.scores.map((score) => (
                <TableRow key={`${score.case_id}:${score.check_id}`}>
                  <TableCell className="font-mono text-xs">{score.case_id}</TableCell>
                  <TableCell className="font-mono text-xs">{score.check_id}</TableCell>
                  <TableCell className="tabular-nums">
                    {score.mean === null ? '—' : score.mean}
                  </TableCell>
                  <TableCell className="tabular-nums">{score.count}</TableCell>
                  <TableCell className="tabular-nums">{score.missing}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}
    </div>
  )
}

interface TraceQuerySummary {
  offset_start: number
  offset_end: number
  total: number | null
  pages: number
  scanned: number
  complete: boolean
  gap_reason: string | null
}

interface TraceDiagnosticStep {
  step_id?: string
  status?: string
  error_code?: string | null
  diagnostics?: {
    sample?: { system_id?: string; build_id?: string }
    found?: boolean
    build?: string | null
    query?: TraceQuerySummary
  } | null
}

function TraceDiagnostics({ artifacts }: { artifacts: TrialDetail['artifacts'] }) {
  const traceArtifact = artifacts.find((artifact) => artifact.step_id === 'trace')
  const traceQuery = useQuery({
    queryKey: ['artifacts', traceArtifact?.id, 'trace'],
    enabled: traceArtifact !== undefined,
    retry: false,
    queryFn: async () => {
      if (!traceArtifact) return null
      const response = await fetch(`/api/v1/artifacts/${encodeURIComponent(traceArtifact.id)}`)
      if (!response.ok) {
        throw new Error(`加载追踪失败 (${response.status})`)
      }
      return (await response.json()) as { steps?: TraceDiagnosticStep[] }
    },
  })
  if (!traceArtifact) return null
  if (traceQuery.isError) {
    return (
      <Section title="查询范围与缺口">
        <p className="text-xs text-muted-foreground">
          追踪诊断加载失败：{formatApiError(traceQuery.error)}
        </p>
      </Section>
    )
  }
  const steps = (traceQuery.data?.steps ?? []).filter((step) => step.diagnostics?.query)
  if (steps.length === 0) return null
  return (
    <Section title="查询范围与缺口">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>步骤</TableHead>
            <TableHead>查询范围</TableHead>
            <TableHead>完整性</TableHead>
            <TableHead>缺口原因</TableHead>
            <TableHead>命中</TableHead>
            <TableHead>诊断样例</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {steps.map((step, index) => {
            const diagnostics = step.diagnostics
            const query = diagnostics?.query
            if (!diagnostics || !query) return null
            const sample = diagnostics.sample
            return (
              <TableRow key={`${step.step_id ?? 'step'}:${index}`}>
                <TableCell className="font-mono text-xs">
                  {step.step_id ?? '—'}
                  {step.status ? ` · ${step.status}` : ''}
                </TableCell>
                <TableCell className="whitespace-normal text-xs tabular-nums">
                  offset {query.offset_start}–{query.offset_end} / total {query.total ?? '—'}
                  （{query.pages} 页，已查 {query.scanned}）
                </TableCell>
                <TableCell className="text-xs">
                  {query.complete ? '完整' : '未查完'}
                </TableCell>
                <TableCell className="font-mono text-xs">
                  {query.gap_reason || step.error_code ? (
                    <ReasonValue code={query.gap_reason || step.error_code} />
                  ) : (
                    '—'
                  )}
                </TableCell>
                <TableCell className="text-xs">
                  {diagnostics.found ? `命中 ${diagnostics.build ?? '—'}` : '未找到'}
                </TableCell>
                <TableCell className="font-mono text-xs whitespace-normal">
                  {sample?.system_id ?? '—'} / {sample?.build_id ?? '—'}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
    </Section>
  )
}

function TrialContent({
  trialId,
  active = false,
  run,
}: {
  trialId: string
  active?: boolean
  run?: Run
}) {
  const trial = useQuery({
    queryKey: ['trials', trialId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/trials/{trial_id}', {
          params: { path: { trial_id: trialId } },
        }),
      ),
    retry: false,
    refetchInterval: () => (active ? activePollInterval() : false),
    refetchIntervalInBackground: true,
  })

  if (trial.isPending) return <LoadingState label="加载样例测试详情…" />
  if (trial.isError) {
    return (
      <ErrorAlert
        action={
          <Button variant="outline" size="sm" onClick={() => void trial.refetch()}>
            重试
          </Button>
        }
      >
        加载失败：{formatApiError(trial.error)}
      </ErrorAlert>
    )
  }
  return <TrialDetailSections detail={trial.data} run={run} />
}

interface BrowserOperation {
  seq?: number
  at?: number
  kind?: string
  [key: string]: unknown
}

function describeBrowserOperation(operation: BrowserOperation): string {
  const kind = operation.kind ?? 'unknown'
  switch (kind) {
    case 'action': {
      const action = typeof operation.action === 'string' ? operation.action : 'action'
      const target =
        operation.target === undefined || operation.target === null
          ? ''
          : JSON.stringify(operation.target)
      const outcome =
        operation.ok === true
          ? '成功'
          : `失败（${reasonLabel(String(operation.code ?? operation.stop_reason ?? 'ERROR'))}）`
      const url = typeof operation.url === 'string' && operation.url ? ` → ${operation.url}` : ''
      const text =
        typeof operation.text === 'string' && operation.text ? ` 文本：${operation.text}` : ''
      const value =
        typeof operation.value === 'string' && operation.value
          ? ` ${action === 'select' ? '选项值' : '填写值'}：${operation.value}`
          : ''
      const optionLabel =
        typeof operation.label === 'string' && operation.label
          ? ` 选项文本：${operation.label}`
          : ''
      const checked =
        typeof operation.checked === 'boolean'
          ? ` 勾选：${operation.checked ? 'true' : 'false'}`
          : ''
      const waitPath =
        typeof operation.path === 'string' && operation.path
          ? ` 路径：${operation.path}`
          : ''
      const key =
        typeof operation.key === 'string' && operation.key ? ` 按键：${operation.key}` : ''
      return `${action} ${target} ${outcome}${url}${text}${value}${optionLabel}${checked}${waitPath}${key}`.trim()
    }
    case 'request':
    case 'response':
    case 'request_failed': {
      const parts = [
        `${String(operation.method ?? '')} ${String(operation.url ?? '')}`.trim(),
        operation.status === undefined ? '' : `HTTP ${String(operation.status)}`,
        operation.resource_type ? `[${String(operation.resource_type)}]` : '',
        typeof operation.error === 'string' ? operation.error : '',
      ]
      return parts.filter(Boolean).join(' ')
    }
    case 'reset':
    case 'cleanup': {
      const label = kind === 'reset' ? '重置测试数据' : '清理测试数据'
      const outcome =
        operation.ok === true
          ? '成功'
          : `失败（${reasonLabel(String(operation.code ?? 'ERROR'))}）`
      const dataset =
        typeof operation.dataset_id === 'string' && operation.dataset_id
          ? ` 数据集：${operation.dataset_id}`
          : ''
      const duration =
        typeof operation.duration_ms === 'number'
          ? ` 耗时：${operation.duration_ms}ms`
          : ''
      const detail =
        typeof operation.detail === 'string' && operation.detail
          ? ` 原因：${operation.detail}`
          : ''
      return `${label} ${outcome}${dataset}${duration}${detail}`.trim()
    }
    case 'navigation':
      return `导航到 ${String(operation.url ?? '')}`
    case 'login_wait':
      return `等待人工登录（${String(operation.state ?? 'waiting')}）`
    case 'login_control':
      return `${String(operation.control ?? '')} ${
        operation.ok === true
          ? '成功'
          : `失败（${reasonLabel(String(operation.code ?? operation.reason ?? 'ERROR'))}）`
      }`
    case 'login_input':
      return `${JSON.stringify(operation.input ?? {})} ${
        operation.ok === true
          ? '成功'
          : `失败（${reasonLabel(String(operation.code ?? 'ERROR'))}）`
      }`
    case 'page_error':
      return String(operation.message ?? '')
    default: {
      const rest = Object.fromEntries(
        Object.entries(operation).filter(([key]) => !['seq', 'at', 'kind'].includes(key)),
      )
      return JSON.stringify(rest)
    }
  }
}

function BrowserOperations({ artifacts }: { artifacts: TrialDetail['artifacts'] }) {
  const traceArtifact = artifacts.find((artifact) => artifact.step_id === 'trace')
  const traceQuery = useQuery({
    queryKey: ['artifacts', traceArtifact?.id, 'trace'],
    enabled: traceArtifact !== undefined,
    retry: false,
    queryFn: async () => {
      if (!traceArtifact) return null
      const response = await fetch(`/api/v1/artifacts/${encodeURIComponent(traceArtifact.id)}`)
      if (!response.ok) {
        throw new Error(`加载浏览器操作记录失败 (${response.status})`)
      }
      return (await response.json()) as { operations?: BrowserOperation[] }
    },
  })
  if (!traceArtifact) return null
  if (traceQuery.isError) {
    return (
      <Section title="浏览器操作记录">
        <p className="text-xs text-muted-foreground">
          浏览器操作记录加载失败：{formatApiError(traceQuery.error)}
        </p>
      </Section>
    )
  }
  const operations = Array.isArray(traceQuery.data?.operations) ? traceQuery.data.operations : []
  return (
    <Section title="浏览器操作记录">
      {operations.length === 0 ? (
        <EmptyState title="暂无浏览器操作记录" compact />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>序号</TableHead>
              <TableHead>时间</TableHead>
              <TableHead>类型</TableHead>
              <TableHead>详情</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {operations.map((operation, index) => (
              <TableRow key={`${operation.seq ?? index}:${operation.at ?? ''}:${operation.kind ?? ''}`}>
                <TableCell className="font-mono text-xs">{operation.seq ?? index + 1}</TableCell>
                <TableCell className="tabular-nums">
                  {typeof operation.at === 'number' ? formatMs(operation.at) : '—'}
                </TableCell>
                <TableCell className="font-mono text-xs">{operation.kind ?? '—'}</TableCell>
                <TableCell className="whitespace-normal break-all font-mono text-xs">
                  {describeBrowserOperation(operation)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Section>
  )
}

function TrialDetailSections({ detail, run }: { detail: TrialDetail; run?: Run }) {
  const { row, result, evidence = [], attempts, artifacts } = detail
  const [findingCheckId, setFindingCheckId] = useState<string | null>(null)
  const [collectCheckId, setCollectCheckId] = useState<string | null>(null)
  const collectOrigin: RegressionOrigin | null =
    run && collectCheckId
      ? {
          run_id: detail.trial.run_id,
          trial_id: detail.trial.id,
          finding_id: null,
          check_id: collectCheckId,
          case_id: detail.trial.case_id,
          row_id: detail.trial.row_id,
          suite_id: run.suite.id,
          suite_version: run.suite.version,
          rep: detail.trial.rep,
          system_id: run.system.id,
          build_id: run.build.id,
          repeats: run.repeats,
          source_kind: run.source.kind,
        }
      : null

  return (
    <div className="flex flex-col gap-6">
      <Section title="样例输入">
        <p className="font-mono text-xs text-muted-foreground">row_id: {row.id}</p>
        {Object.keys(row.values).length === 0 ? (
          <EmptyState title="无样例输入" compact />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>字段</TableHead>
                <TableHead>值</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {Object.entries(row.values).map(([key, value]) => (
                <TableRow key={key}>
                  <TableCell className="font-mono text-xs">{key}</TableCell>
                  <TableCell className="whitespace-normal break-all font-mono text-xs">
                    {formatValue(value)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <Section title="检查项">
        {!result ? (
          <EmptyState title="尚无样例测试结果" compact />
        ) : (
          <>
            <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
              <span className="break-all">
                来源 <span className="font-mono">{result.source_id ?? '—'}</span>
              </span>
              <span>关键项阻断：{result.blocked ? '是' : '否'}</span>
              {typeof detail.unknown_checks === 'number' && (
                <span>缺证检查项：{detail.unknown_checks} 项</span>
              )}
            </div>
            {result.checks.length === 0 ? (
              <EmptyState title="无检查项" compact />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>检查项 ID</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>实际</TableHead>
                    <TableHead>预期</TableHead>
                    <TableHead>关键检查项</TableHead>
                    <TableHead>原因</TableHead>
                    <TableHead>操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {result.checks.map((check) => (
                    <TableRow key={check.id}>
                      <TableCell className="font-mono text-xs">{check.id}</TableCell>
                      <TableCell>
                        <StatusBadge meta={checkStatusMeta} code={check.status} />
                      </TableCell>
                      <TableCell className="min-w-28 font-mono text-xs whitespace-normal wrap-anywhere">
                        {formatValue(check.actual)}
                      </TableCell>
                      <TableCell className="min-w-28 font-mono text-xs whitespace-normal wrap-anywhere">
                        {formatValue(check.expected)}
                      </TableCell>
                      <TableCell>{check.block ? '是' : '否'}</TableCell>
                      <TableCell className="whitespace-normal text-xs text-muted-foreground">
                        <ReasonValue code={check.reason} />
                      </TableCell>
                      <TableCell className="text-xs whitespace-normal">
                        {check.status === 'FAIL' ? (
                          <div className="flex flex-wrap gap-2">
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={() => setFindingCheckId(check.id)}
                            >
                              建立测试问题
                            </Button>
                            {run && (
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                onClick={() =>
                                  setCollectCheckId((current) =>
                                    current === check.id ? null : check.id,
                                  )
                                }
                              >
                                收录为回归
                              </Button>
                            )}
                          </div>
                        ) : check.status === 'UNKNOWN' ? (
                          <span className="text-warning">缺证检查项，请先补证</span>
                        ) : (
                          '—'
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
            {findingCheckId && (
              <FindingCreateForm
                key={`${detail.trial.id}:${findingCheckId}`}
                runId={detail.trial.run_id}
                trialId={detail.trial.id}
                checkId={findingCheckId}
              />
            )}
            {collectOrigin && (
              <RegressionCollectForm
                key={`${detail.trial.id}:${collectOrigin.check_id}`}
                origin={collectOrigin}
                onClose={() => setCollectCheckId(null)}
              />
            )}
            <details>
              <summary className="cursor-pointer text-xs text-muted-foreground">
                原始事实（facts）
              </summary>
              <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-muted p-3 font-mono text-xs">
                {JSON.stringify(result.facts, null, 2)}
              </pre>
            </details>
          </>
        )}
      </Section>

      <TraceDiagnostics artifacts={artifacts} />

      <BrowserOperations artifacts={artifacts} />

      {evidence.length > 0 && (
        <Section title="步骤截图与媒体证据">
          <EvidenceMediaList evidence={evidence} artifacts={artifacts} />
        </Section>
      )}

      {evidence.length > 0 && (
        <Section title="观测证据">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>步骤</TableHead>
                <TableHead>来源</TableHead>
                <TableHead>业务对象</TableHead>
                <TableHead>事实</TableHead>
                <TableHead>采集时间</TableHead>
                <TableHead>本地附件引用</TableHead>
                <TableHead>缺证原因</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {evidence.map((entry) => (
                <TableRow key={`${entry.source}:${entry.step}:${entry.object}`}>
                  <TableCell>{entry.step}</TableCell>
                  <TableCell className="font-mono text-xs">{entry.source}</TableCell>
                  <TableCell className="min-w-28 whitespace-normal wrap-anywhere">
                    {entry.object}
                  </TableCell>
                  <TableCell className="min-w-32 whitespace-normal break-all font-mono text-xs">
                    {formatFacts(entry.facts)}
                  </TableCell>
                  <TableCell>{formatMs(entry.observed_at_ms)}</TableCell>
                  <TableCell className="whitespace-normal break-all font-mono text-xs">
                    {entry.attachment_ref ?? '—'}
                  </TableCell>
                  <TableCell className="whitespace-normal">
                    {entry.missing_reason ? (
                      <>
                        {entry.missing_target === 'attachment'
                          ? '附件缺失：'
                          : entry.missing_target === 'fact'
                            ? '事实缺失：'
                            : ''}
                        {entry.missing_reason}
                      </>
                    ) : (
                      '—'
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}

      <Section title="执行尝试记录">
        {attempts.length === 0 ? (
          <EmptyState title="暂无执行尝试" compact />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>执行尝试</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>Worker</TableHead>
                <TableHead>开始时间</TableHead>
                <TableHead>派发时间</TableHead>
                <TableHead>结束时间</TableHead>
                <TableHead>错误码</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {attempts.map((attempt) => (
                <TableRow key={`${attempt.epoch}:${attempt.worker_id}`}>
                  <TableCell className="tabular-nums">执行尝试 {attempt.epoch}</TableCell>
                  <TableCell>
                    <StatusBadge meta={attemptStateMeta} code={attempt.state} />
                  </TableCell>
                  <TableCell className="font-mono text-xs">{attempt.worker_id}</TableCell>
                  <TableCell className="text-muted-foreground">
                    {formatMs(attempt.started_ms)}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {formatMs(attempt.dispatched_ms)}
                  </TableCell>
                  <TableCell className="text-muted-foreground">
                    {formatMs(attempt.ended_ms)}
                  </TableCell>
                  <TableCell className="font-mono text-xs">
                    <ReasonValue code={attempt.error_code} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>

      <Section title="平台附件">
        {artifacts.length === 0 ? (
          <EmptyState title="无附件" compact />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>ID</TableHead>
                <TableHead>步骤</TableHead>
                <TableHead>执行尝试</TableHead>
                <TableHead>媒体类型</TableHead>
                <TableHead>大小</TableHead>
                <TableHead>SHA-256</TableHead>
                <TableHead>下载</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {artifacts.map((artifact) => (
                <TableRow key={artifact.id}>
                  <TableCell className="font-mono text-xs">{artifact.id}</TableCell>
                  <TableCell className="font-mono text-xs">{artifact.step_id}</TableCell>
                  <TableCell className="tabular-nums">执行尝试 {artifact.epoch}</TableCell>
                  <TableCell className="font-mono text-xs">{artifact.media_type}</TableCell>
                  <TableCell className="tabular-nums">{artifact.bytes} B</TableCell>
                  <TableCell className="whitespace-normal break-all font-mono text-[11px]">
                    {artifact.sha256}
                  </TableCell>
                  <TableCell>
                    <Button variant="link" size="xs" asChild>
                      <a
                        href={`/api/v1/artifacts/${encodeURIComponent(artifact.id)}`}
                        download={artifact.id}
                      >
                        下载
                      </a>
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </Section>
    </div>
  )
}
