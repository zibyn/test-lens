import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { RunLink } from '@/components/run-link'
import { StatusBadge } from '@/components/status-badge'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatMs } from '@/lib/format'
import { activePollInterval, isActive, runStateMeta, selectionLabel } from '@/lib/run-status'

type HealthResponse = components['schemas']['HealthResponse']

const checkLabels: Record<string, string> = {
  database: 'PostgreSQL',
  redis: 'Redis',
  storage: 'RustFS',
}

export const Route = createFileRoute('/')({ component: OverviewPage })

function OverviewPage() {
  const health = useQuery({
    queryKey: ['health'],
    queryFn: async (): Promise<HealthResponse> => {
      const { data, error } = await api.GET('/api/health')
      const body = data ?? error
      if (!body) {
        throw new Error('无法连接后端服务')
      }
      return body
    },
    retry: false,
    refetchInterval: 10_000,
  })

  const runs = useQuery({
    queryKey: ['runs', 'recent'],
    queryFn: async () => unwrap(await api.GET('/api/v1/runs', { params: { query: { limit: 5 } } })),
    refetchInterval: (query) =>
      query.state.data?.items.some((run) => isActive(run.state)) ? activePollInterval() : false,
    refetchIntervalInBackground: true,
  })

  const body = health.data
  const runItems = runs.data?.items ?? []

  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="概览" description="查看服务状态与最近的评测运行。" />

      <Card>
        <CardHeader>
          <CardTitle>基础服务</CardTitle>
          <CardDescription>实时检查 PostgreSQL、Redis 与 RustFS 状态，每 10 秒刷新。</CardDescription>
        </CardHeader>
        <CardContent>
          {health.isPending && <LoadingState label="检测中…" />}
          {health.isError && (
            <div className="flex items-center justify-between gap-3">
              <ErrorAlert
                className="flex-1"
                action={
                  <Button variant="outline" size="sm" onClick={() => void health.refetch()}>
                    重试
                  </Button>
                }
              >
                无法连接后端：{health.error.message}
              </ErrorAlert>
              <Badge variant="destructive">异常</Badge>
            </div>
          )}
          {body && (
            <div>
              {Object.entries(body.checks).map(([name, check]) => (
                <div
                  key={name}
                  className="flex items-center justify-between border-b py-2.5 last:border-b-0"
                >
                  <span className="text-sm">{checkLabels[name] ?? name}</span>
                  <div className="flex items-center gap-3">
                    {check.detail && (
                      <span className="max-w-md truncate text-xs text-muted-foreground">
                        {check.detail}
                      </span>
                    )}
                    <Badge variant={check.ok ? 'success' : 'destructive'}>
                      {check.ok ? '正常' : '异常'}
                    </Badge>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>最近运行</CardTitle>
          <CardDescription>最近创建的 5 次评测运行。进行中的运行会自动刷新。</CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              <Link to="/runs">查看全部运行</Link>
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          {runs.isPending && <LoadingState />}
          {runs.isError && (
            <ErrorAlert
              action={
                <Button variant="outline" size="sm" onClick={() => void runs.refetch()}>
                  重试
                </Button>
              }
            >
              {formatApiError(runs.error)}
            </ErrorAlert>
          )}
          {runs.isSuccess && runItems.length === 0 && (
            <EmptyState
              title="还没有评测运行"
              description="在运行页创建第一次运行后，这里会显示最新状态。"
            />
          )}
          {runs.isSuccess && runItems.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>运行</TableHead>
                  <TableHead>被测系统 / 构建</TableHead>
                  <TableHead>测试集</TableHead>
                  <TableHead>选择范围</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead>进度</TableHead>
                  <TableHead>创建时间</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {runItems.map((run) => (
                  <TableRow key={run.id}>
                    <TableCell>
                      <div className="flex items-center gap-1">
                        <RunLink runId={run.id} short />
                        <CopyButton value={run.id} label="复制运行 ID" />
                      </div>
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {run.system.name} / {run.build.build}
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {run.suite.id} v{run.suite.version}
                    </TableCell>
                    <TableCell>{selectionLabel(run.selection)}</TableCell>
                    <TableCell>
                      <StatusBadge meta={runStateMeta} code={run.state} />
                    </TableCell>
                    <TableCell className="tabular-nums">
                      {run.settled} / {run.expected}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatMs(run.created_ms)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
