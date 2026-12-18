import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { useState, type FormEvent, type KeyboardEvent } from 'react'
import { api, formatApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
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

type SaveSuite = components['schemas']['SaveSuite']
type SuiteRevision = components['schemas']['SuiteRevision']

export const Route = createFileRoute('/suites/')({ component: SuitesPage })

function revisionKey(row: { id: string; rev: number }): string {
  return `${row.id}@${row.rev}`
}

function SuitesPage() {
  const queryClient = useQueryClient()
  const [id, setId] = useState('')
  const [expectedRev, setExpectedRev] = useState('0')
  const [specJson, setSpecJson] = useState('')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ id: string; rev: number } | null>(null)

  const suites = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
  })

  const items = suites.data?.items ?? []
  const selected = items.find((row) => revisionKey(row) === selectedKey) ?? items[0] ?? null

  const saveSuite = useMutation({
    mutationFn: async (body: SaveSuite) =>
      unwrap(await api.POST('/api/v1/suites', { body })),
    onSuccess: async (ref) => {
      setSaved(ref)
      setFormError(null)
      setSelectedKey(revisionKey(ref))
      setId(ref.id)
      setExpectedRev(String(ref.rev))
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
    },
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    setSaved(null)

    const trimmedId = id.trim()
    const revNumber = Number(expectedRev)
    if (!trimmedId) {
      setFormError('请填写测试集 ID')
      return
    }
    if (!Number.isInteger(revNumber) || revNumber < 0) {
      setFormError('expected_rev 必须是非负整数')
      return
    }
    if (!specJson.trim()) {
      setFormError('请填写 spec JSON')
      return
    }

    let parsedSpec: unknown
    try {
      parsedSpec = JSON.parse(specJson)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      setFormError(`spec 不是合法 JSON：${detail}`)
      return
    }
    if (parsedSpec === null || typeof parsedSpec !== 'object' || Array.isArray(parsedSpec)) {
      setFormError('spec 必须是 JSON 对象')
      return
    }

    saveSuite.mutate({
      id: trimmedId,
      expected_rev: revNumber,
      spec: parsedSpec as SaveSuite['spec'],
    })
  }

  function loadSelectedIntoForm(row: SuiteRevision) {
    setSelectedKey(revisionKey(row))
    setId(row.id)
    setExpectedRev(String(row.rev))
    setSpecJson(JSON.stringify(row.spec, null, 2))
    setSaved(null)
    setFormError(null)
    saveSuite.reset()
  }

  function handleRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, row: SuiteRevision) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      setSelectedKey(revisionKey(row))
    }
  }

  const errorText = formError ?? (saveSuite.isError ? formatApiError(saveSuite.error) : null)

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="测试集"
        description="管理测试集的不可变修订，并查看每个修订的完整用例定义。"
      />

      <Card>
        <CardHeader>
          <CardTitle>追加测试集修订</CardTitle>
          <CardDescription>
            spec 为 JSON 对象，提交前在浏览器内解析；语义校验由后端完成。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <FieldGroup className="grid gap-4 sm:grid-cols-2">
              <Field>
                <FieldLabel htmlFor="suite-id">测试集 ID</FieldLabel>
                <Input
                  id="suite-id"
                  value={id}
                  onChange={(event) => setId(event.target.value)}
                  placeholder="例如：approval"
                  autoComplete="off"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor="suite-expected-rev">expected_rev</FieldLabel>
                <Input
                  id="suite-expected-rev"
                  type="number"
                  min={0}
                  step={1}
                  value={expectedRev}
                  onChange={(event) => setExpectedRev(event.target.value)}
                />
              </Field>
            </FieldGroup>
            <Field>
              <div className="flex items-center justify-between gap-3">
                <FieldLabel htmlFor="suite-spec">spec JSON</FieldLabel>
                {selected && (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    onClick={() => loadSelectedIntoForm(selected)}
                  >
                    载入所选修订 {selected.id}@{selected.rev}
                  </Button>
                )}
              </div>
              <Textarea
                id="suite-spec"
                value={specJson}
                onChange={(event) => setSpecJson(event.target.value)}
                spellCheck={false}
                placeholder={'{\n  "name": "审批门槛",\n  "cases": []\n}'}
                className="min-h-72 resize-y font-mono text-xs leading-relaxed"
              />
            </Field>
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
          {errorText && <ErrorAlert className="mt-3">{errorText}</ErrorAlert>}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>测试集修订列表</CardTitle>
          <CardDescription>
            {suites.data ? `共 ${suites.data.total} 条修订` : '点击一行查看该修订的 spec JSON。'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {suites.isPending && <LoadingState />}
          {suites.isError && <ErrorAlert>加载失败：{formatApiError(suites.error)}</ErrorAlert>}
          {suites.data && suites.data.items.length === 0 && (
            <EmptyState title="还没有测试集修订" description="先创建一个。" />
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
                </TableRow>
              </TableHeader>
              <TableBody>
                {suites.data.items.map((row) => {
                  const key = revisionKey(row)
                  const isSelected = selected !== null && revisionKey(selected) === key
                  return (
                    <TableRow
                      key={key}
                      data-state={isSelected ? 'selected' : undefined}
                      tabIndex={0}
                      className="cursor-pointer"
                      onClick={() => setSelectedKey(key)}
                      onKeyDown={(event) => handleRowKeyDown(event, row)}
                    >
                      <TableCell className="font-medium">{row.id}</TableCell>
                      <TableCell>
                        <Badge variant="outline">v{row.rev}</Badge>
                      </TableCell>
                      <TableCell>{row.spec.name}</TableCell>
                      <TableCell>{row.spec.cases.length}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {formatMs(row.created_ms)}
                      </TableCell>
                    </TableRow>
                  )
                })}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>
            修订定义
            {selected && (
              <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">
                {selected.id}@{selected.rev}
              </span>
            )}
          </CardTitle>
          <CardDescription>所选修订的只读 spec JSON。</CardDescription>
        </CardHeader>
        <CardContent>
          {selected ? (
            <pre className="max-h-[32rem] overflow-auto rounded-md bg-muted p-3 font-mono text-xs leading-relaxed">
              {JSON.stringify(selected.spec, null, 2)}
            </pre>
          ) : (
            <EmptyState title="暂无可展示的修订" />
          )}
        </CardContent>
      </Card>
    </div>
  )
}
