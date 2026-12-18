import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useEffect, useState, type KeyboardEvent, type ReactNode } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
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
import { formatMs } from '@/lib/format'
import {
  activePollInterval,
  attemptStateMeta,
  checkStatusMeta,
  decisionMeta,
  isActive,
  modeLabels,
  rowStateMeta,
  runStateMeta,
  scopeLabels,
  trialStateMeta,
  verdictMeta,
  type Verdict,
} from '@/lib/run-status'

type Counts = components['schemas']['Counts']
type Summary = components['schemas']['Summary']
type TrialDetail = components['schemas']['Detail']

export const Route = createFileRoute('/runs/$runId')({ component: RunDetailRoute })

const TRIALS_PAGE_SIZE = 50

const VERDICT_FILTERS: Array<{ value: Verdict | 'ALL'; label: string }> = [
  { value: 'ALL', label: '全部' },
  { value: 'PASS', label: 'PASS' },
  { value: 'FAIL', label: 'FAIL' },
  { value: 'UNKNOWN', label: 'UNKNOWN' },
]

const TOTAL_FIELDS: Array<{ key: keyof Counts; label: string }> = [
  { key: 'planned', label: '计划' },
  { key: 'passed', label: '通过' },
  { key: 'failed', label: '失败' },
  { key: 'unknown', label: '未知' },
  { key: 'blocked', label: '阻断' },
  { key: 'stable', label: '稳定' },
  { key: 'rows', label: '行数' },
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

  const runQuery = useQuery({
    queryKey: ['runs', runId],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/runs/{run_id}', { params: { path: { run_id: runId } } })),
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

  const cancelRun = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST('/api/v1/runs/{run_id}/cancel', { params: { path: { run_id: runId } } }),
      ),
    onSuccess: (updated) => {
      queryClient.setQueryData(['runs', runId], updated)
      void queryClient.invalidateQueries({ queryKey: ['runs'], exact: true })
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

  function handleTrialRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, trialId: string) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      setSelectedTrialId(trialId)
    }
  }

  const summaryError = summaryQuery.error
  const reportPending = isApiError(summaryError) && summaryError.code === 'REPORT_PENDING'
  const trialsTotal = trialsQuery.data?.total ?? 0
  const safeRunId = encodeURIComponent(runId)

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="评测运行"
        description={<span className="font-mono text-xs">{runId}</span>}
        actions={
          <>
            {run && active && (
              <Button
                type="button"
                variant="destructive"
                disabled={cancelRun.isPending || run.state === 'CANCELLING'}
                onClick={() => cancelRun.mutate()}
              >
                {(cancelRun.isPending || run.state === 'CANCELLING') && (
                  <Spinner data-icon="inline-start" />
                )}
                {run.state === 'CANCELLING'
                  ? '取消中…'
                  : cancelRun.isPending
                    ? '提交中…'
                    : '取消运行'}
              </Button>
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
        <ErrorAlert>加载失败：{formatApiError(runQuery.error)}</ErrorAlert>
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
                <Meta label="目标">
                  <span className="font-mono text-xs">
                    {run.target.id}@{run.target.rev}
                  </span>
                </Meta>
                <Meta label="测试集">
                  <span className="font-mono text-xs">
                    {run.suite.id}@{run.suite.rev}
                  </span>
                </Meta>
                <Meta label="模式">
                  {modeLabels[run.mode]}（<span className="font-mono">{run.mode}</span>）
                </Meta>
                <Meta label="范围">
                  {scopeLabels[run.scope]}（<span className="font-mono">{run.scope}</span>）
                </Meta>
                <Meta label="重复次数">{run.repeats}</Meta>
                <Meta label="计划试验">{run.expected}</Meta>
                <Meta label="已结算">{run.settled}</Meta>
                <Meta label="进度">
                  <span className="tabular-nums">
                    {run.settled} / {run.expected}
                  </span>
                </Meta>
                <Meta label="基准运行（basis_id）">
                  {run.basis_id ? <RunLink runId={run.basis_id} /> : '—'}
                </Meta>
                <Meta label="父运行（parent_id）">
                  {run.parent_id ? <RunLink runId={run.parent_id} /> : '—'}
                </Meta>
                <Meta label="创建时间">{formatMs(run.created_ms)}</Meta>
                <Meta label="结束时间">{formatMs(run.ended_ms)}</Meta>
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>结果汇总</CardTitle>
              <CardDescription>
                直接展示后端 summary 快照，不在前端计算达标率或判定结论。
              </CardDescription>
              {summaryQuery.data && (
                <CardAction>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" size="sm" asChild>
                      <a href={`/api/v1/runs/${safeRunId}/reports/test`} download>
                        下载测试报告
                      </a>
                    </Button>
                    <Button variant="outline" size="sm" asChild>
                      <a href={`/api/v1/runs/${safeRunId}/reports/analysis`} download>
                        下载分析报告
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
                  <ErrorAlert>汇总加载失败：{formatApiError(summaryQuery.error)}</ErrorAlert>
                ))}
              {summaryQuery.data && <SummaryView summary={summaryQuery.data} />}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>试验列表</CardTitle>
              <CardDescription>
                {trialsQuery.data
                  ? `共 ${trialsTotal} 条，点击一行按需加载试验详情。`
                  : '点击一行按需加载试验详情。'}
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
                <ErrorAlert>加载失败：{formatApiError(trialsQuery.error)}</ErrorAlert>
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
                      {trialsQuery.data.items.map((trial) => (
                        <TableRow
                          key={trial.id}
                          data-state={selectedTrialId === trial.id ? 'selected' : undefined}
                          tabIndex={0}
                          className="cursor-pointer"
                          onClick={() => setSelectedTrialId(trial.id)}
                          onKeyDown={(event) => handleTrialRowKeyDown(event, trial.id)}
                        >
                          <TableCell className="font-mono text-xs">{trial.case_id}</TableCell>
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
                      ))}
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
                          onClick={() => setOffset(Math.max(0, offset - TRIALS_PAGE_SIZE))}
                        >
                          上一页
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={offset + TRIALS_PAGE_SIZE >= trialsTotal}
                          onClick={() => setOffset(offset + TRIALS_PAGE_SIZE)}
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

          {selectedTrialId && (
            <Card>
              <CardHeader>
                <CardTitle>试验详情</CardTitle>
                <CardDescription className="font-mono text-xs">
                  {selectedTrialId}
                </CardDescription>
                <CardAction>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setSelectedTrialId(null)}
                  >
                    关闭
                  </Button>
                </CardAction>
              </CardHeader>
              <CardContent>
                {trialDetailQuery.isPending && <LoadingState />}
                {trialDetailQuery.isError && (
                  <ErrorAlert>加载失败：{formatApiError(trialDetailQuery.error)}</ErrorAlert>
                )}
                {trialDetailQuery.data && <TrialDetailView detail={trialDetailQuery.data} />}
              </CardContent>
            </Card>
          )}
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

function RowStateValue({ value }: { value: keyof typeof rowStateMeta }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <StatusBadge meta={rowStateMeta} code={value} />
      <span className="font-mono text-xs text-muted-foreground">{value}</span>
    </span>
  )
}

