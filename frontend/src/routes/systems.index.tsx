import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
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

type SystemCreate = components['schemas']['SystemCreate']
type SystemItem = components['schemas']['System']

type FieldName = 'id' | 'name' | 'description'
type FieldErrors = Partial<Record<FieldName, string>>

const FIELD_ORDER: FieldName[] = ['id', 'name', 'description']
const FIELD_INPUT_IDS: Record<FieldName, string> = {
  id: 'system-id',
  name: 'system-name',
  description: 'system-description',
}
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

export const Route = createFileRoute('/systems/')({ component: SystemsPage })

function SystemsPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [id, setId] = useState('')
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)

  const systems = useQuery({
    queryKey: ['systems'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/systems', { params: { query: { limit: 100 } } })),
  })

  const createSystem = useMutation({
    mutationFn: async (body: SystemCreate) =>
      unwrap(await api.POST('/api/v1/systems', { body })),
    onSuccess: async (system) => {
      setFormError(null)
      await queryClient.invalidateQueries({ queryKey: ['systems'] })
      void navigate({ to: '/systems/$systemId', params: { systemId: system.id } })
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
    if (!trimmedId) {
      errors.id = '请填写被测对象 ID'
    } else if (!ID_PATTERN.test(trimmedId)) {
      errors.id = '被测对象 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
    }
    if (!trimmedName) {
      errors.name = '请填写名称'
    }
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors)
      const firstInvalid = FIELD_ORDER.find((field) => errors[field])
      if (firstInvalid) {
        document.getElementById(FIELD_INPUT_IDS[firstInvalid])?.focus()
      }
      return
    }
    setFieldErrors({})
    createSystem.mutate({
      id: trimmedId,
      name: trimmedName,
      description: description.trim(),
    })
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="被测对象"
        description="管理被测对象及其不可变被测版本。运行环境在独立配置页维护。"
        actions={
          <Button variant="outline" size="sm" asChild>
            <Link to="/environments">运行环境</Link>
          </Button>
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>新建被测对象</CardTitle>
          <CardDescription>创建后被测对象 ID 不可修改，名称与描述可随时更新。</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field data-invalid={fieldErrors.id ? true : undefined}>
                <FieldLabel htmlFor="system-id">被测对象 ID</FieldLabel>
                <Input
                  id="system-id"
                  value={id}
                  aria-invalid={fieldErrors.id ? true : undefined}
                  onChange={(event) => {
                    setId(event.target.value)
                    clearFieldError('id')
                  }}
                  placeholder="例如：test-lens"
                  autoComplete="off"
                />
                <FieldDescription>创建后作为被测对象的稳定身份用于运行与对比。</FieldDescription>
                <FieldError>{fieldErrors.id}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.name ? true : undefined}>
                <FieldLabel htmlFor="system-name">名称</FieldLabel>
                <Input
                  id="system-name"
                  value={name}
                  aria-invalid={fieldErrors.name ? true : undefined}
                  onChange={(event) => {
                    setName(event.target.value)
                    clearFieldError('name')
                  }}
                  placeholder="例如：见微"
                  autoComplete="off"
                />
                <FieldError>{fieldErrors.name}</FieldError>
              </Field>
              <Field className="sm:col-span-2">
                <FieldLabel htmlFor="system-description">描述</FieldLabel>
                <Textarea
                  id="system-description"
                  value={description}
                  onChange={(event) => {
                    setDescription(event.target.value)
                    clearFieldError('description')
                  }}
                  placeholder="可选，说明系统范围或负责人。"
                  className="min-h-20 resize-y"
                />
                <FieldError>{fieldErrors.description}</FieldError>
              </Field>
            </FieldGroup>
            <div>
              <Button type="submit" disabled={createSystem.isPending}>
                {createSystem.isPending && <Spinner data-icon="inline-start" />}
                {createSystem.isPending ? '创建中…' : '创建被测对象'}
              </Button>
            </div>
          </form>
          {formError && <ErrorAlert className="mt-3">{formError}</ErrorAlert>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>被测对象列表</CardTitle>
          <CardDescription>
            {systems.data ? `共 ${systems.data.total} 个被测对象` : '展示每个被测对象的最新状态。'}
          </CardDescription>
          <CardAction>
            <Button variant="outline" size="sm" asChild>
              <Link to="/environments">管理运行环境</Link>
            </Button>
          </CardAction>
        </CardHeader>
        <CardContent>
          {systems.isPending && <LoadingState />}
          {systems.isError && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void systems.refetch()}
                >
                  重试
                </Button>
              }
            >
              加载失败：{formatApiError(systems.error)}
            </ErrorAlert>
          )}
          {systems.data && systems.data.items.length === 0 && (
            <EmptyState
              title="还没有被测对象"
              description="填写上方表单创建第一个被测对象，再登记被测版本。"
            />
          )}
          {systems.data && systems.data.items.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>被测对象</TableHead>
                  <TableHead>名称</TableHead>
                  <TableHead>描述</TableHead>
                  <TableHead>创建时间</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {systems.data.items.map((system: SystemItem) => (
                  <TableRow key={system.id}>
                    <TableCell className="font-mono text-xs font-medium">{system.id}</TableCell>
                    <TableCell>{system.name}</TableCell>
                    <TableCell className="max-w-xs truncate text-muted-foreground">
                      {system.description || '—'}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatMs(system.created_ms)}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button variant="outline" size="xs" asChild>
                        <Link to="/systems/$systemId" params={{ systemId: system.id }}>
                          查看被测版本
                        </Link>
                      </Button>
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
