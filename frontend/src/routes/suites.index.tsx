import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute, useNavigate } from '@tanstack/react-router'
import { useState, type FormEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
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

type SuiteDefinition = components['schemas']['SuiteDefinition']

type FieldName = 'id' | 'spec'
type FieldErrors = Partial<Record<FieldName, string>>

const FIELD_ORDER: FieldName[] = ['id', 'spec']
const FIELD_INPUT_IDS: Record<FieldName, string> = {
  id: 'suite-id',
  spec: 'suite-spec',
}
const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

export const Route = createFileRoute('/suites/')({ component: SuitesPage })

function SuitesPage() {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [id, setId] = useState('')
  const [specJson, setSpecJson] = useState('')
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)

  const suites = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
  })

  const createSuite = useMutation({
    mutationFn: async ({ suiteId, spec }: { suiteId: string; spec: SuiteDefinition }) =>
      unwrap(
        await api.POST('/api/v1/suites/{suite_id}/versions', {
          params: { path: { suite_id: suiteId } },
          body: { expected_version: 0, spec },
        }),
      ),
    onSuccess: async (ref) => {
      setFormError(null)
      setFieldErrors({})
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
      void navigate({ to: '/suites/$suiteId', params: { suiteId: ref.id } })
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
    const errors: FieldErrors = {}
    let parsedSpec: SuiteDefinition | undefined
    if (!trimmedId) {
      errors.id = '请填写测试集 ID'
    } else if (!ID_PATTERN.test(trimmedId)) {
      errors.id = '测试集 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
    }
    if (!specJson.trim()) {
      errors.spec = '请填写定义 JSON'
    } else {
      try {
        const parsed: unknown = JSON.parse(specJson)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          errors.spec = '定义必须是 JSON 对象'
        } else {
          parsedSpec = parsed as SuiteDefinition
        }
      } catch (error) {
        errors.spec = `定义不是合法 JSON：${
          error instanceof Error ? error.message : String(error)
        }`
      }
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
    createSuite.mutate({ suiteId: trimmedId, spec: parsedSpec as SuiteDefinition })
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="测试集"
        description="管理测试集身份与不可变版本。列表展示每个测试集的最新状态，版本历史在详情中维护。"
      />

      <Card>
        <CardHeader>
          <CardTitle>新建测试集</CardTitle>
          <CardDescription>填写测试集 ID 与定义 JSON，创建后生成版本 v1。</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <FieldGroup>
              <Field data-invalid={fieldErrors.id ? true : undefined}>
                <FieldLabel htmlFor="suite-id">测试集 ID</FieldLabel>
                <Input
                  id="suite-id"
                  value={id}
                  aria-invalid={fieldErrors.id ? true : undefined}
                  onChange={(event) => {
                    setId(event.target.value)
                    clearFieldError('id')
                  }}
                  placeholder="例如：build-metadata"
                  autoComplete="off"
                />
                <FieldDescription>填写已有 ID 会被版本冲突拒绝，追加版本请进入详情页。</FieldDescription>
                <FieldError>{fieldErrors.id}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.spec ? true : undefined}>
                <FieldLabel htmlFor="suite-spec">定义 JSON</FieldLabel>
                <Textarea
                  id="suite-spec"
                  value={specJson}
                  aria-invalid={fieldErrors.spec ? true : undefined}
                  onChange={(event) => {
                    setSpecJson(event.target.value)
                    clearFieldError('spec')
                  }}
                  spellCheck={false}
                  placeholder="填写测试集名称、用例、输入行与验收条件"
                  className="min-h-72 resize-y font-mono text-xs leading-relaxed"
                />
                <FieldDescription>JSON 对象，需要包含 name 与 cases。</FieldDescription>
                <FieldError>{fieldErrors.spec}</FieldError>
              </Field>
            </FieldGroup>
            <div>
              <Button type="submit" disabled={createSuite.isPending}>
                {createSuite.isPending && <Spinner data-icon="inline-start" />}
                {createSuite.isPending ? '提交中…' : '创建测试集'}
              </Button>
            </div>
          </form>
          {formError && <ErrorAlert className="mt-3">{formError}</ErrorAlert>}
        </CardContent>
      </Card>

      <Card id="suite-list" className="scroll-mt-4">
        <CardHeader>
          <CardTitle>测试集列表</CardTitle>
          <CardDescription>
            {suites.data ? `共 ${suites.data.total} 个测试集` : '展示每个测试集的最新状态。'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {suites.isPending && <LoadingState />}
          {suites.isError && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void suites.refetch()}
                >
                  重试
                </Button>
              }
            >
              加载失败：{formatApiError(suites.error)}
            </ErrorAlert>
          )}
          {suites.data && suites.data.items.length === 0 && (
            <EmptyState
              title="还没有测试集"
              description="填写上方表单创建第一个测试集。"
            />
          )}
          {suites.data && suites.data.items.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>测试集</TableHead>
                  <TableHead>名称</TableHead>
                  <TableHead>最新版本</TableHead>
                  <TableHead>创建时间</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {suites.data.items.map((suite) => (
                  <TableRow key={suite.id}>
                    <TableCell className="font-mono text-xs font-medium">{suite.id}</TableCell>
                    <TableCell>{suite.name}</TableCell>
                    <TableCell>
                      <Badge variant="outline">v{suite.latest_version}</Badge>
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatMs(suite.created_ms)}
                    </TableCell>
                    <TableCell className="space-x-2 text-right">
                      <Button variant="outline" size="xs" asChild>
                        <Link to="/runs" search={{ suiteId: suite.id, suiteVersion: suite.latest_version }}>
                          运行最新版
                        </Link>
                      </Button>
                      <Button variant="outline" size="xs" asChild>
                        <Link to="/suites/$suiteId" params={{ suiteId: suite.id }}>
                          版本历史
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
