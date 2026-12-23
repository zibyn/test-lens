import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { api, formatApiError, unwrap } from '@/api/client'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'

export const Route = createFileRoute('/targets')({ component: TargetsPage })

function TargetsPage() {
  const targets = useQuery({
    queryKey: ['browser-targets'],
    queryFn: async () => unwrap(await api.GET('/api/v1/browser-targets')),
  })
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="我的测试站点"
        description="这里列出当前部署配置的测试站点，所有登录账号均可使用。"
        actions={
          <Button asChild>
            <Link to="/explorations/new">探索网址</Link>
          </Button>
        }
      />
      {targets.isPending && <LoadingState label="加载测试站点…" />}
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
          加载测试站点失败：{formatApiError(targets.error)}
        </ErrorAlert>
      )}
      {targets.data && targets.data.items.length === 0 && (
        <EmptyState
          title="暂无可用站点"
          description="请先在部署侧配置 BROWSER_TARGETS 测试站点后再发起探索。"
        />
      )}
      {targets.data && targets.data.items.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2">
          {targets.data.items.map((target) => (
            <Card key={target.id}>
              <CardHeader>
                <CardTitle className="flex flex-wrap items-center gap-2">
                  {target.name}
                  <Badge variant={target.login_mode === 'none' ? 'success' : 'warning'}>
                    {target.login_mode === 'none'
                      ? '免登录'
                      : target.login_mode === 'auto'
                        ? '自动登录'
                        : '手动登录'}
                  </Badge>
                </CardTitle>
                <CardDescription className="break-all font-mono text-xs">
                  {target.entry_url}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex items-center justify-between gap-2">
                <span className="font-mono text-xs text-muted-foreground">{target.id}</span>
                <Button variant="outline" size="sm" asChild>
                  <Link to="/explorations/new" search={{ target: target.id }}>
                    探索该站点
                  </Link>
                </Button>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
    </div>
  )
}
