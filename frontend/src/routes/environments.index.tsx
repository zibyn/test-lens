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

type FieldName = 'name'
type FieldErrors = Partial<Record<FieldName, string>>

export const Route = createFileRoute('/environments/')({ component: EnvironmentsPage })

function EnvironmentsPage() {
  const queryClient = useQueryClient()
  const [id, setId] = useState(() => newClientId('env'))
  const [name, setName] = useState('')
  const [adapter, setAdapter] = useState('sandbox')
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)

  const environments = useQuery({
    queryKey: ['environments'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/environments', { params: { query: { limit: 100 } } })),
  })

  const createEnvironment = useMutation({
    mutationFn: async (body: EnvironmentCreate) =>
      unwrap(await api.POST('/api/v1/environments', { body })),
    onSuccess: async () => {
      setId(newClientId('env'))
      setName('')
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

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    const trimmedName = name.trim()
    const errors: FieldErrors = {}
    if (!trimmedName) {
      errors.name = '请填写名称'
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
    })
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="运行环境"
        description="工作区共享的执行方式，供开始测试时选择。访问入口在被测对象页维护，运行页按被测对象选择。"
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
            编号由平台自动生成；环境只声明执行方式，不保存适配器实现，也不绑定访问入口。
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
                    setFormError(null)
                  }}
                >
                  <NativeSelectOption value="sandbox">sandbox</NativeSelectOption>
                  <NativeSelectOption value="catalog">catalog</NativeSelectOption>
                  <NativeSelectOption value="browser">browser</NativeSelectOption>
                </NativeSelect>
                <FieldDescription>
                  {adapter === 'catalog'
                    ? '只读构建历史查询。目标地址与允许查询的被测对象由部署配置提供。'
                    : adapter === 'browser'
                      ? '服务器浏览器步骤。访问入口在开始测试时按被测对象选择。'
                      : '沙箱执行。无额外配置，由执行上下文注册。'}
                </FieldDescription>
              </Field>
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
