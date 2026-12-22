import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { api, formatApiError, unwrap } from '@/api/client'
import { CopyButton } from '@/components/copy-button'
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
import {
  canCancelRequest,
  canStartRequest,
  executionStateMeta,
  requestExecutionSummary,
  requestStatusMeta,
  reviewStatusMeta,
  stopDetailText,
  stopReasonMeta,
  type ExplorationListItem,
  type ExplorationRequest,
} from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'

export const Route = createFileRoute('/explorations/')({ component: ExplorationsPage })

function ExplorationsPage() {
  const queryClient = useQueryClient()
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
    queryKey: ['explorations', { limit: 50 }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/explorations', { params: { query: { limit: 50 } } }),
      ),
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  })

  const requestItems = requests.data?.items ?? []
  const requestTotal = requests.data?.total ?? 0
  const unstartedCount = requestItems.filter((item) => item.result === null).length
  const items = explorations.data?.items ?? []
  const total = explorations.data?.total ?? 0

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索记录"
        description="分别查看已保存的探索请求与已封存的探索记录，按请求编号核对是否收到结果。"
        actions={
          <>
            <Button asChild>
              <Link to="/explorations/new">探索网址</Link>
            </Button>
            <Button variant="outline" asChild>
              <Link to="/runs">运行回归</Link>
            </Button>
          </>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>已保存的探索请求</CardTitle>
          <CardDescription>
            {requests.data
              ? `共 ${requestTotal} 条保存请求，其中本页 ${unstartedCount} 条尚未开始。未开始的请求不是正式运行，也不代表已确认发现。`
              : '加载探索请求。'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {requests.isPending && <LoadingState />}
          {(startMutation.error || cancelMutation.error) && (
            <ErrorAlert>
              探索操作失败：{formatApiError(startMutation.error ?? cancelMutation.error)}
            </ErrorAlert>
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
              加载探索请求失败：{formatApiError(requests.error)}
            </ErrorAlert>
          )}
          {requests.data && requestItems.length === 0 && (
            <EmptyState
              title="还没有保存的探索请求"
              description="填写网址和目标保存请求后，会在这里按编号找到它，并区分未开始与已收到结果。"
            />
          )}
          {requests.data && requestItems.length > 0 && (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>请求编号</TableHead>
                    <TableHead>网址 / 目标</TableHead>
                    <TableHead>状态</TableHead>
                    <TableHead>保存时间</TableHead>
                    <TableHead>收到的结果</TableHead>
                    <TableHead className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {requestItems.map((item: ExplorationRequest) => {
                    const result = item.result ?? null
                    return (
                    <TableRow key={item.id}>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <span
                            className="font-mono text-xs text-muted-foreground"
                            title={item.id}
                          >
                            {shortId(item.id)}
                          </span>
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
                        <Badge variant={requestStatusMeta(item).variant}>
                          {requestStatusMeta(item).label}
                        </Badge>
                        {item.execution && (
                          <div className="mt-1 flex flex-col gap-0.5 text-xs text-muted-foreground">
                            <span className="flex flex-wrap items-center gap-1">
                              <Badge
                                variant={executionStateMeta[item.execution.state].variant}
                              >
                                {executionStateMeta[item.execution.state].label}
                              </Badge>
                              <span>{requestExecutionSummary(item)}</span>
                            </span>
                            {item.execution.stop_detail && (
                              <span>
                                停止说明：
                                {stopDetailText(
                                  item.execution.stop_detail,
                                  item.execution.stop_reason,
                                ) || item.execution.stop_detail}
                              </span>
                            )}
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatMs(item.created_ms)}
                      </TableCell>
                      <TableCell>
                        {result === null ? (
                          <span className="text-xs text-muted-foreground">
                            {item.status === 'STOPPED' && item.execution?.stop_reason
                              ? `已停止：${stopReasonMeta(item.execution.stop_reason).label}`
                              : '尚未收到结果'}
                          </span>
                        ) : (
                          <div className="flex flex-col gap-1">
                            <div className="flex flex-wrap items-center gap-1">
                              <Link
                                to="/explorations/$explorationId"
                                params={{ explorationId: result.id }}
                                className="rounded-sm font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                                title={result.id}
                              >
                                {shortId(result.id)}
                              </Link>
                              <Badge variant={stopReasonMeta(result.stop_reason).variant}>
                                {stopReasonMeta(result.stop_reason).label}
                              </Badge>
                              <Badge
                                variant={reviewStatusMeta(result.latest_review ?? null).variant}
                              >
                                {reviewStatusMeta(result.latest_review ?? null).label}
                              </Badge>
                            </div>
                            <span className="text-xs text-muted-foreground">
                              收到结果：{formatMs(result.created_ms)}
                            </span>
                          </div>
                        )}
                      </TableCell>
                      <TableCell className="text-right">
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
                            <Link to="/explorations/new" search={{ request: item.id }}>
                              查看请求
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
                                  : '复核'}
                              </Link>
                            </Button>
                          )}
                          {(result !== null || item.status === 'STOPPED') && (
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

      <Card>
        <CardHeader>
          <CardTitle>已封存的探索记录</CardTitle>
          <CardDescription>
            {explorations.data
              ? `共 ${total} 条已封存探索记录，列表每 5 秒刷新以接收执行器提交的结果。`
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
              加载失败：{formatApiError(explorations.error)}
            </ErrorAlert>
          )}
          {explorations.data && items.length === 0 && (
            <EmptyState
              title="还没有探索记录"
              description="执行器提交结果后，已封存的探索记录会出现在这里；没有请求编号的历史记录也会单独列出。"
            />
          )}
          {explorations.data && items.length > 0 && (
            <div className="overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>探索</TableHead>
                    <TableHead>网址 / 目标</TableHead>
                    <TableHead>停止原因</TableHead>
                    <TableHead>来源与步骤</TableHead>
                    <TableHead>复核状态</TableHead>
                    <TableHead>创建时间</TableHead>
                    <TableHead className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {items.map((item: ExplorationListItem) => (
                    <TableRow key={item.id}>
                      <TableCell>
                        <div className="flex items-center gap-1">
                          <Link
                            to="/explorations/$explorationId"
                            params={{ explorationId: item.id }}
                            className="rounded-sm font-mono text-xs underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            title={item.id}
                          >
                            {shortId(item.id)}
                          </Link>
                          <CopyButton value={item.id} label="复制探索 ID" />
                        </div>
                        <div className="mt-1 text-xs text-muted-foreground">
                          {item.exploration_request_id ? (
                            <Link
                              to="/explorations/new"
                              search={{ request: item.exploration_request_id }}
                              className="font-mono underline-offset-4 hover:underline"
                              title={item.exploration_request_id}
                            >
                              请求 {shortId(item.exploration_request_id)}
                            </Link>
                          ) : (
                            '未关联请求'
                          )}
                        </div>
                      </TableCell>
                      <TableCell className="max-w-72 whitespace-normal">
                        <div className="break-all font-mono text-xs text-muted-foreground">
                          {item.url}
                        </div>
                        <div className="mt-0.5 text-sm">{item.goal}</div>
                      </TableCell>
                      <TableCell>
                        <Badge
                          variant={stopReasonMeta(item.stop_reason).variant}
                          title={item.stop_reason}
                        >
                          {stopReasonMeta(item.stop_reason).label}
                        </Badge>
                      </TableCell>
                      <TableCell>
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
                      <TableCell>
                        <Badge variant={reviewStatusMeta(item.latest_review ?? null).variant}>
                          {reviewStatusMeta(item.latest_review ?? null).label}
                        </Badge>
                      </TableCell>
                      <TableCell className="whitespace-nowrap text-xs text-muted-foreground">
                        {formatMs(item.created_ms)}
                      </TableCell>
                      <TableCell className="text-right">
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
    </div>
  )
}
