import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { TargetForm } from '@/components/target-form'
import { Button } from '@/components/ui/button'
import { useSession } from '@/lib/session'

type TargetConfig = components['schemas']['TargetConfig']

export const Route = createFileRoute('/targets/$targetId')({ component: EditTargetPage })

function EditTargetPage() {
  const { targetId } = Route.useParams()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const sessionQuery = useSession()
  const isAdmin = sessionQuery.data?.user.is_admin === true
  const targetQuery = useQuery({
    queryKey: ['browser-targets', targetId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/browser-targets/{target_id}', {
          params: { path: { target_id: targetId } },
        }),
      ),
    retry: false,
    enabled: isAdmin,
  })
  const updateTarget = useMutation({
    mutationFn: async (body: TargetConfig) =>
      unwrap(
        await api.PUT('/api/v1/browser-targets/{target_id}', {
          params: { path: { target_id: targetId } },
          body,
        }),
      ),
    onSuccess: async (updated) => {
      await queryClient.invalidateQueries({ queryKey: ['browser-targets'] })
      void navigate({
        to: '/systems/$systemId',
        params: { systemId: updated.system_id },
      })
    },
  })

  const ownerSystemId = targetQuery.data?.system_id

  const header = (
    <PageHeader
      title="编辑访问入口"
      description={`修改访问入口 ${targetId} 的配置并整份保存；保存后新请求立即生效。`}
      actions={
        <Button variant="outline" size="sm" asChild>
          {ownerSystemId ? (
            <Link to="/systems/$systemId" params={{ systemId: ownerSystemId }}>
              返回被测对象
            </Link>
          ) : (
            <Link to="/systems">返回被测对象</Link>
          )}
        </Button>
      }
    />
  )

  if (sessionQuery.isPending) {
    return (
      <div className="flex flex-col gap-6">
        {header}
        <LoadingState label="校验管理员权限…" />
      </div>
    )
  }
  if (sessionQuery.isError) {
    return (
      <div className="flex flex-col gap-6">
        {header}
        <ErrorAlert>无法校验登录状态：{formatApiError(sessionQuery.error)}</ErrorAlert>
      </div>
    )
  }
  if (!isAdmin) {
    return (
      <div className="flex flex-col gap-6">
        {header}
        <EmptyState
          title="需要管理员权限"
          description="只有管理员可以新增或编辑访问入口；普通账号可在被测对象页查看并探索已配置的访问入口。"
        />
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      {header}
      {targetQuery.isPending && <LoadingState label="加载访问入口配置…" />}
      {targetQuery.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void targetQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载访问入口配置失败：{formatApiError(targetQuery.error)}
        </ErrorAlert>
      )}
      {targetQuery.data && (
        <TargetForm
          key={targetQuery.data.id}
          mode="edit"
          initial={targetQuery.data}
          pending={updateTarget.isPending}
          error={updateTarget.error}
          onSubmit={(body) => updateTarget.mutate(body)}
        />
      )}
    </div>
  )
}
