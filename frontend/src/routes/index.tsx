import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { ActivityIcon, BarChart3Icon, CompassIcon, PlayIcon, UploadIcon } from 'lucide-react'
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
import { useSession } from '@/lib/session'

export const Route = createFileRoute('/')({ component: OverviewPage })

function OverviewPage() {
  const [showHealth, setShowHealth] = useState(false)
  const sessionQuery = useSession()
  const isAdmin = sessionQuery.data?.user.is_admin === true

  const health = useHealthQuery(showHealth)

  const targets = useQuery({
    queryKey: ['browser-targets'],
    queryFn: async () => unwrap(await api.GET('/api/v1/browser-targets')),
  })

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
  const targetItems = targets.data?.items ?? []
  const selfTest = `node selftest/run.mjs --url ${window.location.origin} --build local`
  const body = health.data

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="工作台"
        description="按手里已有的材料选择要完成的事：开始测试、导入评测、探索网页或查看结果。每个入口列出前提和产物。"
        actions={
          isAdmin ? (
            <Button variant="outline" size="sm" asChild>
              <Link to="/systems">被测对象与接入</Link>
            </Button>
          ) : undefined
        }
      />

      <div className="grid gap-4 sm:grid-cols-2" aria-label="任务入口">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <PlayIcon className="size-4" aria-hidden="true" />
              开始测试
            </CardTitle>
            <CardDescription>
              选择被测对象、被测版本和测试集版本，由平台执行已发布的步骤并收集证据；完成后可对比版本、查看失败证据并发起复测。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">前提：</span>
              已登记被测对象和被测版本、已发布测试集版本；平台执行还需要可用的运行环境。
            </p>
            <p>
              <span className="font-medium">产物：</span>
              测试运行、逐样例判定与证据、单次报告、版本对比和问题复验记录。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button asChild>
                <Link to="/runs">开始测试</Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/systems">准备被测对象</Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/suites">准备测试集</Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/environments">配置运行环境</Link>
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <UploadIcon className="size-4" aria-hidden="true" />
              导入评测
            </CardTitle>
            <CardDescription>
              提交项目脚本或评测工具已经采集的助手答复、工具事件和业务记录，由平台按测试集版本逐样例判定。导入本身不会调用被测对象。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">前提：</span>
              已发布测试集版本，以及外部工具采集的观测记录；可按样例表格填写或粘贴 JSON，无需先做网页探索。
            </p>
            <p>
              <span className="font-medium">产物：</span>
              逐样例判定、证据来源与缺证检查；失败检查可建立测试问题并继续局部或全量复验。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button asChild>
                <Link to="/runs/import">导入评测</Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/suites">设计评测标准</Link>
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CompassIcon className="size-4" aria-hidden="true" />
              探索网页
            </CardTitle>
            <CardDescription>
              选择被测对象的访问入口、填写目标，网址会按入口地址自动填入；由服务器浏览器与模型执行，完成后回到这里复核发现。探索是可选的准备步骤，不是正式判定。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">前提：</span>
              被测对象已配置访问入口（由管理员维护），部署侧已配置兼容模型；探索会在入口对应的页面内写入测试数据。
            </p>
            <p>
              <span className="font-medium">产物：</span>
              探索任务与探索记录、实际操作步骤与截图、可人工复核的发现，确认后可补充预期并发布为测试集版本。
            </p>
            {targets.isPending && <LoadingState label="加载访问入口…" />}
            {targets.isError && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void targets.refetch()}
                  >
                    重试
                  </Button>
                }
              >
                加载访问入口失败：{formatApiError(targets.error)}
              </ErrorAlert>
            )}
            {targets.isSuccess && targetItems.length === 0 && (
              <div className="flex flex-col gap-2 rounded-lg border p-3">
                <EmptyState
                  compact
                  title="尚未配置访问入口"
                  description={
                    isAdmin
                      ? '请先在「被测对象」中配置访问入口，配置后才能启动网页探索。'
                      : '请联系管理员配置访问入口后再启动网页探索。'
                  }
                />
                {isAdmin && (
                  <div>
                    <Button variant="outline" size="sm" asChild>
                      <Link to="/systems">配置访问入口</Link>
                    </Button>
                  </div>
                )}
                <div>
                  <Button type="button" disabled>
                    开始探索
                  </Button>
                </div>
              </div>
            )}
            {targets.isSuccess && targetItems.length > 0 && (
              <div>
                <Button asChild>
                  <Link to="/explorations/new">开始探索</Link>
                </Button>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              模型未配置时，启动探索会提示「模型未配置」；已发布的步骤测试和导入评测仍可正常使用。
            </p>
            {isAdmin && (
              <div>
                <Button variant="outline" asChild>
                  <Link to="/systems">管理访问入口与凭据</Link>
                </Button>
              </div>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <BarChart3Icon className="size-4" aria-hidden="true" />
              查看结果
            </CardTitle>
            <CardDescription>
              从运行列表打开任意一次测试，逐样例核对预期、实际、证据和报告；也可进入探索任务与测试集版本历史查看已有记录。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">前提：</span>
              至少完成过一次测试运行或探索任务；历史记录和旧报告保持只读可查。
            </p>
            <p>
              <span className="font-medium">产物：</span>
              逐样例结果与证据、版本对比结论、问题与复验记录，以及可下载的测试报告和分析报告。
            </p>
            <div className="flex flex-wrap gap-2">
              <Button asChild>
                <Link to="/runs" search={{ view: 'history' }}>
                  查看结果
                </Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/explorations">查看探索任务</Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/suites">查看测试集</Link>
              </Button>
            </div>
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
              description="点击上方“探索网页”下的“开始探索”，选择访问入口并填写目标；没有访问入口时请联系管理员配置。"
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
                  还没有测试运行。可以从上方「开始测试」或「导入评测」创建第一轮，也可以在项目根目录运行以下命令，检查当前实例的被测版本历史、测试集和依赖状态。将 local 换成实际被测版本号，运行后刷新此页查看结果。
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
