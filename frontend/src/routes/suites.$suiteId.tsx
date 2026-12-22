import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { ChevronRightIcon, XIcon } from 'lucide-react'
import {
  Fragment,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field'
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
import { cn } from '@/lib/utils'

type SuiteDefinition = components['schemas']['SuiteDefinition']

const CONFLICT_MESSAGE = '测试集版本已被更新，请刷新后重新保存。'

export const Route = createFileRoute('/suites/$suiteId')({ component: SuiteDetailRoute })

function SuiteDetailRoute() {
  const { suiteId } = Route.useParams()
  return <SuiteDetailPage key={suiteId} suiteId={suiteId} />
}

function SuiteDetailPage({ suiteId }: { suiteId: string }) {
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const [seed, setSeed] = useState<{ spec: SuiteDefinition; nonce: number } | null>(null)
  const [savedVersion, setSavedVersion] = useState<number | null>(null)

  const suiteQuery = useQuery({
    queryKey: ['suites', suiteId],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suites/{suite_id}', { params: { path: { suite_id: suiteId } } }),
      ),
    retry: false,
  })
  const suite = suiteQuery.data

  const latestSpecQuery = useQuery({
    queryKey: ['suites', suiteId, 'versions', suite?.latest_version],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suites/{suite_id}/versions/{version}', {
          params: { path: { suite_id: suiteId, version: suite!.latest_version } },
        }),
      ),
    enabled: suite !== undefined,
  })

  const previewQuery = useQuery({
    queryKey: ['suites', suiteId, 'versions', selectedVersion],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suites/{suite_id}/versions/{version}', {
          params: { path: { suite_id: suiteId, version: selectedVersion! } },
        }),
      ),
    enabled: selectedVersion !== null,
  })

  async function loadIntoForm(version: number) {
    try {
      const data = await unwrap(
        await api.GET('/api/v1/suites/{suite_id}/versions/{version}', {
          params: { path: { suite_id: suiteId, version } },
        }),
      )
      setSeed((prev) => ({ spec: data.spec, nonce: (prev?.nonce ?? 0) + 1 }))
      setSavedVersion(null)
    } catch {
      // The form keeps its current content; the list row shows its own error state.
    }
  }

  function toggleVersion(version: number) {
    setSelectedVersion((current) => (current === version ? null : version))
  }

  function handleRowKeyDown(event: KeyboardEvent<HTMLTableRowElement>, version: number) {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      toggleVersion(version)
    }
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={suite ? suite.name : '测试集'}
        description={
          <span className="inline-flex items-center gap-2">
            <span className="font-mono text-xs">{suiteId}</span>
            {suite && <span>最新版本 v{suite.latest_version}</span>}
          </span>
        }
        actions={
          <Button variant="outline" asChild>
            <Link to="/suites">返回测试集列表</Link>
          </Button>
        }
      />

      {suiteQuery.isPending && <LoadingState />}
      {suiteQuery.isError && (
        <ErrorAlert
          action={
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void suiteQuery.refetch()}
            >
              重试
            </Button>
          }
        >
          加载失败：{formatApiError(suiteQuery.error)}
        </ErrorAlert>
      )}

      {suite && (
        <>
          {latestSpecQuery.isPending && <LoadingState label="加载最新定义…" />}
          {latestSpecQuery.isError && (
            <ErrorAlert>加载最新定义失败：{formatApiError(latestSpecQuery.error)}</ErrorAlert>
          )}
          {latestSpecQuery.data && (
            <SuiteVersionForm
              key={`${suite.latest_version}-${seed ? `seed-${seed.nonce}` : 'latest'}`}
              suiteId={suiteId}
              latestVersion={suite.latest_version}
              initialSpec={seed?.spec ?? latestSpecQuery.data.spec}
              savedVersion={savedVersion}
              onSaved={(version) => {
                setSavedVersion(version)
                setSeed(null)
              }}
            />
          )}

          <Card>
            <CardHeader>
              <CardTitle>版本历史</CardTitle>
              <CardDescription>
                共 {suite.versions.length} 个不可变版本，点击一行查看完整定义。
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>版本</TableHead>
                    <TableHead>名称</TableHead>
                    <TableHead>用例数</TableHead>
                    <TableHead>来源</TableHead>
                    <TableHead>创建时间</TableHead>
                    <TableHead className="text-right">操作</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {suite.versions.map((version) => {
                    const isSelected = selectedVersion === version.version
                    return (
                      <Fragment key={version.version}>
                        <TableRow
                          data-state={isSelected ? 'selected' : undefined}
                          aria-expanded={isSelected}
                          tabIndex={0}
                          className="cursor-pointer"
                          onClick={() => toggleVersion(version.version)}
                          onKeyDown={(event) => handleRowKeyDown(event, version.version)}
                        >
                          <TableCell
                            className={cn(
                              'border-l-2',
                              isSelected ? 'border-l-primary' : 'border-l-transparent',
                            )}
                          >
                            <span className="inline-flex items-center gap-1.5">
                              <ChevronRightIcon
                                className={cn(
                                  'size-3.5 text-muted-foreground transition-transform',
                                  isSelected && 'rotate-90',
                                )}
                              />
                              <Badge variant="outline">v{version.version}</Badge>
                            </span>
                          </TableCell>
                          <TableCell>{version.name}</TableCell>
                          <TableCell>{version.case_count}</TableCell>
                          <TableCell className="whitespace-normal text-xs">
                            {version.source ? (
                              <span className="flex flex-col gap-0.5">
                                <Link
                                  to="/explorations/$explorationId"
                                  params={{ explorationId: version.source.exploration_id }}
                                  className="font-mono underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                                >
                                  探索 {version.source.exploration_id}
                                </Link>
                                <span className="font-mono text-muted-foreground">
                                  复核 {version.source.review_id}
                                </span>
                              </span>
                            ) : (
                              <span className="text-muted-foreground">手动编辑</span>
                            )}
                          </TableCell>
                          <TableCell className="text-muted-foreground">
                            {formatMs(version.created_ms)}
                          </TableCell>
                          <TableCell className="space-x-2 text-right">
                            <Button variant="outline" size="xs" asChild>
                              <Link
                                to="/runs"
                                search={{ suiteId, suiteVersion: version.version }}
                                onClick={(event) => event.stopPropagation()}
                                onKeyDown={(event) => event.stopPropagation()}
                              >
                                运行此版本
                              </Link>
                            </Button>
                            <Button
                              type="button"
                              variant="outline"
                              size="xs"
                              onClick={(event) => {
                                event.stopPropagation()
                                void loadIntoForm(version.version)
                              }}
                              onKeyDown={(event) => event.stopPropagation()}
                            >
                              用于新版本
                            </Button>
                          </TableCell>
                        </TableRow>
                        {isSelected && (
                          <TableRow className="hover:bg-transparent">
                            <TableCell colSpan={6} className="whitespace-normal bg-muted/30 p-0">
                              <div className="flex flex-col gap-2 p-4">
                                <div className="flex items-center justify-between gap-3">
                                  <div className="flex items-baseline gap-2">
                                    <h3 className="text-sm font-medium">版本定义</h3>
                                    <span className="font-mono text-xs text-muted-foreground">
                                      {suiteId}@v{version.version}
                                    </span>
                                  </div>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => setSelectedVersion(null)}
                                  >
                                    <XIcon />
                                    关闭
                                  </Button>
                                </div>
                                {previewQuery.isPending && <LoadingState />}
                                {previewQuery.isError && (
                                  <ErrorAlert>{formatApiError(previewQuery.error)}</ErrorAlert>
                                )}
                                {previewQuery.data && (
                                  <pre className="max-h-96 overflow-auto rounded-md bg-background p-3 font-mono text-xs leading-relaxed">
                                    {JSON.stringify(previewQuery.data.spec, null, 2)}
                                  </pre>
                                )}
                              </div>
                            </TableCell>
                          </TableRow>
                        )}
                      </Fragment>
                    )
                  })}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  )
}

