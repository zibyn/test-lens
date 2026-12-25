import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { ApiError, api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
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
import { Card, CardAction, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { useSession } from '@/lib/session'

type BrowserTarget = components['schemas']['BrowserTarget']

const LOGIN_MODE_LABELS: Record<BrowserTarget['login_mode'], string> = {
  none: '免登录',
  manual: '手动登录',
  auto: '自动登录',
}

export function SystemAccessEntries({ systemId }: { systemId: string }) {
  const queryClient = useQueryClient()
  const [deleteTarget, setDeleteTarget] = useState<BrowserTarget | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const sessionQuery = useSession()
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

  const items = (targets.data?.items ?? []).filter((target) => target.system_id === systemId)

  return (
    <Card>
      <CardHeader>
        <CardTitle>访问入口</CardTitle>
        <CardDescription>
          管理员维护该被测对象的可访问网址、授权范围与登录方式；同一被测对象可配置多个访问入口。
        </CardDescription>
        {isAdmin && (
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              <Link to="/targets/new" search={{ systemId }}>
                新增访问入口
              </Link>
            </Button>
          </CardAction>
        )}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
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
            删除访问入口失败：{deleteError}
          </ErrorAlert>
        )}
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
        {targets.isSuccess && items.length === 0 && (
          <EmptyState
            title="还没有访问入口"
            description={
              isAdmin
                ? '点击「新增访问入口」配置第一个可访问网址；配置后可用于探索与浏览器运行。'
                : '管理员尚未为该被测对象配置访问入口。'
            }
          />
        )}
        {targets.isSuccess && items.length > 0 && (
          <div className="grid gap-4 sm:grid-cols-2">
            {items.map((target) => (
              <Card key={target.id}>
                <CardHeader>
                  <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                    {target.name}
                    <Badge variant={target.login_mode === 'none' ? 'success' : 'warning'}>
                      {LOGIN_MODE_LABELS[target.login_mode]}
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
                        探索此入口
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
      </CardContent>
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除访问入口？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除访问入口「{deleteTarget?.name}」（{deleteTarget?.id}
              ）。删除后该入口无法再用于新的探索与运行，已冻结的运行快照保持不变。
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
    </Card>
  )
}