function SummaryView({ summary }: { summary: Summary }) {
  const byCase = Object.entries(summary.by_case)

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm text-muted-foreground">判定结论</span>
        <StatusBadge meta={decisionMeta} code={summary.decision} />
        <span className="font-mono text-xs text-muted-foreground">{summary.decision}</span>
        {summary.basis_id && (
          <span className="text-xs text-muted-foreground">
            基准：<RunLink runId={summary.basis_id} />
          </span>
        )}
      </div>

      <Section title="总计">
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-7">
          {TOTAL_FIELDS.map(({ key, label }) => (
            <Card key={key} size="sm">
              <CardContent className="flex flex-col gap-1">
                <div className="text-xs text-muted-foreground">{label}</div>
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
                {TOTAL_FIELDS.map(({ key, label }) => (
                  <TableHead key={key}>{label}</TableHead>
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

      <Section title="变化对比">
        {summary.changes.length === 0 ? (
          <EmptyState title="无变化" compact />
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>用例</TableHead>
                <TableHead>行</TableHead>
                <TableHead>之前</TableHead>
                <TableHead>之后</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {summary.changes.map((change) => (
                <TableRow key={`${change.case_id}:${change.row_id}`}>
                  <TableCell className="font-mono text-xs">{change.case_id}</TableCell>
                  <TableCell className="font-mono text-xs">{change.row_id}</TableCell>
                  <TableCell>
                    <RowStateValue value={change.before} />
                  </TableCell>
                  <TableCell>
                    <RowStateValue value={change.after} />
                  </TableCell>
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

function TrialDetailView({ detail }: { detail: TrialDetail }) {
  const { trial, row, result, attempts, artifacts } = detail

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="font-mono text-xs text-muted-foreground">{trial.id}</span>
        <StatusBadge meta={trialStateMeta} code={trial.state} />
        {trial.verdict ? (
          <StatusBadge meta={verdictMeta} code={trial.verdict} />
        ) : (
          <span className="text-muted-foreground">未判定</span>
        )}
        <span>
          用例 <span className="font-mono text-xs">{trial.case_id}</span>
        </span>
        <span>
          行 <span className="font-mono text-xs">{trial.row_id}</span>
        </span>
        <span>重复 {trial.rep}</span>
        <span>Epoch {trial.epoch}</span>
        {trial.reason && <span className="text-muted-foreground">原因：{trial.reason}</span>}
      </div>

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
                source_id:{' '}
                <span className="font-mono">{result.source_id ?? '—'}</span>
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
              <summary className="cursor-pointer text-xs text-muted-foreground">facts</summary>
              <pre className="mt-2 max-h-64 overflow-auto rounded-md bg-muted p-3 font-mono text-xs">
                {JSON.stringify(result.facts, null, 2)}
              </pre>
            </details>
          </>
        )}
      </Section>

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

      <Section title="附件">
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
