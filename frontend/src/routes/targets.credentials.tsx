import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useState } from 'react'
import { ApiError, api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { CopyButton } from '@/components/copy-button'
import { CredentialForm } from '@/components/target-credentials'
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
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { formatMs } from '@/lib/format'
import type {
  BrowserLoginCredential,
  BrowserLoginCredentialCreate,
  BrowserLoginCredentialUpdate,
} from '@/lib/target-credentials'

export const Route = createFileRoute('/targets/credentials')({ component: CredentialsPage })

function CredentialsPage() {
  const queryClient = useQueryClient()
  const [formMode, setFormMode] = useState<'create' | 'edit' | null>(null)
  const [editing, setEditing] = useState<BrowserLoginCredential | null>(null)
  const [deleteCredential, setDeleteCredential] = useState<BrowserLoginCredential | null>(
    null,
  )
  const [deleteError, setDeleteError] = useState<string | null>(null)

  const credentialsQuery = useQuery({
    queryKey: ['browser-login-credentials'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/browser-login-credentials')),
    retry: false,
  })

  const createCredential = useMutation({
    mutationFn: async (body: BrowserLoginCredentialCreate) =>
      unwrap(await api.POST('/api/v1/browser-login-credentials', { body })),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['browser-login-credentials'] })
      setFormMode(null)
      setEditing(null)
    },
  })

  const updateCredential = useMutation({
    mutationFn: async (variables: {
      credentialId: string
      body: BrowserLoginCredentialUpdate
    }) =>
      unwrap(
        await api.PUT('/api/v1/browser-login-credentials/{credential_id}', {
          params: { path: { credential_id: variables.credentialId } },
          body: variables.body,
        }),
      ),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['browser-login-credentials'] })
      setFormMode(null)
      setEditing(null)
    },
  })

  const deleteCredentialMutation = useMutation({
    mutationFn: async (credentialId: string) => {
      const result = await api.DELETE('/api/v1/browser-login-credentials/{credential_id}', {
        params: { path: { credential_id: credentialId } },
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
      setDeleteCredential(null)
      await queryClient.invalidateQueries({ queryKey: ['browser-login-credentials'] })
    },
    onError: (error) => {
      setDeleteCredential(null)
      setDeleteError(formatApiError(error))
    },
  })

  const items = credentialsQuery.data?.items ?? []

  function openCreateForm() {
    createCredential.reset()
    updateCredential.reset()
    setEditing(null)
    setFormMode('create')
  }

  function openEditForm(credential: BrowserLoginCredential) {
    createCredential.reset()
    updateCredential.reset()
    setEditing(credential)
    setFormMode('edit')
  }

  function closeForm() {
    createCredential.reset()
    updateCredential.reset()
    setFormMode(null)
    setEditing(null)
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="自动登录凭据"
        description="维护自动登录所需凭据的账号与密码，编号由平台自动生成。密码只写入不回显，任何列表都不会显示密码。"
        actions={
          <>
            {credentialsQuery.isSuccess && formMode === null && (
              <Button type="button" onClick={openCreateForm}>
                新增凭据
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
          删除凭据失败：{deleteError}
        </ErrorAlert>
      )}
      {credentialsQuery.isPending && <LoadingState label="加载自动登录凭据…" />}
      {credentialsQuery.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void credentialsQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载自动登录凭据失败：{formatApiError(credentialsQuery.error)}
        </ErrorAlert>
      )}
      {formMode === 'create' && (
        <CredentialForm
          key="create-credential"
          mode="create"
          pending={createCredential.isPending}
          error={createCredential.error}
          onCancel={closeForm}
          onSubmit={(payload) => createCredential.mutate(payload)}
        />
      )}
      {formMode === 'edit' && editing && (
        <CredentialForm
          key={`edit-credential-${editing.id}`}
          mode="edit"
          initial={editing}
          pending={updateCredential.isPending}
          error={updateCredential.error}
          onCancel={closeForm}
          onSubmit={(payload) =>
            updateCredential.mutate({ credentialId: editing.id, body: payload })
          }
        />
      )}
      {credentialsQuery.isSuccess && items.length === 0 && (
        <EmptyState
          title="还没有配置自动登录凭据"
          description="点击「新增凭据」添加自动登录凭据，然后在被测对象的访问入口配置中选择使用。"
        />
      )}
      {credentialsQuery.isSuccess && items.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2">
          {items.map((credential) => (
            <Card key={credential.id}>
              <CardHeader>
                <CardTitle className="break-all text-base">{credential.username}</CardTitle>
                <CardDescription className="flex flex-wrap items-center gap-1">
                  <span>
                    编号：<span className="font-mono text-xs">{credential.id}</span>
                  </span>
                  <CopyButton value={credential.id} label="复制凭据编号" />
                </CardDescription>
              </CardHeader>
              <CardContent className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">
                  更新时间：{formatMs(credential.updated_ms)}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => openEditForm(credential)}
                  >
                    编辑
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => setDeleteCredential(credential)}
                  >
                    删除
                  </Button>
                </div>
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      <AlertDialog
        open={deleteCredential !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteCredential(null)
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>删除凭据？</AlertDialogTitle>
            <AlertDialogDescription>
              将删除自动登录凭据（账号：{deleteCredential?.username}，编号：
              {deleteCredential?.id}）。引用该凭据的访问入口将在下次自动登录时失败，已保存的凭据无法恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>取消</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteCredentialMutation.isPending}
              onClick={() => {
                if (deleteCredential) deleteCredentialMutation.mutate(deleteCredential.id)
              }}
            >
              {deleteCredentialMutation.isPending ? '删除中…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
