import { createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import {
  HealthCheckList,
  healthCheckLabels,
  useHealthQuery,
} from '@/components/health-checks'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { formatApiError } from '@/api/client'

export const Route = createFileRoute('/selftest')({ component: SelfTestHealthView })

function SelfTestHealthView() {
  const [open, setOpen] = useState(false)
  const health = useHealthQuery(open)
  const checks = health.data
    ? Object.fromEntries(
        Object.entries(health.data.checks).filter(([name]) => name in healthCheckLabels),
      )
    : undefined

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight">健康检查</h1>
        <p className="text-sm text-muted-foreground">
          只读自测视图，仅显示依赖状态，不显示其他业务记录。
        </p>
      </div>
      <Card>
        <CardHeader>
          <CardTitle>依赖状态</CardTitle>
          <CardDescription>点击“展开”查看数据库、缓存和对象存储的当前状态。</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <div>
            <Button
              type="button"
              variant="outline"
              aria-expanded={open}
              onClick={() => setOpen((prev) => !prev)}
            >
              {open ? '收起' : '展开'}
            </Button>
          </div>
          {open && health.isPending && <LoadingState label="检测中…" />}
          {open && health.isError && (
            <ErrorAlert>无法连接后端：{formatApiError(health.error)}</ErrorAlert>
          )}
          {open && checks && <HealthCheckList checks={checks} />}
        </CardContent>
      </Card>
    </div>
  )
}
