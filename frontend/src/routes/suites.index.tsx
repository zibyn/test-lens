import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { ChevronRightIcon, XIcon } from 'lucide-react'
import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Spinner } from '@/components/ui/spinner'
import { Textarea } from '@/components/ui/textarea'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { formatMs } from '@/lib/format'
import { groupRevisions, latestRevOf } from '@/lib/revisions'

type SaveSuite = components['schemas']['SaveSuite']
type SuiteRevision = components['schemas']['SuiteRevision']

type FieldName = 'id' | 'spec'
type FieldErrors = Partial<Record<FieldName, string>>

const FIELD_ORDER: FieldName[] = ['id', 'spec']

const FIELD_INPUT_IDS: Record<FieldName, string> = {
  id: 'suite-id',
  spec: 'suite-spec',
}

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/

const CONFLICT_MESSAGE = '测试集定义已被更新，请确认最新列表后重新保存。'

export const Route = createFileRoute('/suites/')({ component: SuitesPage })

function revisionKey(row: { id: string; rev: number }): string {
  return `${row.id}@${row.rev}`
}

function SuitesPage() {
  const queryClient = useQueryClient()
  const formRef = useRef<HTMLFormElement>(null)
  const detailRef = useRef<HTMLDivElement | null>(null)
  const shouldScrollDetailRef = useRef(false)
  const [id, setId] = useState('')
  const [specJson, setSpecJson] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ id: string; rev: number } | null>(null)

  const suites = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
  })

  const groups = useMemo(() => groupRevisions(suites.data?.items ?? []), [suites.data])
  const suiteIds = [...groups.keys()]
  const latestRev = id.trim() ? latestRevOf(groups.get(id.trim()) ?? []) : null

  const saveSuite = useMutation({
    mutationFn: async (body: SaveSuite) =>
      unwrap(await api.POST('/api/v1/suites', { body })),
    onSuccess: async (ref) => {
      setSaved(ref)
      setFormError(null)
      setFieldErrors({})
      setSelectedKey(revisionKey(ref))
      setId(ref.id)
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
    },
    onError: (error) => {
      setSaved(null)
      if (isApiError(error) && error.field === 'expected_rev') {
        setFormError(CONFLICT_MESSAGE)
        void queryClient.invalidateQueries({ queryKey: ['suites'] })
        return
      }
      setFormError(formatApiError(error))
    },
  })

  useEffect(() => {
    if (!selectedKey || !shouldScrollDetailRef.current) {
      return
    }
    shouldScrollDetailRef.current = false
    const frame = requestAnimationFrame(() => {
      detailRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
    return () => cancelAnimationFrame(frame)
  }, [selectedKey])

  function clearFieldError(field: FieldName) {
    setFieldErrors((prev) => ({ ...prev, [field]: undefined }))
    setFormError(null)
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    setSaved(null)

    const trimmedId = id.trim()
    const errors: FieldErrors = {}
    let parsedSpec: SaveSuite['spec'] | undefined

    if (!trimmedId) {
      errors.id = '请填写测试集 ID'
    } else if (!ID_PATTERN.test(trimmedId)) {
      errors.id = '测试集 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
    }

    if (!specJson.trim()) {
      errors.spec = '请填写 spec JSON'
    } else {
      try {
        const parsed: unknown = JSON.parse(specJson)
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          errors.spec = 'spec 必须是 JSON 对象'
        } else {
          parsedSpec = parsed as SaveSuite['spec']
        }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        errors.spec = `spec 不是合法 JSON：${detail}`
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
    saveSuite.mutate({
      id: trimmedId,
      expected_rev: latestRev ?? 0,
      spec: parsedSpec as SaveSuite['spec'],
    })
  }

  function loadIntoForm(row: SuiteRevision) {
    setSelectedKey(revisionKey(row))
    setId(row.id)
    setSpecJson(JSON.stringify(row.spec, null, 2))
    setFieldErrors({})
    setSaved(null)
    setFormError(null)
    saveSuite.reset()
    formRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    document.getElementById('suite-spec')?.focus({ preventScroll: true })
  }

  function toggleRow(key: string) {
    setSelectedKey((current) => {
      const next = current === key ? null : key
      shouldScrollDetailRef.current = next !== null
      return next
    })
  }

  function handleRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, key: string) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      toggleRow(key)
    }
  }

  const idDescription = id.trim()
    ? latestRev !== null
      ? `当前最新修订 v${latestRev}，保存后创建 v${latestRev + 1}`
      : '将创建新测试集修订 v1'
    : '填写已有测试集 ID 可追加修订，或填写新 ID 创建测试集。'

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="测试集"
        description="管理测试集及其不可变修订。点击修订可查看完整用例定义，也可基于历史修订创建新版本。"
      />

      <Card>
        <CardHeader>
          <CardTitle>追加测试集修订</CardTitle>
          <CardDescription>填写测试集 ID 与 spec JSON，提交后追加一个新修订。</CardDescription>
        </CardHeader>
        <CardContent>
          <form ref={formRef} onSubmit={handleSubmit} className="flex flex-col gap-4">
            <datalist id="suite-ids">
              {suiteIds.map((suiteId) => (
                <option key={suiteId} value={suiteId} />
              ))}
            </datalist>
            <FieldGroup>
              <Field data-invalid={fieldErrors.id ? true : undefined}>
                <FieldLabel htmlFor="suite-id">测试集 ID</FieldLabel>
                <Input
                  id="suite-id"
                  list="suite-ids"
                  value={id}
                  aria-invalid={fieldErrors.id ? true : undefined}
                  onChange={(event) => {
                    setId(event.target.value)
                    clearFieldError('id')
                  }}
                  placeholder="例如：approval"
                  autoComplete="off"
                />
                <FieldDescription>{idDescription}</FieldDescription>
                <FieldError>{fieldErrors.id}</FieldError>
              </Field>
              <Field data-invalid={fieldErrors.spec ? true : undefined}>
                <FieldLabel htmlFor="suite-spec">spec JSON</FieldLabel>
                <Textarea
                  id="suite-spec"
                  value={specJson}
                  aria-invalid={fieldErrors.spec ? true : undefined}
                  onChange={(event) => {
                    setSpecJson(event.target.value)
                    clearFieldError('spec')
                  }}
                  spellCheck={false}
                  placeholder={'{\n  "name": "审批门槛",\n  "cases": []\n}'}
                  className="min-h-72 resize-y font-mono text-xs leading-relaxed"
                />
                <FieldDescription>JSON 对象，需要包含 name 与 cases。</FieldDescription>
                <FieldError>{fieldErrors.spec}</FieldError>
              </Field>
            </FieldGroup>
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={saveSuite.isPending}>
                {saveSuite.isPending && <Spinner data-icon="inline-start" />}
                {saveSuite.isPending ? '提交中…' : '保存修订'}
              </Button>
              {saved && (
                <span className="text-sm text-muted-foreground">
                  已保存{' '}
                  <span className="font-mono">
                    {saved.id}@{saved.rev}
                  </span>
                </span>
              )}
            </div>
          </form>
          {formError && (
            <ErrorAlert
              className="mt-3"
              action={
                formError === CONFLICT_MESSAGE ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void suites.refetch()}
                  >
                    刷新列表
                  </Button>
                ) : undefined
              }
            >
              {formError}
            </ErrorAlert>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>测试集修订列表</CardTitle>
          <CardDescription>
            {suites.data ? `共 ${suites.data.total} 条修订` : '点击一行查看该修订的完整定义。'}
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
              title="还没有测试集修订"
              description="填写上方表单创建第一个测试集修订。"
            />
          )}
          {suites.data && suites.data.items.length > 0 && (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>修订</TableHead>
                  <TableHead>名称</TableHead>
                  <TableHead>用例数</TableHead>
                  <TableHead>创建时间</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {suites.data.items.map((row) => {
                  const key = revisionKey(row)
                  const isSelected = selectedKey === key
                  return (
                    <Fragment key={key}>
                      <TableRow
                        data-state={isSelected ? 'selected' : undefined}
                        aria-expanded={isSelected}
                        tabIndex={0}
                        className="cursor-pointer"
                        onClick={() => toggleRow(key)}
                        onKeyDown={(event) => handleRowKeyDown(event, key)}
                      >
                        <TableCell
                          className={`border-l-2 font-medium ${
                            isSelected ? 'border-l-primary' : 'border-l-transparent'
                          }`}
                        >
                          <span className="inline-flex items-center gap-1.5">
                            <ChevronRightIcon
                              className={`size-3.5 text-muted-foreground transition-transform ${
                                isSelected ? 'rotate-90' : ''
                              }`}
                            />
                            <span className="font-mono">{row.id}</span>
                          </span>
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline">v{row.rev}</Badge>
                        </TableCell>
                        <TableCell>{row.spec.name}</TableCell>
                        <TableCell>{row.spec.cases.length}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {formatMs(row.created_ms)}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={(event) => {
                              event.stopPropagation()
                              loadIntoForm(row)
                            }}
                            onKeyDown={(event) => event.stopPropagation()}
                          >
                            用于新修订
                          </Button>
                        </TableCell>
                      </TableRow>
                      {isSelected && (
                        <TableRow className="hover:bg-transparent">
                          <TableCell colSpan={6} className="whitespace-normal bg-muted/30 p-0">
                            <div ref={detailRef} className="flex flex-col gap-2 p-4">
                              <div className="flex items-center justify-between gap-3">
                                <div className="flex items-baseline gap-2">
                                  <h3 className="text-sm font-medium">修订定义</h3>
                                  <span className="font-mono text-xs text-muted-foreground">
                                    {key}
                                  </span>
                                </div>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  onClick={() => setSelectedKey(null)}
                                >
                                  <XIcon />
                                  关闭
                                </Button>
                              </div>
                              <pre className="max-h-96 overflow-auto rounded-md bg-background p-3 font-mono text-xs leading-relaxed">
                                {JSON.stringify(row.spec, null, 2)}
                              </pre>
                            </div>
                          </TableCell>
                        </TableRow>
                      )}
                    </Fragment>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
