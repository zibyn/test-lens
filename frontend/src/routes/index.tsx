import { useQuery } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { api } from '@/api/client'
import type { components } from '@/api/schema'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'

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

  const body = health.data

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">概览</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          自动测试 / 测评平台的基础服务状态与入口。
        </p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>基础服务</CardTitle>
          <CardDescription>来自后端 /api/health 的实时检查，每 10 秒刷新。</CardDescription>
        </CardHeader>
        <CardContent>
          {health.isPending && <p className="text-sm text-muted-foreground">检测中…</p>}
          {health.isError && (
            <div className="flex items-center justify-between text-sm">
              <span>无法连接后端：{health.error.message}</span>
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
                    <Badge
                      variant={check.ok ? 'outline' : 'destructive'}
                      className={
                        check.ok ? 'border-emerald-500/40 text-emerald-700 dark:text-emerald-400' : ''
                      }
                    >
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
          <CardTitle>评测运行</CardTitle>
          <CardDescription>
            创建一次运行后，任务经 Redis 队列交给 worker 异步执行，报告写入 RustFS。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <Button asChild>
            <Link to="/runs">查看评测运行</Link>
          </Button>
        </CardContent>
      </Card>
    </div>
  )
}
