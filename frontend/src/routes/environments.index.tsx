import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { Spinner } from '@/components/ui/spinner'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatMs } from '@/lib/format'
import { newClientId } from '@/lib/ids'

type EnvironmentCreate = components['schemas']['EnvironmentCreate']
type Environment = components['schemas']['Environment']

type FieldName = 'name' | 'config'
type FieldErrors = Partial<Record<FieldName, string>>

export const Route = createFileRoute('/environments/')({ component: EnvironmentsPage })

function EnvironmentsPage() {
  const queryClient = useQueryClient()
  const [id, setId] = useState(() => newClientId('env'))
  const [name, setName] = useState('')
  const [adapter, setAdapter] = useState('sandbox')
  const [targetId, setTargetId] = useState('')
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)

  const environments = useQuery({
    queryKey: ['environments'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/environments', { params: { query: { limit: 100 } } })),
  })

  const targetsQuery = useQuery({
    queryKey: ['browser-targets'],
    queryFn: async () => unwrap(await api.GET('/api/v1/browser-targets')),
  })
  const targets = targetsQuery.data?.items ?? []
  const targetsById = new Map(targets.map((target) => [target.id, target]))
  const selectedTarget = targetsById.get(targetId) ?? null

  const createEnvironment = useMutation({
    mutationFn: async (body: EnvironmentCreate) =>
      unwrap(await api.POST('/api/v1/environments', { body })),
    onSuccess: async () => {
      setId(newClientId('env'))
      setName('')
      setTargetId('')
      setFieldErrors({})
      setFormError(null)
      await queryClient.invalidateQueries({ queryKey: ['environments'] })
    },
    onError: (error) => setFormError(formatApiError(error)),
  })

  function clearFieldError(field: FieldName) {
    setFieldErrors((prev) => ({ ...prev, [field]: undefined }))
    setFormError(null)
  }

  function configSummary(env: Environment): string {
    if (env.adapter === 'browser') {
      const envTargetId =
        typeof env.config.target_id === 'string' ? env.config.target_id : ''
      if (!envTargetId) return '未关联访问入口'
      if (targetsQuery.isPending) return '正在读取访问入口…'
      const target = targetsById.get(envTargetId)
      return target
        ? `访问入口：${target.name}（${target.id}）`
        : `访问入口已失效：${envTargetId}`
    }
    if (Object.keys(env.config).length === 0) return '—'
    return JSON.stringify(env.config)
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    const trimmedName = name.trim()
    const errors: FieldErrors = {}
    if (!trimmedName) {
      errors.name = '请填写名称'
    }
    if (adapter === 'browser') {
      if (!targetId) {
        errors.config = '请选择访问入口'
      } else if (targetsQuery.isSuccess && selectedTarget === null) {
        errors.config = '所选访问入口已不存在，请重新选择'
      }
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors)
      return
    }
    setFieldErrors({})
    createEnvironment.mutate({
      id,
      name: trimmedName,
      adapter,
      config: adapter === 'browser' ? { target_id: targetId } : {},
    })
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="运行环境"
        description="工作区共享的运行配置，供开始测试时选择。当前可选 sandbox、catalog 与 browser 适配器。"
        actions={
          <Button variant="outline" asChild>
            <Link to="/systems">返回被测对象</Link>
          </Button>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>新增运行环境</CardTitle>
          <CardDescription>
            编号由平台自动生成；环境只保存适配器名称与配置，不保存适配器实现。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={fieldErrors.name ? true : undefined}>
                <FieldLabel htmlFor="environment-name">名称</FieldLabel>
                <Input
                  id="environment-name"
                  value={name}
                  aria-invalid={fieldErrors.name ? true : undefined}
                  onChange={(event) => {
                    setName(event.target.value)
                    clearFieldError('name')
                  }}
                  placeholder="例如：Sandbox 环境"
                  autoComplete="off"
                />
                <FieldError>{fieldErrors.name}</FieldError>
              </Field>
              <Field>
                <FieldLabel htmlFor="environment-adapter">适配器</FieldLabel>
                <NativeSelect
                  id="environment-adapter"
                  className="w-full"
                  value={adapter}
                  onChange={(event) => {
                    setAdapter(event.target.value)
                    setTargetId('')
                    clearFieldError('config')
                    setFormError(null)
                  }}
                >
                  <NativeSelectOption value="sandbox">sandbox</NativeSelectOption>
                  <NativeSelectOption value="catalog">catalog</NativeSelectOption>
                  <NativeSelectOption value="browser">browser</NativeSelectOption>
                </NativeSelect>
                <FieldDescription>
                  {adapter === 'catalog'
                    ? '只读构建历史查询。目标地址与允许查询的被测对象由部署配置提供，此环境无需关联访问入口。'
                    : adapter === 'browser'
                      ? '服务器浏览器步骤。选择一个被测对象的访问入口作为执行入口；入口在被测对象页维护。'
                      : '沙箱执行。无额外配置，由执行上下文注册。'}
                </FieldDescription>
              </Field>
              {adapter === 'browser' && (
                <Field
                  className="sm:col-span-2"
                  data-invalid={fieldErrors.config ? true : undefined}
                >
                  <FieldLabel htmlFor="environment-target">访问入口</FieldLabel>
                  <NativeSelect
                    id="environment-target"
                    className="w-full"
                    value={targetId}
                    aria-invalid={fieldErrors.config ? true : undefined}
                    onChange={(event) => {
                      setTargetId(event.target.value)
                      clearFieldError('config')
                    }}
                  >
                    <NativeSelectOption value="">
                      {targetsQuery.isPending
                        ? '加载中…'
                        : targetsQuery.isError
                          ? '加载失败'
                          : targets.length === 0
                            ? '暂无可选访问入口'
                            : '请选择访问入口'}
                    </NativeSelectOption>
                    {targetId && !targets.some((item) => item.id === targetId) && (
                      <NativeSelectOption value={targetId}>
                        {targetsQuery.isPending
                          ? `${targetId}（加载中…）`
                          : targetsQuery.isError
                            ? `${targetId}（加载失败，保留原选择）`
                            : `已失效：${targetId}`}
                      </NativeSelectOption>
                    )}
                    {targets.map((target) => (
                      <NativeSelectOption key={target.id} value={target.id}>
                        {target.name}（{target.entry_url}）
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <FieldDescription>
                    {targetsQuery.isSuccess && targets.length === 0 ? (
                      <>
                        还没有访问入口，先到 <Link to="/systems">被测对象页</Link>{' '}
                        为被测对象新增访问入口后再创建浏览器环境。
                      </>
                    ) : (
                      '选择该环境使用的访问入口；入口地址与登录策略沿用被测对象的访问入口配置。'
                    )}
                  </FieldDescription>
                  {targetsQuery.isError && (
                    <FieldDescription>加载访问入口失败，请稍后重试。</FieldDescription>
                  )}
                  {selectedTarget && (
                    <FieldDescription>入口地址：{selectedTarget.entry_url}</FieldDescription>
                  )}
                  <FieldError>{fieldErrors.config}</FieldError>
                </Field>
              )}
            </FieldGroup>
            <div>
              <Button type="submit" disabled={createEnvironment.isPending}>
                {createEnvironment.isPending && <Spinner data-icon="inline-start" />}
                {createEnvironment.isPending ? '保存中…' : '保存环境'}
              </Button>
            </div>
          </form>
          {formError && <ErrorAlert className="mt-3">{formError}</ErrorAlert>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>环境列表</CardTitle>
          <CardDescription>
            {environments.data
              ? `共 ${environments.data.total} 个运行环境`
              : '按创建时间倒序排列。'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {environments.isPending && <LoadingState />}
          {environments.isError && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void environments.refetch()}
                >
                  重试
                </Button>
              }
            >
              加载失败：{formatApiError(environments.error)}
            </ErrorAlert>
          )}
          {environments.data && environments.data.items.length === 0 && (
            <EmptyState
              title="还没有运行环境"
              description="新增 sandbox、catalog 或 browser 环境后，即可在运行页选择。"
            />
          )}
          {environments.data && environments.data.items.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>编号</TableHead>
                  <TableHead>名称</TableHead>
                  <TableHead>适配器</TableHead>
                  <TableHead>配置</TableHead>
                  <TableHead>创建时间</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {environments.data.items.map((env) => (
                  <TableRow key={env.id}>
                    <TableCell className="font-mono text-xs font-medium">{env.id}</TableCell>
                    <TableCell>{env.name}</TableCell>
                    <TableCell className="font-mono text-xs">{env.adapter}</TableCell>
                    <TableCell className="text-muted-foreground">
                      {configSummary(env)}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {env.created_ms <= 0 ? '内置' : formatMs(env.created_ms)}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
