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
import { Textarea } from '@/components/ui/textarea'
import { formatMs } from '@/lib/format'

type EnvironmentCreate = components['schemas']['EnvironmentCreate']

type FieldName = 'id' | 'name' | 'config'
type FieldErrors = Partial<Record<FieldName, string>>

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

export const Route = createFileRoute('/environments/')({ component: EnvironmentsPage })

function EnvironmentsPage() {
  const queryClient = useQueryClient()
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [adapter, setAdapter] = useState('sandbox')
  const [configJson, setConfigJson] = useState('{}')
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
      setId('')
      setName('')
      setConfigJson('{}')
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
    const trimmedId = id.trim()
    const trimmedName = name.trim()
    const errors: FieldErrors = {}
    let parsedConfig: Record<string, unknown> | undefined
    if (!trimmedId) {
      errors.id = '请填写环境 ID'
    } else if (!ID_PATTERN.test(trimmedId)) {
      errors.id = '环境 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
    }
    if (!trimmedName) {
      errors.name = '请填写名称'
    }
    if (adapter !== 'catalog') {
      const trimmedConfig = configJson.trim()
      if (!trimmedConfig) {
        errors.config = '请填写配置 JSON'
      } else {
        try {
          const parsed: unknown = JSON.parse(trimmedConfig)
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            errors.config = '配置必须是 JSON 对象'
          } else {
            parsedConfig = parsed as Record<string, unknown>
          }
        } catch (error) {
          errors.config = `配置不是合法 JSON：${
            error instanceof Error ? error.message : String(error)
          }`
        }
      }
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors)
      return
    }
    setFieldErrors({})
    createEnvironment.mutate({
      id: trimmedId,
      name: trimmedName,
      adapter,
      config: parsedConfig ?? {},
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
          <CardDescription>环境只保存适配器名称与配置，不保存适配器实现。</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={fieldErrors.id ? true : undefined}>
                <FieldLabel htmlFor="environment-id">环境 ID</FieldLabel>
                <Input
                  id="environment-id"
                  value={id}
                  aria-invalid={fieldErrors.id ? true : undefined}
                  onChange={(event) => {
                    setId(event.target.value)
                    clearFieldError('id')
                  }}
                  placeholder="例如：sandbox"
                  autoComplete="off"
                />
                <FieldError>{fieldErrors.id}</FieldError>
              </Field>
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
                    if (event.target.value === 'catalog') {
                      setConfigJson('{}')
                      clearFieldError('config')
                    }
                    setFormError(null)
                  }}
                >
                  <NativeSelectOption value="sandbox">sandbox</NativeSelectOption>
                  <NativeSelectOption value="catalog">catalog</NativeSelectOption>
                  <NativeSelectOption value="browser">browser</NativeSelectOption>
                </NativeSelect>
                <FieldDescription>
                  {adapter === 'catalog'
                    ? '只读构建历史查询。目标地址与允许查询的被测对象由维护者部署配置提供，此环境无需填写 JSON。'
                    : adapter === 'browser'
                      ? '服务器浏览器步骤。配置填写 {"target_id":"授权站点 ID"}，授权站点、被测对象、被测版本关联与执行器由部署管理员配置。'
                      : '执行器驱动名称，由执行上下文注册。'}
                </FieldDescription>
              </Field>
              {adapter !== 'catalog' && (
                <Field
                  className="sm:col-span-2"
                  data-invalid={fieldErrors.config ? true : undefined}
                >
                  <FieldLabel htmlFor="environment-config">配置 JSON</FieldLabel>
                  <Textarea
                    id="environment-config"
                    value={configJson}
                    spellCheck={false}
                    aria-invalid={fieldErrors.config ? true : undefined}
                    onChange={(event) => {
                      setConfigJson(event.target.value)
                      clearFieldError('config')
                    }}
                    className="min-h-20 resize-y font-mono text-xs leading-relaxed"
                  />
                  <FieldDescription>
                    {adapter === 'browser'
                      ? 'browser 适配器只接受 target_id，例如 {"target_id":"health"}。'
                      : 'sandbox 适配器不接受配置项，保持空对象。'}
                  </FieldDescription>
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
                  <TableHead>ID</TableHead>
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
                    <TableCell className="font-mono text-xs text-muted-foreground">
                      {JSON.stringify(env.config)}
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
