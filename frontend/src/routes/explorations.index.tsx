import { useQuery } from '@tanstack/react-query'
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
  reviewStatusMeta,
  stopReasonMeta,
  type ExplorationListItem,
} from '@/lib/exploration'
import { formatMs, shortId } from '@/lib/format'

export const Route = createFileRoute('/explorations/')({ component: ExplorationsPage })

function ExplorationsPage() {
  const explorations = useQuery({
    queryKey: ['explorations', { limit: 50 }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/explorations', { params: { query: { limit: 50 } } }),
      ),
    refetchInterval: 5_000,
    refetchIntervalInBackground: true,
  })

  const items = explorations.data?.items ?? []
  const total = explorations.data?.total ?? 0

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="探索记录"
        description="保存每次网址探索的停止原因、来源与步骤，并在这里复核。"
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
          <CardTitle>最近探索</CardTitle>
          <CardDescription>
            {explorations.data
              ? `共 ${total} 条探索记录，列表每 5 秒刷新以接收执行器提交的结果。`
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
              description="只需填写网址和目标即可生成受限探索请求；执行器提交后记录会出现在这里。"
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
                            hash={item.latest_review?.decision === 'CONFIRMED' ? 'task-draft' : undefined}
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
