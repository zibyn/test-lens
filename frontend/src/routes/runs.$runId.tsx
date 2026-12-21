import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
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
import { PageHeader } from '@/components/page-header'
import { RetestRequest } from '@/components/retest-request'
import { ReturnToRuns, RunLink } from '@/components/run-link'
import { StatusBadge } from '@/components/status-badge'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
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
import { formatMs, shortId } from '@/lib/format'
import {
  activePollInterval,
  attemptStateMeta,
  checkStatusMeta,
  countHelp,
  decisionMeta,
  isActive,
  rowStateMeta,
  runStateMeta,
  selectionLabel,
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

export const Route = createFileRoute('/runs/$runId')({ component: RunDetailRoute })

const TRIALS_PAGE_SIZE = 50

const VERDICT_FILTERS: Array<{ value: Verdict | 'ALL'; label: string }> = [
  { value: 'ALL', label: '全部' },
  { value: 'PASS', label: '通过' },
  { value: 'FAIL', label: '失败' },
  { value: 'UNKNOWN', label: '未知' },
]

const OUTCOME_FIELDS = [
  { key: 'passed', label: '通过', hint: countHelp.passed, color: 'text-success' },
  { key: 'failed', label: '失败', hint: countHelp.failed, color: 'text-destructive' },
  { key: 'unknown', label: '未知', hint: countHelp.unknown, color: 'text-warning' },
  { key: 'blocked', label: '阻断', hint: countHelp.blocked, color: 'text-destructive' },
] as const

const TOTAL_FIELDS: Array<{ key: keyof Counts; label: string; hint: string }> = [
  { key: 'planned', label: '计划', hint: countHelp.planned },
  ...OUTCOME_FIELDS,
  { key: 'stable', label: '稳定', hint: countHelp.stable },
  { key: 'rows', label: '行数', hint: countHelp.rows },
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

function reportPending(error: unknown) {
  return isApiError(error) && error.code === 'REPORT_PENDING'
}

function RunDetailRoute() {
  const { runId } = Route.useParams()
  return <RunDetailPage key={runId} runId={runId} />
}

function RunDetailPage({ runId }: { runId: string }) {
  const queryClient = useQueryClient()

  const [verdictFilter, setVerdictFilter] = useState<Verdict | 'ALL'>('ALL')
  const [offset, setOffset] = useState(0)
  const [selectedTrialId, setSelectedTrialId] = useState<string | null>(null)
  const [cancelOpen, setCancelOpen] = useState(false)
  const detailRef = useRef<HTMLDivElement | null>(null)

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

  const run = runQuery.data
  const active = run !== undefined && isActive(run.state)
  const terminal = run !== undefined && !active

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
        title="评测运行"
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
                      将停止执行，未完成的试验不再继续。此操作不可撤销。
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
            <ReturnToRuns />
          </>
        }
      />

      {cancelRun.isError && (
        <ErrorAlert>取消失败：{formatApiError(cancelRun.error)}</ErrorAlert>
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
                {terminal ? <RunGate runId={runId} /> : <CardTitle>运行进度</CardTitle>}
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
                  <AlertTitle className="text-warning">局部复测通过后仍需全量回归</AlertTitle>
                  <AlertDescription>本次结论只适用于所选范围，不能据此放行。</AlertDescription>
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
              {summaryQuery.data && <SummaryView summary={summaryQuery.data} />}
              <details open={active}>
                <summary className="cursor-pointer text-sm font-medium">基本信息</summary>
                <dl className="mt-3 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                  <Meta label="被测系统">
                    <span className="text-sm">{run.system.name}</span>{' '}
                    <span className="font-mono text-xs text-muted-foreground">
                      {run.system.id}
                    </span>
                  </Meta>
                  <Meta label="构建版本">
                    <span className="text-sm">{run.build.build}</span>{' '}
                    <span className="font-mono text-xs text-muted-foreground">
                      {run.build.commit ?? run.build.id}
                    </span>
                  </Meta>
                  <Meta label="运行环境">
                    {run.environment ? (
                      <>
                        <span className="text-sm">{run.environment.name}</span>{' '}
                        <span className="font-mono text-xs text-muted-foreground">
                          {run.environment.adapter}
                        </span>
                      </>
                    ) : (
                      '—'
                    )}
                  </Meta>
                  <Meta label="测试集">
                    <span className="font-mono text-xs">
                      {run.suite.id} v{run.suite.version}
                    </span>{' '}
                    <span className="text-sm">{run.suite.name}</span>
                  </Meta>
                  <Meta label="来源">{sourceLabel(run.source)}</Meta>
                  {run.selection.kind === 'failed' && (
                    <Meta label="父运行">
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

          {terminal && <BaselineComparison run={run} />}

          <Card>
            <CardHeader>
              <CardTitle>试验列表</CardTitle>
              <CardDescription>
                {trialsQuery.data
                  ? `共 ${trialsTotal} 条，点击一行展开试验详情。`
                  : '点击一行展开试验详情。'}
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
                <EmptyState title="没有匹配的试验" />
              )}
              {trialsQuery.data && trialsQuery.data.items.length > 0 && (
                <>
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>用例</TableHead>
                        <TableHead>行</TableHead>
                        <TableHead>重复</TableHead>
                        <TableHead>状态</TableHead>
                        <TableHead>Epoch</TableHead>
                        <TableHead>判定</TableHead>
                        <TableHead>原因</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {trialsQuery.data.items.map((trial) => {
                        const isSelected = selectedTrialId === trial.id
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
                              </TableCell>
                              <TableCell
                                className="max-w-xs truncate text-muted-foreground"
                                title={trial.reason ?? undefined}
                              >
                                {trial.reason ?? '—'}
                              </TableCell>
                            </TableRow>
                            {isSelected && (
                              <TableRow>
                                <TableCell
                                  colSpan={7}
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
                                          行{' '}
                                          <span className="font-mono text-xs">
                                            {trial.row_id}
                                          </span>
                                        </span>
                                        <span>重复 {trial.rep}</span>
                                        <span>Epoch {trial.epoch}</span>
                                        {trial.reason && (
                                          <span className="text-muted-foreground">
                                            原因：{trial.reason}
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
                                    <TrialContent trialId={trial.id} active={active} />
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
                        第 {offset + 1}-{Math.min(offset + TRIALS_PAGE_SIZE, trialsTotal)} 条，共{' '}
                        {trialsTotal} 条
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

function RowStateValue({ value }: { value: Stability }) {
  return <StatusBadge meta={rowStateMeta} code={value} />
}

function RunGate({ runId }: { runId: string }) {
  const gateQuery = useQuery({
    queryKey: ['runs', runId, 'gate-decision'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs/{run_id}/gate-decision', {
          params: { path: { run_id: runId } },
        }),
      ),
    retry: false,
    refetchInterval: (query) =>
      reportPending(query.state.error) ? activePollInterval() : false,
    refetchIntervalInBackground: true,
  })

  if (gateQuery.isPending || reportPending(gateQuery.error)) {
    return <LoadingState label="门禁结论加载中…" />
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
        门禁结论获取失败：{formatApiError(gateQuery.error)}
      </ErrorAlert>
    )
  }
  return <GateBadge gate={gateQuery.data} />
}

function GateBadge({
  gate,
  label = '本次封存结论（单次报告）',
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
        失败 {counts.failed}，未知 {counts.unknown}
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

  const compareMutation = useMutation({
    mutationFn: async (basisRunId: string) =>
      unwrap(
        await api.POST('/api/v1/runs/{run_id}/comparisons', {
          params: { path: { run_id: run.id } },
          body: { basis_run_id: basisRunId, policy_version: 'v1' },
        }),
      ),
  })

  return (
    <Card>
      <CardHeader>
        <CardTitle>基线对比</CardTitle>
        <CardDescription>
          选择与本次运行的测试集版本、样本和执行条件一致的基线，查看通过次数与门禁变化。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {baselines.isPending && <LoadingState label="加载基线运行…" />}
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
            基线运行加载失败：{formatApiError(baselines.error)}
          </ErrorAlert>
        )}
        {baselines.isSuccess && options.length === 0 && (
          <EmptyState
            compact
            title={baselines.hasNextPage ? '已加载的运行中没有可比较的基线' : '暂无可比较的基线'}
            description={
              baselines.hasNextPage
                ? '加载更早的运行，查找匹配的基线。'
                : '使用同一测试集版本、范围和重复次数再运行一次。'
            }
          />
        )}
        {options.length > 0 && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="flex min-w-0 flex-1 basis-64 flex-col gap-1">
              <label htmlFor="baseline-run" className="text-xs text-muted-foreground">
                基线运行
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
                <NativeSelectOption value="">请选择基线运行</NativeSelectOption>
                {options.map((item) => (
                  <NativeSelectOption key={item.id} value={item.id}>
                    {item.build.build} · {shortId(item.id)} · {selectionLabel(item.selection)} ·{' '}
                    重复 {item.repeats} 次 · {formatMs(item.created_ms)}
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
            该基线只覆盖局部范围，对比结果可用于定位问题，发布前仍需全量回归。
          </p>
        )}
        {excluded.length > 0 && (
          <details className="text-xs">
            <summary className="cursor-pointer text-muted-foreground">
              查看不可比较的运行（{excluded.length}）
            </summary>
            <ul className="mt-2 max-h-56 divide-y overflow-y-auto">
              {excluded.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <RunLink runId={item.id} short />
                  <span className="break-all">
                    {item.system.id}/{item.build.build} · {item.suite.id} v{item.suite.version} ·{' '}
                    {selectionLabel(item.selection)} · 重复 {item.repeats} 次
                  </span>
                  <span className="text-muted-foreground">{item.mismatches.join('、')}不一致</span>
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
        {compareMutation.data && (
          <ComparisonView result={compareMutation.data} run={run} />
        )}
      </CardContent>
    </Card>
  )
}

function ComparisonView({
  result,
  run,
}: {
  result: components['schemas']['CompareResult']
  run: Run
}) {
  const { comparison, sealed_decision, comparison_decision } = result
  const evidence = comparison.rule_evidence
  const [expanded, setExpanded] = useState<number | null>(null)
  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm">
          与基线 <RunLink runId={comparison.basis_run_id} /> 对比
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <GateBadge gate={sealed_decision} label="单次结论" />
          <GateBadge gate={comparison_decision} label="基线对比结论（对照基线）" />
        </div>
      </div>
      {comparison.changes.length === 0 ? (
        <EmptyState title="无行级计数变化" compact />
      ) : (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>用例</TableHead>
              <TableHead>行</TableHead>
              <TableHead>通过变化</TableHead>
              <TableHead>基线稳定性</TableHead>
              <TableHead>当前稳定性</TableHead>
              <TableHead>基线计数</TableHead>
              <TableHead>当前计数</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {comparison.changes.map((change) => (
              <TableRow key={`${change.case_id}:${change.row_id}`}>
                <TableCell className="font-mono text-xs">{change.case_id}</TableCell>
                <TableCell className="font-mono text-xs">{change.row_id}</TableCell>
                <TableCell className="whitespace-nowrap font-medium tabular-nums">
                  {change.before_counts.passed}/{change.before_counts.planned} →{' '}
                  {change.after_counts.passed}/{change.after_counts.planned}
                </TableCell>
                <TableCell>
                  <RowStateValue value={change.before} />
                </TableCell>
                <TableCell>
                  <RowStateValue value={change.after} />
                </TableCell>
                <TableCell>
                  <RowCountSummary counts={change.before_counts} />
                </TableCell>
                <TableCell>
                  <RowCountSummary counts={change.after_counts} />
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {evidence.length > 0 ? (
        <div className="flex flex-col gap-2">
          <div className="text-sm font-medium">规则与证据定位（每次失败与缺证）</div>
          <div className="@container">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>侧</TableHead>
                  <TableHead>试验</TableHead>
                  <TableHead>规则与判定</TableHead>
                  <TableHead>样本</TableHead>
                  <TableHead>实际 / 预期</TableHead>
                  <TableHead>定位</TableHead>
                  <TableHead>来源与附件</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {evidence.map((entry, index) => (
                  <Fragment key={`${entry.side}:${entry.trial_id}:${entry.check_id}:${index}`}>
                    <TableRow>
                      <TableCell className="text-xs">
                        {entry.side === 'candidate' ? '候选' : '基线'}
                      </TableCell>
                      <TableCell>
                        <Button
                          variant="link"
                          size="xs"
                          className="px-0 font-mono"
                          title={entry.trial_id}
                          aria-label={`查看试验 ${entry.trial_id}`}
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
                          <span className="block text-muted-foreground">{entry.reason}</span>
                        ) : null}
                      </TableCell>
                      <TableCell className="font-mono text-xs">
                        {entry.case_id}/{entry.row_id}#{entry.rep}
                      </TableCell>
                      <TableCell className="font-mono text-xs whitespace-normal wrap-anywhere">
                        实际 {formatValue(entry.actual)}；预期 {formatValue(entry.expected)}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs">
                        {entry.blocking ? '阻断' : '非阻断'}
                        {entry.first_failure ? ' · 首次违反' : ''}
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
                              <CopyButton value={entry.trial_id} label="复制试验 ID" />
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

function SummaryView({ summary }: { summary: Summary }) {
  const { totals } = summary
  const byCase = Object.entries(summary.by_case)

  return (
    <div className="flex flex-col gap-5">
      <Section title={`共 ${totals.planned} 次试验 · ${totals.rows} 行，稳定 ${totals.stable} 行`}>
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
        <Section title="评分">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>用例</TableHead>
                <TableHead>检查</TableHead>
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

function TrialContent({ trialId, active = false }: { trialId: string; active?: boolean }) {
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

  if (trial.isPending) return <LoadingState label="加载试验详情…" />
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
  return <TrialDetailSections detail={trial.data} />
}

function TrialDetailSections({ detail }: { detail: TrialDetail }) {
  const { row, result, evidence = [], attempts, artifacts } = detail

  return (
    <div className="flex flex-col gap-6">
      <Section title="输入行">
        <p className="font-mono text-xs text-muted-foreground">row_id: {row.id}</p>
        {Object.keys(row.values).length === 0 ? (
          <EmptyState title="无输入值" compact />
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

      <Section title="判定检查">
        {!result ? (
          <EmptyState title="尚无判定结果" compact />
        ) : (
          <>
            <div className="flex flex-wrap gap-4 text-xs text-muted-foreground">
              <span className="break-all">
                来源 <span className="font-mono">{result.source_id ?? '—'}</span>
              </span>
              <span>阻断：{result.blocked ? '是' : '否'}</span>
            </div>
            {result.checks.length === 0 ? (
              <EmptyState title="无检查项" compact />
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>检查 ID</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>实际</TableHead>
                    <TableHead>预期</TableHead>
                    <TableHead>阻断</TableHead>
                    <TableHead>原因</TableHead>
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
                        {check.reason ?? '—'}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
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

      {evidence.length > 0 && (
        <Section title="观测证据">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>步骤</TableHead>
                <TableHead>来源</TableHead>
                <TableHead>观测对象</TableHead>
                <TableHead>采集时间</TableHead>
                <TableHead>本地附件引用</TableHead>
                <TableHead>缺证原因</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {evidence.map((entry) => (
                <TableRow key={entry.source}>
                  <TableCell>{entry.step}</TableCell>
                  <TableCell className="font-mono text-xs">{entry.source}</TableCell>
                  <TableCell className="min-w-28 whitespace-normal wrap-anywhere">
                    {entry.object}
                  </TableCell>
                  <TableCell>{formatMs(entry.observed_at_ms)}</TableCell>
                  <TableCell className="whitespace-normal break-all font-mono text-xs">
                    {entry.attachment_ref ?? '—'}
                  </TableCell>
                  <TableCell className="whitespace-normal">{entry.missing_reason ?? '—'}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Section>
      )}

      <Section title="尝试记录">
        {attempts.length === 0 ? (
          <EmptyState title="暂无尝试" compact />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Epoch</TableHead>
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
                  <TableCell className="tabular-nums">{attempt.epoch}</TableCell>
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
                    {attempt.error_code ?? '—'}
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
                <TableHead>Epoch</TableHead>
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
                  <TableCell className="tabular-nums">{artifact.epoch}</TableCell>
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
