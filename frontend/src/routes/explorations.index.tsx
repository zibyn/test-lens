import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { api, formatApiError, unwrap } from '@/api/client'
import { CopyButton } from '@/components/copy-button'
import { ExplorationTaskStatus } from '@/components/exploration-task-summary'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  canCancelRequest,
  canStartRequest,
  isTerminalRequest,
  requestExecutionSummary,
  requestStopDetail,
  reviewStatusMeta,
  stopReasonMeta,
  type ExplorationListItem,
  type ExplorationRequest,
} from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'

type ExplorationsSearch = { view?: 'history' }

export const Route = createFileRoute('/explorations/')({
  validateSearch: (search: Record<string, unknown>): ExplorationsSearch =>
    search.view === 'history' ? { view: 'history' } : {},
  component: ExplorationsPage,
})

function ExplorationsPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const search = Route.useSearch()
  const view = search.view === 'history' ? 'history' : 'tasks'
  const startMutation = useMutation({
    mutationFn: async (requestId: string) =>
      unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/start', {
          params: { path: { request_id: requestId } },
        }),
      ),
    onSuccess: async (request) => {
      queryClient.setQueryData(['exploration-request', request.id], request)
      await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    },
  })
  const cancelMutation = useMutation({
    mutationFn: async (requestId: string) =>
      unwrap(
        await api.POST('/api/v1/exploration-requests/{request_id}/cancel', {
          params: { path: { request_id: requestId } },
        }),
      ),
    onSuccess: async (request) => {
      queryClient.setQueryData(['exploration-request', request.id], request)
      await queryClient.invalidateQueries({ queryKey: ['exploration-requests'] })
    },
  })
  const requests = useQuery({
    queryKey: ['exploration-requests', { limit: 50 }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/exploration-requests', { params: { query: { limit: 50 } } }),
      ),
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  })
  const explorations = useQuery({
    queryKey: ['explorations', { unlinked: true, limit: 50 }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/explorations', {
          params: { query: { unlinked: true, limit: 50 } },
        }),
      ),
    enabled: view === 'history',
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  })

  const requestItems = requests.data?.items ?? []
  const requestTotal = requests.data?.total ?? 0
  const historyItems = explorations.data?.items ?? []
  const historyTotal = explorations.data?.total ?? 0

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索任务"
        description="每个探索任务以请求编号贯穿进度、实时画面、探索记录与复核；无请求编号的旧结果可在探索记录中查找。"
        actions={
          <>
            <Button asChild>
              <Link to="/explorations/new">开始探索</Link>
            </Button>
            <Button variant="outline" asChild>
              <Link to="/runs">开始测试</Link>
            </Button>
          </>
        }
      />

      <div className="flex flex-wrap items-center gap-3">
        <ToggleGroup
          type="single"
          variant="outline"
          size="sm"
          value={view}
          onValueChange={(value) => {
            if (!value) return
            void navigate({
              to: '/explorations',
              search: value === 'history' ? { view: 'history' } : {},
              replace: true,
            })
          }}
          aria-label="查看范围"
        >
          <ToggleGroupItem value="tasks">探索任务</ToggleGroupItem>
          <ToggleGroupItem value="history">探索记录</ToggleGroupItem>
        </ToggleGroup>
        <span className="text-xs text-muted-foreground">
          {view === 'tasks'
            ? '已关联结果只出现在对应探索任务内一次。'
            : '仅显示未关联请求编号的探索记录；服务端先筛选再分页。'}
        </span>
      </div>

      {view === 'tasks' && (
        <Card>
          <CardHeader>
            <CardTitle>探索任务列表</CardTitle>
            <CardDescription>
              {requests.data
                ? `共 ${requestTotal} 个探索任务；状态来自服务端推导，收到结果不代表目标达成。`
                : '加载探索任务。'}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {requests.isPending && <LoadingState />}
            {(startMutation.isError || cancelMutation.isError) && (
              <div className="mb-3">
                <ErrorAlert>
                  探索操作失败：{formatApiError(startMutation.error ?? cancelMutation.error)}
                </ErrorAlert>
              </div>
            )}
            {requests.isError && (
              <ErrorAlert
                action={
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void requests.refetch()}
                  >
                    重试
                  </Button>
                }
              >
                加载探索任务失败：{formatApiError(requests.error)}
              </ErrorAlert>
            )}
            {requests.data && requestItems.length === 0 && (
              <EmptyState
                title="还没有探索任务"
                description="从首页或被测对象的访问入口填写目标开始一次探索，探索任务会以请求编号出现在这里。"
              />
            )}
            {requests.data && requestItems.length > 0 && (
              <div className="overflow-x-auto">
                <Table className="table-fixed">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-36">探索任务编号</TableHead>
                      <TableHead>网址 / 目标</TableHead>
                      <TableHead className="w-52">状态</TableHead>
                      <TableHead className="w-28">结果 / 复核</TableHead>
                      <TableHead className="w-28">创建时间</TableHead>
                      <TableHead className="w-44 text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {requestItems.map((item: ExplorationRequest) => {
                      const result = item.result ?? null
                      const stopDetail = requestStopDetail(item)
                      const terminal = isTerminalRequest(item)
                      return (
                        <TableRow key={item.id}>
                          <TableCell className="whitespace-normal align-top">
                            <div className="flex items-center gap-1">
                              <Link
                                to="/explorations/tasks/$requestId"
                                params={{ requestId: item.id }}
                                className="font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                                title={item.id}
                              >
                                {shortId(item.id)}
                              </Link>
                              <CopyButton value={item.id} label="复制请求编号" />
                            </div>
                            {item.retry_of_request_id && (
                              <div className="mt-1 text-xs text-muted-foreground">
                                重做自{' '}
                                <Link
                                  to="/explorations/tasks/$requestId"
                                  params={{ requestId: item.retry_of_request_id }}
                                  className="font-mono underline-offset-4 hover:underline"
                                >
                                  {shortId(item.retry_of_request_id)}
                                </Link>
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="whitespace-normal align-top">
                            <div
                              className="truncate font-mono text-xs text-muted-foreground"
                              title={item.url}
                            >
                              {item.url}
                            </div>
                            <div
                              className="mt-0.5 line-clamp-3 break-words text-sm"
                              title={item.goal}
                            >
                              {item.goal}
                            </div>
                          </TableCell>
                          <TableCell className="whitespace-normal align-top">
                            <ExplorationTaskStatus request={item} />
                            {item.execution && (
                              <div className="mt-1 flex min-w-0 flex-col gap-0.5 text-xs text-muted-foreground">
                                <span
                                  className="line-clamp-3 break-words"
                                  title={requestExecutionSummary(item)}
                                >
                                  {requestExecutionSummary(item)}
                                </span>
                                {stopDetail && (
                                  <span className="break-words">停止说明：{stopDetail}</span>
                                )}
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="whitespace-normal align-top">
                            {result === null ? (
                              <span className="text-xs text-muted-foreground">
                                {terminal
                                  ? item.execution?.stop_reason
                                    ? `已停止：${stopReasonMeta(item.execution.stop_reason).label}`
                                    : '未收到结果'
                                  : '尚未收到结果'}
                              </span>
                            ) : (
                              <div className="flex flex-col gap-1">
                                <Link
                                  to="/explorations/$explorationId"
                                  params={{ explorationId: result.id }}
                                  className="font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                                  title={result.id}
                                >
                                  {shortId(result.id)}
                                </Link>
                                <span className="text-xs text-muted-foreground">
                                  收到结果：{formatMs(result.created_ms)}
                                </span>
                              </div>
                            )}
                          </TableCell>
                          <TableCell className="whitespace-normal align-top text-xs text-muted-foreground">
                            {formatMs(item.created_ms)}
                          </TableCell>
                          <TableCell className="text-right align-top">
                            <div className="flex flex-wrap justify-end gap-1">
                              {canStartRequest(item) && (
                                <Button
                                  size="sm"
                                  disabled={startMutation.isPending || cancelMutation.isPending}
                                  onClick={() => startMutation.mutate(item.id)}
                                >
                                  开始探索
                                </Button>
                              )}
                              {canCancelRequest(item) && (
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={cancelMutation.isPending || startMutation.isPending}
                                  onClick={() => cancelMutation.mutate(item.id)}
                                >
                                  取消探索
                                </Button>
                              )}
                              <Button variant="outline" size="sm" asChild>
                                <Link
                                  to="/explorations/tasks/$requestId"
                                  params={{ requestId: item.id }}
                                >
                                  工作台
                                </Link>
                              </Button>
                              {result !== null && (
                                <Button variant="outline" size="sm" asChild>
                                  <Link
                                    to="/explorations/$explorationId"
                                    params={{ explorationId: result.id }}
                                    hash={
                                      result.latest_review?.decision === 'CONFIRMED'
                                        ? 'task-draft'
                                        : undefined
                                    }
                                  >
                                    {result.latest_review?.decision === 'CONFIRMED'
                                      ? '查看草稿'
                                      : '查看探索记录'}
                                  </Link>
                                </Button>
                              )}
                              {canStartRequest(item) && (
                                <Button variant="outline" size="sm" asChild>
                                  <Link to="/explorations/new" search={{ retry: item.id }}>
                                    复制重做
                                  </Link>
                                </Button>
                              )}
                              {terminal && (
                                <Button variant="outline" size="sm" asChild>
                                  <Link to="/explorations/new" search={{ retry: item.id }}>
                                    重做
                                  </Link>
                                </Button>
                              )}
                            </div>
                          </TableCell>
                        </TableRow>
                      )
                    })}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {view === 'history' && (
        <Card>
          <CardHeader>
            <CardTitle>探索记录</CardTitle>
            <CardDescription>
              {explorations.data
                ? `共 ${historyTotal} 条未关联请求的探索记录，列表每 5 秒刷新。`
                : '加载探索记录。'}
            </CardDescription>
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
                加载探索记录失败：{formatApiError(explorations.error)}
              </ErrorAlert>
            )}
            {explorations.data && historyItems.length === 0 && (
              <EmptyState
                title="没有未关联请求的探索记录"
                description="升级前保存且没有请求编号的探索记录会出现在这里；已关联结果只在探索任务列表中显示一次。"
              />
            )}
            {explorations.data && historyItems.length > 0 && (
              <div className="overflow-x-auto">
                <Table className="table-fixed">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-36">探索</TableHead>
                      <TableHead>网址 / 目标</TableHead>
                      <TableHead className="w-32">停止原因</TableHead>
                      <TableHead className="w-28">来源与步骤</TableHead>
                      <TableHead className="w-24">复核状态</TableHead>
                      <TableHead className="w-28">创建时间</TableHead>
                      <TableHead className="w-24 text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {historyItems.map((item: ExplorationListItem) => (
                      <TableRow key={item.id}>
                        <TableCell className="whitespace-normal align-top">
                          <div className="flex items-center gap-1">
                            <Link
                              to="/explorations/$explorationId"
                              params={{ explorationId: item.id }}
                              className="font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                              title={item.id}
                            >
                              {shortId(item.id)}
                            </Link>
                            <CopyButton value={item.id} label="复制探索 ID" />
                          </div>
                          <div className="mt-1 text-xs text-muted-foreground">未关联请求</div>
                        </TableCell>
                        <TableCell className="whitespace-normal align-top">
                          <div
                            className="truncate font-mono text-xs text-muted-foreground"
                            title={item.url}
                          >
                            {item.url}
                          </div>
                          <div
                            className="mt-0.5 line-clamp-3 break-words text-sm"
                            title={item.goal}
                          >
                            {item.goal}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-normal align-top">
                          <Badge
                            variant={stopReasonMeta(item.stop_reason).variant}
                            title={item.stop_reason}
                          >
                            {stopReasonMeta(item.stop_reason).label}
                          </Badge>
                        </TableCell>
                        <TableCell className="whitespace-normal align-top">
                          <div className="flex flex-wrap gap-1">
                            {item.sources.map((source) => (
                              <Badge key={source} variant="secondary">
                                {source}
                              </Badge>
                            ))}
                          </div>
                          <div className="mt-1 text-xs text-muted-foreground tabular-nums">
                            {item.steps_count} 步 · 缺证 {item.missing_evidence_count}
                          </div>
                        </TableCell>
                        <TableCell className="whitespace-normal align-top">
                          <Badge variant={reviewStatusMeta(item.latest_review ?? null).variant}>
                            {reviewStatusMeta(item.latest_review ?? null).label}
                          </Badge>
                        </TableCell>
                        <TableCell className="whitespace-normal align-top text-xs text-muted-foreground">
                          {formatMs(item.created_ms)}
                        </TableCell>
                        <TableCell className="text-right align-top">
                          <Button variant="outline" size="sm" asChild>
                            <Link
                              to="/explorations/$explorationId"
                              params={{ explorationId: item.id }}
                              hash={
                                item.latest_review?.decision === 'CONFIRMED'
                                  ? 'task-draft'
                                  : undefined
                              }
                            >
                              {item.latest_review?.decision === 'CONFIRMED' ? '查看草稿' : '复核'}
                            </Link>
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  )
}
