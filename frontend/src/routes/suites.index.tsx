import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useMemo, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { DraftSaveStatus } from '@/components/checklist-template'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { SuiteEditor } from '@/components/suite-editor'
import { PageHeader } from '@/components/page-header'
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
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
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import { BROWSER_HEALTH_TEMPLATE_NAME } from '@/lib/browser-health-template'
import { CHECKLIST_TEMPLATE_NAME } from '@/lib/checklist-template'
import {
  DraftSaveError,
  useServerDraft,
  type ServerSuiteDraft,
} from '@/lib/discovery-draft'
import { ID_PATTERN } from '@/lib/exploration'
import { formatMs } from '@/lib/format'
import {
  usePendingPublish,
  type DraftPublishSubmission,
} from '@/lib/pending-publish'
import {
  editorStateFromDraftContent,
  editorStateToDraftContent,
  templateSuiteState,
  validateSuiteEditor,
  type DraftSuiteDefinition,
  type TemplateKind,
} from '@/lib/suite-editor'

type ManualSuiteDraft = components['schemas']['ManualSuiteDraft']

interface FieldErrors {
  id?: string
}

const CONFLICT_MESSAGE =
  '这个测试集 ID 已有版本，本次未发布。请到该测试集的详情页追加版本，或换一个 ID。'

export const Route = createFileRoute('/suites/')({ component: SuitesRoute })

function SuitesRoute() {
  const [loadedDraft, setLoadedDraft] = useState<ManualSuiteDraft | null>(null)
  const [epoch, setEpoch] = useState(0)
  return (
    <SuitesPage
      key={`${loadedDraft?.id ?? 'new'}-${epoch}`}
      initialDraft={loadedDraft}
      onResumeDraft={(draft) => {
        setLoadedDraft(draft)
        setEpoch((value) => value + 1)
      }}
      onDraftRemoved={() => {
        setLoadedDraft(null)
        setEpoch((value) => value + 1)
      }}
    />
  )
}

