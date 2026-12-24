import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { ActivityIcon, CompassIcon, PlayIcon } from 'lucide-react'
import { useState } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import { CopyButton } from '@/components/copy-button'
import { HealthCheckList, useHealthQuery } from '@/components/health-checks'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { RunTable } from '@/components/run-table'
import { ExplorationTaskStatus } from '@/components/exploration-task-summary'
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { type ExplorationRequest } from '@/lib/exploration'
import { formatMs } from '@/lib/format'
import { activePollInterval, isActive } from '@/lib/run-status'

export const Route = createFileRoute('/')({ component: OverviewPage })

function OverviewPage() {
  const [showHealth, setShowHealth] = useState(false)

  const health = useHealthQuery(showHealth)

  const explorations = useQuery({
    queryKey: ['exploration-requests', 'recent'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/exploration-requests', { params: { query: { limit: 5 } } }),
      ),
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  })

  const runs = useQuery({
    queryKey: ['runs', 'recent'],
    queryFn: async () => unwrap(await api.GET('/api/v1/runs', { params: { query: { limit: 5 } } })),
    refetchInterval: (query) =>
      query.state.data?.items.some((run) => isActive(run.state)) ? activePollInterval() : false,
    refetchIntervalInBackground: true,
  })

  const taskItems = explorations.data?.items ?? []
  const runItems = runs.data?.items ?? []
  const selfTest = `node selftest/run.mjs --url ${window.location.origin} --build local`
  const body = health.data

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="工作台"
        description="从一次带证据的探索开始，把确认过的发现变成可复测的测试集与检查项。"
      />

      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CompassIcon className="size-4" aria-hidden="true" />
              开始探索
            </CardTitle>
            <CardDescription>
              先选择授权站点、填写目标，网址会按站点入口自动填入；由服务器浏览器与模型执行，完成后回到这里复核发现。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Button asChild>
              <Link to="/explorations/new">开始探索</Link>
            </Button>
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <PlayIcon className="size-4" aria-hidden="true" />
              开始测试
            </CardTitle>
            <CardDescription>
              选择被测对象、被测版本和测试集版本。完成后可版本对比、查看失败证据并发起复测。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            <Button asChild>
              <Link to="/runs">开始测试</Link>
            </Button>
            <Button variant="outline" asChild>
              <Link to="/suites" hash="suite-list">选择测试集</Link>
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>最近探索任务</CardTitle>
          <CardDescription>
            最近 5 个探索任务，与探索任务列表采用同一状态摘要；已关联结果只出现一次。
          </CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              <Link to="/explorations">查看全部探索任务</Link>
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          {explorations.isPending && <LoadingState />}
          {explorations.isError && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void explorations.refetch()}
                >
                  重试
                </Button>
              }
            >
              加载失败：{formatApiError(explorations.error)}
            </ErrorAlert>
          )}
          {explorations.data && taskItems.length === 0 && (
            <EmptyState
              title="还没有探索任务"
              description="点击“开始探索”，选择站点并填写目标。"
            />
          )}
          {explorations.data && taskItems.length > 0 && (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>探索任务</TableHead>
                    <TableHead>网址 / 目标</TableHead>
                    <TableHead>状态 / 结果</TableHead>
                    <TableHead>创建时间</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {taskItems.map((item: ExplorationRequest) => (
                    <TableRow key={item.id}>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <Link
                            to="/explorations/tasks/$requestId"
                            params={{ requestId: item.id }}
                            className="rounded-sm font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            title={item.id}
                          >
                            {item.id.slice(0, 12)}…
                          </Link>
                          <CopyButton value={item.id} label="复制请求编号" />
                        </div>
                      </TableCell>
                      <TableCell className="max-w-72 whitespace-normal">
                        <div className="break-all font-mono text-xs text-muted-foreground">
                          {item.url}
                        </div>
                        <div className="mt-0.5 text-sm">{item.goal}</div>
                      </TableCell>
                      <TableCell>
                        <ExplorationTaskStatus request={item} />
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatMs(item.created_ms)}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>最近运行</CardTitle>
          <CardDescription>最近创建的 5 次测试运行。进行中的运行会自动刷新。</CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              <Link to="/runs" search={{ view: 'history' }}>查看全部运行</Link>
            </Button>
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
              {formatApiError(runs.error)}
            </ErrorAlert>
          )}
          {runs.isSuccess && runItems.length === 0 && (
            <Empty>
              <EmptyHeader className="max-w-lg">
                <EmptyTitle>从见微自测开始</EmptyTitle>
                <EmptyDescription>
                  在项目根目录运行以下命令，检查当前实例的被测版本历史、测试集和依赖状态。
                  将 local 换成实际被测版本号，运行后刷新此页查看结果。
                </EmptyDescription>
              </EmptyHeader>
              <div className="flex max-w-full items-center gap-2 rounded-md bg-muted px-3 py-2">
                <code className="min-w-0 text-left text-xs break-all">{selfTest}</code>
                <CopyButton value={selfTest} label="复制自测命令" />
              </div>
            </Empty>
          )}
          {runs.isSuccess && runItems.length > 0 && (
            <RunTable runs={runItems} />
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ActivityIcon className="size-4" aria-hidden="true" />
            系统状态
          </CardTitle>
          <CardDescription>查看数据库、缓存和对象存储的连接状态。</CardDescription>
          <CardAction>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-expanded={showHealth}
              onClick={() => setShowHealth((prev) => !prev)}
            >
              {showHealth ? '收起健康检查' : '展开健康检查'}
            </Button>
          </CardAction>
        </CardHeader>
        {showHealth && (
          <CardContent>
            {health.isPending && <LoadingState label="检测中…" />}
            {health.isError && (
              <div className="flex items-center justify-between gap-3">
                <ErrorAlert
                  className="flex-1"
                  action={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => void health.refetch()}
                    >
                      重试
                    </Button>
                  }
                >
                  无法连接后端：{health.error.message}
                </ErrorAlert>
                <Badge variant="destructive">异常</Badge>
              </div>
            )}
            {body && <HealthCheckList checks={body.checks} />}
          </CardContent>
        )}
      </Card>
    </div>
  )
}
