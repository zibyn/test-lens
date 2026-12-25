import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { TargetForm } from '@/components/target-form'
import { Button } from '@/components/ui/button'
import { useSession } from '@/lib/session'

type TargetConfig = components['schemas']['TargetConfig']

interface NewTargetSearch {
  systemId?: string
}

export const Route = createFileRoute('/targets/new')({
  validateSearch: (search: Record<string, unknown>): NewTargetSearch => ({
    systemId:
      typeof search.systemId === 'string' && search.systemId.length > 0
        ? search.systemId
        : undefined,
  }),
  component: NewTargetPage,
})

function NewTargetPage() {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const search = Route.useSearch()
  const sessionQuery = useSession()
  const isAdmin = sessionQuery.data?.user.is_admin === true
  const createTarget = useMutation({
    mutationFn: async (body: TargetConfig) =>
      unwrap(await api.POST('/api/v1/browser-targets', { body })),
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ['browser-targets'] })
      void navigate({
        to: '/systems/$systemId',
        params: { systemId: created.system_id },
      })
    },
  })

  const backLink = search.systemId ? (
    <Link to="/systems/$systemId" params={{ systemId: search.systemId }}>
      返回被测对象
    </Link>
  ) : (
    <Link to="/systems">返回被测对象</Link>
  )

  const header = (
    <PageHeader
      title="新增访问入口"
      description="为被测对象配置可访问网址、授权范围、登录策略与采集范围；保存后所有登录账号可见，新请求立即生效。"
      actions={
        <Button variant="outline" size="sm" asChild>
          {backLink}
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
      <TargetForm
        key={search.systemId ?? 'new-target'}
        mode="create"
        systemId={search.systemId}
        pending={createTarget.isPending}
        error={createTarget.error}
        onSubmit={(body) => createTarget.mutate(body)}
      />
    </div>
  )
}
