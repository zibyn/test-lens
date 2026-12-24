import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, Outlet, createFileRoute, useRouterState } from '@tanstack/react-router'
import { useState } from 'react'
import { ApiError, api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'

type BrowserTarget = components['schemas']['BrowserTarget']

export const Route = createFileRoute('/targets')({ component: TargetsRoute })

function TargetsRoute() {
  const pathname = useRouterState({ select: (state) => state.location.pathname })
  if (pathname !== '/targets' && pathname !== '/targets/') return <Outlet />
  return <TargetsPage />
}

function TargetsPage() {
  const queryClient = useQueryClient()
  const [deleteTarget, setDeleteTarget] = useState<BrowserTarget | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const sessionQuery = useQuery({
    queryKey: ['session'],
    queryFn: async () => unwrap(await api.GET('/api/v1/session')),
    retry: false,
    staleTime: 30_000,
  })
  const isAdmin = sessionQuery.data?.user.is_admin === true

  const targets = useQuery({
    queryKey: ['browser-targets'],
    queryFn: async () => unwrap(await api.GET('/api/v1/browser-targets')),
  })

  const deleteTargetMutation = useMutation({
    mutationFn: async (targetId: string) => {
      const result = await api.DELETE('/api/v1/browser-targets/{target_id}', {
        params: { path: { target_id: targetId } },
      })
      if (!result.response.ok) {
        const body = result.error as components['schemas']['Error'] | undefined
        throw new ApiError(
          result.response.status,
          body && typeof body.code === 'string'
            ? body
            : {
                code: 'HTTP_ERROR',
                message: `请求失败 (${result.response.status})`,
                field: null,
                retryable: false,
              },
        )
      }
    },
    onSuccess: async () => {
      setDeleteError(null)
      setDeleteTarget(null)
      await queryClient.invalidateQueries({ queryKey: ['browser-targets'] })
    },
    onError: (error) => {
      setDeleteTarget(null)
      setDeleteError(formatApiError(error))
    },
  })

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="测试站点"
        description="这里列出当前部署配置的测试站点，所有登录账号均可使用。"
        actions={
          <>
            {isAdmin && (
              <>
                <Button variant="outline" asChild>
                  <Link to="/targets/credentials">自动登录凭据</Link>
                </Button>
                <Button variant="outline" asChild>
                  <Link to="/targets/catalog">构建历史核验目标</Link>
                </Button>
                <Button asChild>
                  <Link to="/targets/new">新增站点</Link>
                </Button>
              </>
            )}
            <Button variant={isAdmin ? 'outline' : 'default'} asChild>
              <Link to="/explorations/new">探索网址</Link>
            </Button>
          </>
        }
      />
      {deleteError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setDeleteError(null)}
            >
              关闭
            </Button>
          }
        >
          删除站点失败：{deleteError}
        </ErrorAlert>
      )}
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
        <>
          {isAdmin ? (
            <EmptyState
              title="还没有配置测试站点"
              description="点击「新增站点」通过结构化表单添加第一个授权站点，配置后即可用于探索与运行。"
            />
          ) : (
            <EmptyState
              title="暂无可用站点"
              description="请联系管理员在「站点」页面配置授权站点后再发起探索。"
            />
          )}
        </>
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
              <CardContent className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono text-xs text-muted-foreground">{target.id}</span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" asChild>
                    <Link to="/explorations/new" search={{ target: target.id }}>
                      探索该站点
                    </Link>
                  </Button>
                  {isAdmin && (
                    <>
                      <Button variant="outline" size="sm" asChild>
                        <Link to="/targets/$targetId" params={{ targetId: target.id }}>
                          编辑
                        </Link>
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => setDeleteTarget(target)}
                      >
                        删除
                      </Button>
                    </>
                  )}
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除站点？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除站点「{deleteTarget?.name}」（{deleteTarget?.id}
              ）。删除后该站点无法再用于新的探索与运行，已冻结的运行快照保持不变。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteTargetMutation.isPending}
              onClick={() => {
                if (deleteTarget) deleteTargetMutation.mutate(deleteTarget.id)
              }}
            >
              {deleteTargetMutation.isPending ? '删除中…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
