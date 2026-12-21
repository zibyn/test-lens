import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { ActivityIcon, CompassIcon, PlayIcon } from 'lucide-react'
import { useState } from 'react'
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/components/ui/empty'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { reviewStatusMeta, stopReasonMeta, type ExplorationListItem } from '@/lib/exploration'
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
  const [showHealth, setShowHealth] = useState(false)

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
    enabled: showHealth,
    retry: false,
    refetchInterval: showHealth ? 10_000 : false,
  })

  const explorations = useQuery({
    queryKey: ['explorations', 'recent'],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/explorations', { params: { query: { limit: 5 } } }),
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

  const explorationItems = explorations.data?.items ?? []
  const runItems = runs.data?.items ?? []
  const selfTest = `node selftest/run.mjs --url ${window.location.origin} --build local`
  const body = health.data

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="工作台"
        description="从一次带证据的探索开始，把确认过的问题变成可复测任务。"
      />

      <div className="grid gap-4 sm:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CompassIcon className="size-4" aria-hidden="true" />
              探索网址
            </CardTitle>
            <CardDescription>
              新用户只填网址和目标。执行器未连接时可下载受限请求，等待结果，不显示虚假进度。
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
              运行回归
            </CardTitle>
            <CardDescription>
              已有项目直接选择系统、构建版本与测试集版本，运行正式回归并查看对比与复测入口。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-2">
            <Button asChild>
              <Link to="/runs">新建回归运行</Link>
            </Button>
            <Button variant="outline" asChild>
              <Link to="/suites">选择正式任务</Link>
            </Button>
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>最近发现与复核</CardTitle>
          <CardDescription>最近 5 条探索记录；待复核与已确认的发现会显示最新复核状态。</CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              <Link to="/explorations">查看全部探索</Link>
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
          {explorations.data && explorationItems.length === 0 && (
            <EmptyState
              title="还没有探索发现"
              description="点击上方“探索网址”，只需填写网址和目标即可开始。"
            />
          )}
          {explorations.data && explorationItems.length > 0 && (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>探索</TableHead>
                    <TableHead>网址 / 目标</TableHead>
                    <TableHead>停止原因</TableHead>
                    <TableHead>步骤 / 缺证</TableHead>
                    <TableHead>复核状态</TableHead>
                    <TableHead>创建时间</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {explorationItems.map((item: ExplorationListItem) => (
                    <TableRow key={item.id}>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <Link
                            to="/explorations/$explorationId"
                            params={{ explorationId: item.id }}
                            className="rounded-sm font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                          >
                            {item.id.slice(0, 12)}…
                          </Link>
                          <CopyButton value={item.id} label="复制探索 ID" />
                        </div>
                      </TableCell>
                      <TableCell className="max-w-72 whitespace-normal">
                        <div className="break-all font-mono text-xs text-muted-foreground">
                          {item.url}
                        </div>
                        <div className="mt-0.5 text-sm">{item.goal}</div>
                      </TableCell>
                      <TableCell>
                        <StatusBadge
                          meta={{ [item.stop_reason]: stopReasonMeta(item.stop_reason) }}
                          code={item.stop_reason}
                        />
                      </TableCell>
                      <TableCell className="text-xs tabular-nums text-muted-foreground">
                        {item.steps_count} 步 / 缺证 {item.missing_evidence_count}
                      </TableCell>
                      <TableCell>
                        <Badge variant={reviewStatusMeta(item.latest_review ?? null).variant}>
                          {reviewStatusMeta(item.latest_review ?? null).label}
                        </Badge>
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
                  在项目根目录运行以下命令，检查当前实例的构建历史、测试集和依赖状态。
                  将 local 换成实际构建号，运行后刷新此页查看结果。
                </EmptyDescription>
              </EmptyHeader>
              <div className="flex max-w-full items-center gap-2 rounded-md bg-muted px-3 py-2">
                <code className="min-w-0 text-left text-xs break-all">{selfTest}</code>
                <CopyButton value={selfTest} label="复制自测命令" />
              </div>
            </Empty>
          )}
          {runs.isSuccess && runItems.length > 0 && (
            <div className="overflow-x-auto">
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
            </div>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <ActivityIcon className="size-4" aria-hidden="true" />
            系统状态
          </CardTitle>
          <CardDescription>基础服务健康已从首屏移开，需要时可展开查看。</CardDescription>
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
        )}
      </Card>
    </div>
  )
}
