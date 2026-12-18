import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { api, unwrap } from '@/api/client'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { formatDate } from '@/lib/format'
import { isActive, runStatusMeta } from '@/lib/run-status'

export const Route = createFileRoute('/runs/$runId')({ component: RunDetailPage })

function RunDetailPage() {
  const { runId } = Route.useParams()

  const run = useQuery({
    queryKey: ['runs', runId],
    queryFn: async () =>
      unwrap(await api.GET('/api/runs/{run_id}', { params: { path: { run_id: runId } } })),
    retry: false,
    refetchInterval: (query) =>
      query.state.data && isActive(query.state.data.status) ? 1500 : false,
  })

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">
            {run.data?.name ?? '评测运行'}
          </h1>
          <p className="mt-1 font-mono text-xs text-muted-foreground">{runId}</p>
        </div>
        <Button variant="outline" asChild>
          <Link to="/runs">返回列表</Link>
        </Button>
      </div>

      {run.isPending && <p className="text-sm text-muted-foreground">加载中…</p>}
      {run.isError && <p className="text-sm text-destructive">加载失败：{run.error.message}</p>}

      {run.data && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>基本信息</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="grid gap-x-8 gap-y-3 text-sm sm:grid-cols-2">
                <div className="flex justify-between gap-4 sm:block">
                  <dt className="text-muted-foreground">状态</dt>
                  <dd className="mt-1">
                    <Badge
                      variant={runStatusMeta[run.data.status].variant}
                      className={runStatusMeta[run.data.status].className}
                    >
                      {runStatusMeta[run.data.status].label}
                    </Badge>
                  </dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">创建时间</dt>
                  <dd className="mt-1">{formatDate(run.data.created_at)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">开始时间</dt>
                  <dd className="mt-1">{formatDate(run.data.started_at)}</dd>
                </div>
                <div>
                  <dt className="text-muted-foreground">完成时间</dt>
                  <dd className="mt-1">{formatDate(run.data.finished_at)}</dd>
                </div>
                {run.data.report_key && (
                  <div className="sm:col-span-2">
                    <dt className="text-muted-foreground">报告对象</dt>
                    <dd className="mt-1 font-mono text-xs">{run.data.report_key}</dd>
                  </div>
                )}
              </dl>
              {run.data.error && (
                <p className="mt-4 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {run.data.error}
                </p>
              )}
            </CardContent>
          </Card>

          {(run.data.summary || run.data.report_key) && (
            <Card>
              <CardHeader>
                <CardTitle>结果</CardTitle>
              </CardHeader>
              <CardContent className="space-y-4">
                {run.data.summary && (
                  <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">
                    {JSON.stringify(run.data.summary, null, 2)}
                  </pre>
                )}
                {run.data.report_key && (
                  <Button asChild>
                    <a href={`/api/runs/${run.data.id}/report`} target="_blank" rel="noreferrer">
                      下载报告
                    </a>
                  </Button>
                )}
              </CardContent>
            </Card>
          )}
        </>
      )}
    </div>
  )
}
