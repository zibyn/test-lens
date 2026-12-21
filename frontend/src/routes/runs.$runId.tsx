import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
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
import { RunLink } from '@/components/run-link'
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

const TOTAL_FIELDS: Array<{ key: keyof Counts; label: string; hint: string }> = [
  { key: 'planned', label: '计划', hint: countHelp.planned },
  { key: 'passed', label: '通过', hint: countHelp.passed },
  { key: 'failed', label: '失败', hint: countHelp.failed },
  { key: 'unknown', label: '未知', hint: countHelp.unknown },
  { key: 'blocked', label: '阻断', hint: countHelp.blocked },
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
  const [baselineId, setBaselineId] = useState('')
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
      isApiError(query.state.error) && query.state.error.code === 'REPORT_PENDING'
        ? activePollInterval()
        : false,
    refetchIntervalInBackground: true,
  })

  const gateQuery = useQuery({
    queryKey: ['runs', runId, 'gate-decision'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs/{run_id}/gate-decision', {
          params: { path: { run_id: runId } },
        }),
      ),
    enabled: terminal,
    retry: false,
    refetchInterval: (query) =>
      isApiError(query.state.error) && query.state.error.code === 'REPORT_PENDING'
        ? activePollInterval()
        : false,
    refetchIntervalInBackground: true,
  })

  const baselineRunsQuery = useQuery({
    queryKey: ['runs', 'finished-options'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/runs', { params: { query: { limit: 100, state: 'FINISHED' } } }),
      ),
    enabled: terminal,
  })
  const baselineOptions = (baselineRunsQuery.data?.items ?? []).filter(
    (item) => item.id !== runId,
  )
  const effectiveBaselineId = baselineOptions.some((item) => item.id === baselineId)
    ? baselineId
    : ''

  const compareMutation = useMutation({
    mutationFn: async (basisRunId: string) =>
      unwrap(
        await api.POST('/api/v1/runs/{run_id}/comparisons', {
          params: { path: { run_id: runId } },
          body: { basis_run_id: basisRunId, policy_version: 'v1' },
        }),
      ),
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

  const trialDetailQuery = useQuery({
    queryKey: ['trials', selectedTrialId],
    queryFn: async () => {
      if (!selectedTrialId) {
        throw new Error('未选择试验')
      }
      return unwrap(
        await api.GET('/api/v1/trials/{trial_id}', {
          params: { path: { trial_id: selectedTrialId } },
        }),
      )
    },
    enabled: selectedTrialId !== null,
    retry: false,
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

  const summaryError = summaryQuery.error
  const reportPending = isApiError(summaryError) && summaryError.code === 'REPORT_PENDING'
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
            <Button variant="outline" asChild>
              <Link to="/runs">返回列表</Link>
            </Button>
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
            <CardHeader>
              <CardTitle>基本信息</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Meta label="状态">
                  <StatusBadge meta={runStateMeta} code={run.state} />
                </Meta>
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
                <Meta label="选择范围">
                  {selectionLabel(run.selection)}
                  {run.selection.kind === 'failed' && (
                    <span className="ml-2 text-xs text-muted-foreground">
                      父运行 <RunLink runId={run.selection.parent_run_id} short />
                    </span>
                  )}
                </Meta>
                <Meta label="重复次数">{run.repeats}</Meta>
                <Meta label="进度">
                  <span className="tabular-nums">
                    {run.settled} / {run.expected}
                  </span>
                </Meta>
                <Meta label="创建时间">{formatMs(run.created_ms)}</Meta>
                <Meta label="结束时间">{formatMs(run.ended_ms)}</Meta>
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>单次报告与封存结果</CardTitle>
              <CardDescription>
                单次报告封存结果与基线对比结论分别标注；指标汇总与评分来自本次运行快照。
              </CardDescription>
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
            <CardContent>
              {!terminal && (
                <p className="text-sm text-muted-foreground">
                  运行尚未结束，进入终态后自动加载汇总与报告。
                </p>
              )}
              {terminal && summaryQuery.isPending && <LoadingState label="加载汇总…" />}
              {terminal &&
                summaryQuery.isError &&
                (reportPending ? (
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
                <SummaryView summary={summaryQuery.data} gate={gateQuery.data} />
              )}
            </CardContent>
          </Card>

          {terminal && (
            <Card>
              <CardHeader>
                <CardTitle>基线对比</CardTitle>
                <CardDescription>
                  选择一次已完成的同口径运行作为基线，计算用例行稳定性变化与门禁结论。
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-4">
                <div className="flex flex-wrap items-end gap-3">
                  <div className="flex min-w-64 flex-1 flex-col gap-1">
                    <label htmlFor="baseline-run" className="text-xs text-muted-foreground">
                      基线运行
                    </label>
                    <NativeSelect
                      id="baseline-run"
                      className="w-full"
                      value={effectiveBaselineId}
                      onChange={(event) => {
                        setBaselineId(event.target.value)
                        compareMutation.reset()
                      }}
                    >
                      <NativeSelectOption value="">请选择基线运行</NativeSelectOption>
                      {baselineOptions.map((item) => (
                        <NativeSelectOption key={item.id} value={item.id}>
                          {`${shortId(item.id)} · ${item.system.id}/${item.build.build} · ${item.suite.id} v${item.suite.version} · ${formatMs(item.created_ms)}`}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                  <Button
                    type="button"
                    disabled={!effectiveBaselineId || compareMutation.isPending}
                    onClick={() => {
                      if (effectiveBaselineId) {
                        compareMutation.mutate(effectiveBaselineId)
                      }
                    }}
                  >
                    {compareMutation.isPending && <Spinner data-icon="inline-start" />}
                    计算对比
                  </Button>
                </div>
                {compareMutation.isError && (
                  <ErrorAlert>对比失败：{formatApiError(compareMutation.error)}</ErrorAlert>
                )}
                {compareMutation.data && (
                  <ComparisonView result={compareMutation.data} run={run} />
                )}
              </CardContent>
            </Card>
          )}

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
                                    {trialDetailQuery.isPending && <LoadingState />}
                                    {trialDetailQuery.isError && (
                                      <ErrorAlert
                                        action={
                                          <Button
                                            type="button"
                                            variant="outline"
                                            size="sm"
                                            onClick={() => void trialDetailQuery.refetch()}
                                          >
                                            重试
                                          </Button>
                                        }
                                      >
                                        加载失败：{formatApiError(trialDetailQuery.error)}
                                      </ErrorAlert>
                                    )}
                                    {trialDetailQuery.data && (
                                      <TrialDetailSections detail={trialDetailQuery.data} />
                                    )}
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
      <dd className="mt-1 text-sm">{children}</dd>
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

function GateBadge({
  gate,
  label = '本次封存结论（单次报告）',
}: {
  gate: GateDecision
  label?: string
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm text-muted-foreground">{label}</span>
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

function ComparisonView({
  result,
  run,
}: {
  result: components['schemas']['CompareResult']
  run: Run
}) {
  const { comparison, sealed_decision, comparison_decision } = result
  const evidence = comparison.rule_evidence
  return (
    <div className="flex flex-col gap-4 rounded-lg border p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="text-sm">
          与基线 <RunLink runId={comparison.basis_run_id} /> 对比
        </div>
        <div className="flex flex-wrap items-center gap-4">
          <GateBadge gate={sealed_decision} label="本次封存结论（单次报告）" />
          <GateBadge gate={comparison_decision} label="基线对比结论（对照基线）" />
        </div>
      </div>
      {run.selection.kind !== 'all' && (
        <Alert>
          <AlertTitle>局部复测范围</AlertTitle>
          <AlertDescription>
            本次运行只覆盖局部范围；局部复测通过后仍需全量回归，也不能与全量基线直接比较。
          </AlertDescription>
        </Alert>
      )}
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
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>侧</TableHead>
                  <TableHead>规则与判定</TableHead>
                  <TableHead>样本</TableHead>
                  <TableHead>试验</TableHead>
                  <TableHead>实际 / 预期</TableHead>
                  <TableHead>定位</TableHead>
                  <TableHead>来源与附件</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {evidence.map((entry, index) => (
                  <TableRow
                    key={`${entry.side}:${entry.trial_id}:${entry.check_id}:${index}`}
                  >
                    <TableCell className="text-xs">
                      {entry.side === 'candidate' ? '候选' : '基线'}
                    </TableCell>
                    <TableCell className="whitespace-normal font-mono text-xs">
                      {entry.check_id}（{entry.status}）
                      {entry.reason ? (
                        <span className="block text-muted-foreground">{entry.reason}</span>
                      ) : null}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {entry.case_id}/{entry.row_id}#{entry.rep}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {shortId(entry.trial_id)}
                    </TableCell>
                    <TableCell className="whitespace-normal break-all font-mono text-xs">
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

function SummaryView({ summary, gate }: { summary: Summary; gate?: GateDecision }) {
  const byCase = Object.entries(summary.by_case)

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        {gate ? (
          <GateBadge gate={gate} />
        ) : (
          <span className="text-sm text-muted-foreground">门禁结论加载中…</span>
        )}
      </div>

      <Section title="总计">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          {TOTAL_FIELDS.map(({ key, label, hint }) => (
            <Card key={key} size="sm">
              <CardContent className="flex flex-col gap-1">
                <div className="cursor-help text-xs text-muted-foreground" title={hint}>
                  {label}
                </div>
                <div className="text-xl font-semibold tabular-nums">{summary.totals[key]}</div>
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

      <Section title="评分">
        {summary.scores.length === 0 ? (
          <EmptyState title="无评分" compact />
        ) : (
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
        )}
      </Section>
    </div>
  )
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
              <span>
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
                      <TableCell className="whitespace-normal break-all font-mono text-xs">
                        {formatValue(check.actual)}
                      </TableCell>
                      <TableCell className="whitespace-normal break-all font-mono text-xs">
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
                  <TableCell className="whitespace-normal break-all">{entry.object}</TableCell>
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