function SuitesPage({
  initialDraft,
  onResumeDraft,
  onDraftRemoved,
}: {
  initialDraft: ManualSuiteDraft | null
  onResumeDraft: (draft: ManualSuiteDraft) => void
  onDraftRemoved: () => void
}) {
  const queryClient = useQueryClient()
  const [id, setId] = useState(() => initialDraft?.target_suite_id ?? '')
  const [templateKind, setTemplateKind] = useState<TemplateKind>(() => {
    const name = (
      initialDraft?.content.spec as { name?: unknown } | undefined
    )?.name
    return name === BROWSER_HEALTH_TEMPLATE_NAME ? 'browser-health' : 'catalog-build'
  })
  const [suiteState, setSuiteState] = useState(() =>
    initialDraft
      ? editorStateFromDraftContent(initialDraft.content)
      : templateSuiteState('catalog-build'),
  )
  const [showEditorErrors, setShowEditorErrors] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [published, setPublished] = useState<{ suiteId: string; version: number } | null>(null)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [preparingPublish, setPreparingPublish] = useState(false)
  const pendingDraftPublish = usePendingPublish<DraftPublishSubmission>()

  const draftContent = useMemo(() => editorStateToDraftContent(suiteState), [suiteState])
  const editorValidation = useMemo(() => validateSuiteEditor(suiteState), [suiteState])
  const serverDraft = useServerDraft(
    'manual',
    {
      target_suite_id: id.trim(),
      base_version: 0,
      source: null,
      content: draftContent,
    },
    initialDraft,
    0,
    true,
  )

  const suites = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
  })
  const draftsQuery = useQuery({
    queryKey: ['suite-drafts', { page: 'suites-index' }],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suite-drafts', { params: { query: { limit: 100 } } })),
  })

  const publishDraft = useMutation({
    mutationFn: async ({
      draftId,
      expectedRevision,
      expectedVersion,
      key,
    }: {
      draftId: string
      expectedRevision: number
      expectedVersion: number
      key: string
    }) =>
      unwrap(
        await api.POST('/api/v1/suite-drafts/{draft_id}/publish', {
          params: {
            path: { draft_id: draftId },
            header: { 'Idempotency-Key': key },
          },
          body: { expected_revision: expectedRevision, expected_version: expectedVersion },
        }),
      ),
    onSuccess: async (ref) => {
      pendingDraftPublish.clear()
      setFormError(null)
      setFieldErrors({})
      setShowEditorErrors(false)
      setPublished({ suiteId: ref.id, version: ref.version })
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
      await queryClient.invalidateQueries({ queryKey: ['suites', ref.id] })
      await queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
    },
    onError: (error) => {
      if (isApiError(error) && error.code === 'REVISION_CONFLICT') {
        pendingDraftPublish.clear()
        serverDraft.markConflict()
        setFormError('草稿已被更新，本次未发布。请重新核对并保留当前输入。')
        return
      }
      if (isApiError(error) && error.code === 'VERSION_CONFLICT') {
        pendingDraftPublish.clear()
        setFormError(CONFLICT_MESSAGE)
        return
      }
      setFormError(formatApiError(error))
    },
  })

  function clearFieldError(field: keyof FieldErrors) {
    setFieldErrors((prev) => ({ ...prev, [field]: undefined }))
    setFormError(null)
  }

  function applyTemplate(kind: TemplateKind) {
    setTemplateKind(kind)
    setSuiteState(templateSuiteState(kind))
    setShowEditorErrors(false)
    setFormError(null)
  }

  async function submitSuite(suiteId: string, spec: DraftSuiteDefinition) {
    setPreparingPublish(true)
    try {
      const saved = await serverDraft.flush()
      const fingerprint = JSON.stringify({
        suiteId,
        spec,
        draftId: saved.draftId,
        revision: saved.revision,
        baseVersion: saved.baseVersion,
      })
      const submission = pendingDraftPublish.resolve(fingerprint, (key) => ({
        fingerprint,
        draftId: saved.draftId,
        expectedRevision: saved.revision,
        expectedVersion: saved.baseVersion,
        key,
      }))
      publishDraft.mutate({
        draftId: submission.draftId,
        expectedRevision: submission.expectedRevision,
        expectedVersion: submission.expectedVersion,
        key: submission.key,
      })
    } catch (error) {
      if (error instanceof DraftSaveError) {
        if (!error.conflict) setFormError(error.message)
      } else {
        setFormError(formatApiError(error))
      }
    } finally {
      setPreparingPublish(false)
    }
  }

  const existingSuite = suites.data?.items.find((item) => item.id === id.trim())

  async function discardTemplateDraft() {
    try {
      await serverDraft.discard()
      setDiscardOpen(false)
      await queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
      onDraftRemoved()
    } catch (error) {
      setDiscardOpen(false)
      setFormError(formatApiError(error))
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    const trimmedId = id.trim()
    const errors: FieldErrors = {}
    if (!trimmedId) {
      errors.id = '请填写测试集 ID'
    } else if (!ID_PATTERN.test(trimmedId)) {
      errors.id = '测试集 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
    } else if (existingSuite) {
      errors.id = '该测试集 ID 已存在，请到它的详情页追加版本，或换一个 ID'
    }
    setShowEditorErrors(true)
    setFieldErrors(errors)
    if (errors.id) {
      document.getElementById('suite-id')?.focus()
      return
    }
    if (editorValidation.issues.length > 0) {
      const firstInvalid = document.querySelector<HTMLElement>(
        '[data-invalid="true"] input, [data-invalid="true"] select, [data-invalid="true"] textarea',
      )
      firstInvalid?.focus()
      return
    }
    void submitSuite(trimmedId, editorValidation.spec)
  }

  if (published) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader
          title="测试集"
          description="测试集定义要反复检查的内容：在哪个被测对象查什么、期望得到什么结果。发布测试集版本后，可以在“运行”里用同一套标准检查不同的被测版本。"
        />
        <Card>
          <CardHeader>
            <CardTitle>测试集版本已发布</CardTitle>
            <CardDescription>
              发布成功，下一步仍需开始测试；刚发布的测试集版本已自动选定。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Alert>
              <AlertTitle className="flex flex-wrap items-center gap-2">
                已发布 <span className="font-mono">{published.suiteId}</span>
                <Badge variant="success">v{published.version}</Badge>
              </AlertTitle>
              <AlertDescription>
                发布不会自动开始测试。下一步在运行页选择被测对象、被测版本与已配置的运行环境。
              </AlertDescription>
            </Alert>
            <div className="flex flex-wrap gap-2">
              <Button asChild>
                <Link
                  to="/runs"
                  search={{ suiteId: published.suiteId, suiteVersion: published.version }}
                >
                  运行此版本
                </Link>
              </Button>
              <Button variant="outline" asChild>
                <Link to="/suites/$suiteId" params={{ suiteId: published.suiteId }}>
                  查看版本历史
                </Link>
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={onDraftRemoved}
              >
                继续新建
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="测试集"
        description="测试集定义要反复检查的内容：在哪个被测对象查什么、期望得到什么结果。发布测试集版本后，可以在“运行”里用同一套标准检查不同的被测版本。"
      />

      <Card>
        <CardHeader>
          <CardTitle>新建测试集</CardTitle>
          <CardDescription>
            从参考模板开始，或直接编辑用例：每个用例都能改输入列、样例、执行步骤和检查项，也可以添加多个用例。发布后生成测试集版本 v1，之后可在“运行”里反复执行。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-6">
            <section className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <h2 className="text-sm font-medium">参考模板</h2>
                <p className="text-xs text-muted-foreground">
                  模板只是起始示例：选中后会把下方内容替换成对应定义，之后每一项都可以修改，也可以增删用例。
                </p>
              </div>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={templateKind}
                onValueChange={(value) => {
                  if (!value) return
                  applyTemplate(value as TemplateKind)
                }}
                aria-label="参考模板"
              >
                <ToggleGroupItem value="catalog-build">{CHECKLIST_TEMPLATE_NAME}</ToggleGroupItem>
                <ToggleGroupItem value="browser-health">
                  {BROWSER_HEALTH_TEMPLATE_NAME}
                </ToggleGroupItem>
              </ToggleGroup>
              <div className="flex flex-col gap-1 rounded-lg border bg-muted/30 p-3 text-sm">
                <p className="font-medium">
                  {templateKind === 'catalog-build'
                    ? CHECKLIST_TEMPLATE_NAME
                    : BROWSER_HEALTH_TEMPLATE_NAME}
                </p>
                <p className="text-xs text-muted-foreground">
                  {templateKind === 'catalog-build'
                    ? '示例会查询被测版本记录并核对登记版本：需要已配置 catalog 只读环境。套用后可以修改被测对象、编号、期望版本、查询步骤和检查项。'
                    : '示例会打开 /selftest、点击“展开”并逐行读取 PostgreSQL、Redis、RustFS 的状态：需要已配置的浏览器环境。套用后可以修改步骤、定位方式和期望值。'}
                </p>
              </div>
              <p className="text-xs text-muted-foreground">
                要检查某个站点上的具体操作，可以先到{' '}
                <Link to="/explorations" className="underline underline-offset-4">
                  探索
                </Link>{' '}
                记录一次并确认发现，再从探索页发布为测试集。
              </p>
            </section>

            <section className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <h2 className="text-sm font-medium">测试集 ID</h2>
                <p className="text-xs text-muted-foreground">
                  用于在运行和链接中引用，发布后不能修改。
                </p>
              </div>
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
                    placeholder="例如：catalog-lookup"
                    autoComplete="off"
                  />
                  <FieldDescription>
                    以字母开头，只包含字母、数字、下划线或短横线。
                  </FieldDescription>
                  {existingSuite && (
                    <FieldDescription>
                      这个 ID 已有测试集（最新 v{existingSuite.latest_version}）。
                      <Link
                        to="/suites/$suiteId"
                        params={{ suiteId: existingSuite.id }}
                        className="underline underline-offset-4"
                      >
                        前往详情页追加版本
                      </Link>
                    </FieldDescription>
                  )}
                  <FieldError>{fieldErrors.id}</FieldError>
                </Field>
              </FieldGroup>
            </section>

            <DraftSaveStatus draft={serverDraft} />

            <SuiteEditor
              state={suiteState}
              onChange={(next) => {
                setSuiteState(next)
                setFormError(null)
              }}
              issues={editorValidation.issues}
              showErrors={showEditorErrors}
              idPrefix="new-suite"
            />

            {showEditorErrors && editorValidation.issues.length > 0 && (
              <Alert variant="destructive">
                <AlertTitle>
                  还不能发布，请先修正 {editorValidation.issues.length} 项
                </AlertTitle>
                <AlertDescription>
                  <ul className="list-disc pl-5 text-xs">
                    {editorValidation.issues.slice(0, 10).map((issue, index) => (
                      <li key={`${issue.path}-${index}`}>{issue.message}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}

            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={preparingPublish || publishDraft.isPending}>
                {(preparingPublish || publishDraft.isPending) && (
                  <Spinner data-icon="inline-start" />
                )}
                {preparingPublish || publishDraft.isPending ? '提交中…' : '发布测试集 v1'}
              </Button>
              {(serverDraft.draftId !== null || serverDraft.dirty) && (
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => setDiscardOpen(true)}
                >
                  放弃草稿
                </Button>
              )}
              <span className="text-xs text-muted-foreground">
                发布后生成不可变的 v1；以后修改会生成新版本，旧版本和已有运行结果保持不变。
              </span>
            </div>
            <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>放弃当前草稿？</AlertDialogTitle>
                  <AlertDialogDescription>
                    将删除已保存的草稿并恢复为初始模板内容，此操作不会创建测试集版本。
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>继续编辑</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void discardTemplateDraft()}>
                    确认放弃
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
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
                    onClick={() => void queryClient.invalidateQueries({ queryKey: ['suites'] })}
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

      {draftsQuery.data && draftsQuery.data.items.length > 0 && (
        <Card id="suite-draft-list" className="scroll-mt-4">
          <CardHeader>
            <CardTitle>草稿</CardTitle>
            <CardDescription>
              未发布的草稿会自动保存，第 N 次保存只表示草稿修订；发布后这里保留测试集版本关联。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>类型</TableHead>
                  <TableHead>目标测试集</TableHead>
                  <TableHead>保存次数</TableHead>
                  <TableHead>更新时间</TableHead>
                  <TableHead>状态</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {draftsQuery.data.items.map((draft: ServerSuiteDraft) => (
                  <TableRow key={draft.id}>
                    <TableCell>
                      <Badge variant="outline">
                        {draft.kind === 'manual'
                          ? '手工测试集'
                          : draft.kind === 'checklist'
                            ? '中文清单'
                            : '发现草稿'}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {draft.target_suite_id || '（待填写）'}
                    </TableCell>
                    <TableCell>
                      <span title={`r${draft.revision}`}>第 {draft.revision} 次保存</span>
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {formatMs(draft.updated_ms)}
                    </TableCell>
                    <TableCell>
                      {draft.published ? (
                        <Badge variant="success">已发布 v{draft.published.version}</Badge>
                      ) : (
                        <Badge variant="warning">未发布</Badge>
                      )}
                    </TableCell>
                    <TableCell className="space-x-2 text-right">
                      {draft.published ? (
                        <Button variant="outline" size="xs" asChild>
                          <Link to="/suites/$suiteId" params={{ suiteId: draft.published.id }}>
                            查看版本
                          </Link>
                        </Button>
                      ) : draft.kind === 'manual' && draft.base_version === 0 ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => onResumeDraft(draft)}
                        >
                          继续编辑
                        </Button>
                      ) : draft.kind !== 'discovery' && draft.target_suite_id ? (
                        <Button variant="outline" size="xs" asChild>
                          <Link to="/suites/$suiteId" params={{ suiteId: draft.target_suite_id }}>
                            打开测试集
                          </Link>
                        </Button>
                      ) : draft.source ? (
                        <Button variant="outline" size="xs" asChild>
                          <Link
                            to="/explorations/$explorationId"
                            params={{ explorationId: draft.source.exploration_id }}
                            hash="task-draft"
                          >
                            前往探索
                          </Link>
                        </Button>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      )}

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
              description="在上方从参考模板开始或直接编辑用例，填写测试集 ID 后发布 v1。"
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