function SuiteVersionForm({
  suiteId,
  latestVersion,
  initialSpec,
  savedVersion,
  onSaved,
}: {
  suiteId: string
  latestVersion: number
  initialSpec: SuiteDefinition
  savedVersion: number | null
  onSaved: (version: number) => void
}) {
  const queryClient = useQueryClient()
  const [specJson, setSpecJson] = useState(() => JSON.stringify(initialSpec, null, 2))
  const [specError, setSpecError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)

  const saveVersion = useMutation({
    mutationFn: async ({
      expectedVersion,
      spec,
    }: {
      expectedVersion: number
      spec: SuiteDefinition
    }) =>
      unwrap(
        await api.POST('/api/v1/suites/{suite_id}/versions', {
          params: { path: { suite_id: suiteId } },
          body: { expected_version: expectedVersion, spec },
        }),
      ),
    onSuccess: async (ref) => {
      setFormError(null)
      setSpecError(null)
      onSaved(ref.version)
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
      await queryClient.invalidateQueries({ queryKey: ['suites', suiteId] })
    },
    onError: async (error) => {
      if (isApiError(error) && error.code === 'VERSION_CONFLICT') {
        setFormError(CONFLICT_MESSAGE)
        await queryClient.invalidateQueries({ queryKey: ['suites', suiteId] })
        return
      }
      setFormError(formatApiError(error))
    },
  })

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    if (!specJson.trim()) {
      setSpecError('请填写定义 JSON')
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(specJson)
    } catch (error) {
      setSpecError(`定义不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      setSpecError('定义必须是 JSON 对象')
      return
    }
    setSpecError(null)
    saveVersion.mutate({
      expectedVersion: latestVersion,
      spec: parsed as SuiteDefinition,
    })
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>追加测试集版本</CardTitle>
        <CardDescription>
          每次保存都会追加一个不可变版本，当前最新版本为 v{latestVersion}。
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <Field data-invalid={specError ? true : undefined}>
            <FieldLabel htmlFor="suite-version-spec">定义 JSON</FieldLabel>
            <Textarea
              id="suite-version-spec"
              value={specJson}
              spellCheck={false}
              aria-invalid={specError ? true : undefined}
              onChange={(event) => {
                setSpecJson(event.target.value)
                setSpecError(null)
                setFormError(null)
              }}
              className="min-h-72 resize-y font-mono text-xs leading-relaxed"
            />
            <FieldDescription>
              默认载入最新版本定义；保存后生成 v{latestVersion + 1}。
            </FieldDescription>
            <FieldError>{specError}</FieldError>
          </Field>
          <div className="flex items-center gap-3">
            <Button type="submit" disabled={saveVersion.isPending}>
              {saveVersion.isPending && <Spinner data-icon="inline-start" />}
              {saveVersion.isPending ? '提交中…' : '保存新版本'}
            </Button>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setSpecJson(JSON.stringify(initialSpec, null, 2))
                setSpecError(null)
                setFormError(null)
              }}
            >
              撤销编辑
            </Button>
            {savedVersion !== null && (
              <span className="text-sm text-muted-foreground">
                已保存 <span className="font-mono">{suiteId} v{savedVersion}</span>
              </span>
            )}
            <span className="text-xs text-muted-foreground">
              撤销编辑不会创建版本；保存后才会追加不可变版本。
            </span>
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
                  onClick={() => void queryClient.invalidateQueries({ queryKey: ['suites', suiteId] })}
                >
                  刷新详情
                </Button>
              ) : undefined
            }
          >
            {formError}
          </ErrorAlert>
        )}
      </CardContent>
    </Card>
  )
}
