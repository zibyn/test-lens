import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { ApiError, api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { CatalogTargetForm } from '@/components/catalog-targets'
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
import type { CatalogTarget, CatalogTargetCreate } from '@/lib/catalog-targets'
import { formatMs } from '@/lib/format'

export const Route = createFileRoute('/targets/catalog')({ component: CatalogTargetsPage })

function CatalogTargetsPage() {
  const queryClient = useQueryClient()
  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null)
  const [editing, setEditing] = useState<CatalogTarget | null>(null)
  const [deleteTarget, setDeleteTarget] = useState<CatalogTarget | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const targetsQuery = useQuery({
    queryKey: ['catalog-targets'],
    queryFn: async () => unwrap(await api.GET('/api/v1/catalog-targets')),
    retry: false,
  })

  const createTarget = useMutation({
    mutationFn: async (body: CatalogTargetCreate) =>
      unwrap(await api.POST('/api/v1/catalog-targets', { body })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['catalog-targets'] })
      setFormMode(null)
      setEditing(null)
    },
  })

  const updateTarget = useMutation({
    mutationFn: async (variables: { buildId: string; body: CatalogTargetCreate }) =>
      unwrap(
        await api.PUT('/api/v1/catalog-targets/{build_id}', {
          params: { path: { build_id: variables.buildId } },
          body: variables.body,
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['catalog-targets'] })
      setFormMode(null)
      setEditing(null)
    },
  })

  const deleteTargetMutation = useMutation({
    mutationFn: async (buildId: string) => {
      const result = await api.DELETE('/api/v1/catalog-targets/{build_id}', {
        params: { path: { build_id: buildId } },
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
      await queryClient.invalidateQueries({ queryKey: ['catalog-targets'] })
    },
    onError: (error) => {
      setDeleteTarget(null)
      setDeleteError(formatApiError(error))
    },
  })

  const items = targetsQuery.data?.items ?? []

  function openCreateForm() {
    createTarget.reset()
    updateTarget.reset()
    setEditing(null)
    setFormMode('create')
  }

  function openEditForm(target: CatalogTarget) {
    createTarget.reset()
    updateTarget.reset()
    setEditing(target)
    setFormMode('edit')
  }

  function closeForm() {
    createTarget.reset()
    updateTarget.reset()
    setFormMode(null)
    setEditing(null)
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="构建历史核验目标"
        description="为已登记的被测版本选择核验使用的服务根地址与允许查询的系统编号列表，保存后新请求立即生效。"
        actions={
          <>
            {targetsQuery.isSuccess && formMode === null && (
              <Button type="button" onClick={openCreateForm}>
                新增目标
              </Button>
            )}
            <Button variant="outline" size="sm" asChild>
              <Link to="/systems">返回被测对象</Link>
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
          删除构建历史核验目标失败：{deleteError}
        </ErrorAlert>
      )}
      {targetsQuery.isPending && <LoadingState label="加载构建历史核验目标…" />}
      {targetsQuery.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void targetsQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载构建历史核验目标失败：{formatApiError(targetsQuery.error)}
        </ErrorAlert>
      )}
      {formMode === 'create' && (
        <CatalogTargetForm
          key="create-catalog-target"
          mode="create"
          pending={createTarget.isPending}
          error={createTarget.error}
          onCancel={closeForm}
          onSubmit={(payload) => createTarget.mutate(payload)}
        />
      )}
      {formMode === 'edit' && editing && (
        <CatalogTargetForm
          key={`edit-catalog-target-${editing.build_id}`}
          mode="edit"
          initial={editing}
          pending={updateTarget.isPending}
          error={updateTarget.error}
          onCancel={closeForm}
          onSubmit={(payload) =>
            updateTarget.mutate({ buildId: editing.build_id, body: payload })
          }
        />
      )}
      {targetsQuery.isSuccess && items.length === 0 && (
        <EmptyState
          title="还没有配置构建历史核验目标"
          description="点击「新增目标」选择被测版本，并配置服务根地址与允许系统列表。"
        />
      )}
      {targetsQuery.isSuccess && items.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2">
          {items.map((target) => (
            <Card key={target.build_id}>
              <CardHeader>
                <CardTitle className="break-all font-mono text-base">
                  {target.build_id}
                </CardTitle>
                <CardDescription className="break-all font-mono text-xs">
                  {target.base_url}
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-col gap-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs text-muted-foreground">允许系统：</span>
                  {target.systems.map((system) => (
                    <Badge key={system} variant="secondary">
                      {system}
                    </Badge>
                  ))}
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs text-muted-foreground">
                    更新时间：{formatMs(target.updated_ms)}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => openEditForm(target)}
                    >
                      编辑
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      onClick={() => setDeleteTarget(target)}
                    >
                      删除
                    </Button>
                  </div>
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
            <AlertDialogTitle>删除构建历史核验目标？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除构建「{deleteTarget?.build_id}」的核验目标（{deleteTarget?.base_url}
              ）。删除后该构建无法再核验构建历史，已冻结的运行快照保持不变。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteTargetMutation.isPending}
              onClick={() => {
                if (deleteTarget) deleteTargetMutation.mutate(deleteTarget.build_id)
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
