import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useMemo, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { BrowserHealthTemplatePreview } from '@/components/browser-health-template'
import { ChecklistTemplateEditor, DraftSaveStatus } from '@/components/checklist-template'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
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
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  browserHealthTemplateSpec,
  BROWSER_HEALTH_TEMPLATE_NAME,
} from '@/lib/browser-health-template'
import {
  CHECKLIST_TEMPLATE_NAME,
  checklistSpec,
  newChecklistTemplateState,
  validateChecklist,
  type ChecklistTemplateState,
} from '@/lib/checklist-template'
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
  type PendingPublish,
} from '@/lib/pending-publish'

type SuiteDefinition = components['schemas']['SuiteDefinition']
type ChecklistSuiteDraft = components['schemas']['ChecklistSuiteDraft']
type CreateMode = 'template' | 'browser' | 'json'

type FieldName = 'id' | 'spec'
type FieldErrors = Partial<Record<FieldName, string>>

const FIELD_ORDER: FieldName[] = ['id', 'spec']
const FIELD_INPUT_IDS: Record<FieldName, string> = {
  id: 'suite-id',
  spec: 'suite-spec',
}
const CONFLICT_MESSAGE = '测试集版本已被更新，本次未发布。请保留输入并刷新后重试。'

export const Route = createFileRoute('/suites/')({ component: SuitesRoute })

function SuitesRoute() {
  const [loadedDraft, setLoadedDraft] = useState<ChecklistSuiteDraft | null>(null)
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
  initialDraft: ChecklistSuiteDraft | null
  onResumeDraft: (draft: ChecklistSuiteDraft) => void
  onDraftRemoved: () => void
}) {
  const queryClient = useQueryClient()
  const [mode, setMode] = useState<CreateMode>('template')
  const [id, setId] = useState(() => initialDraft?.target_suite_id ?? '')
  const [specJson, setSpecJson] = useState('')
  const [templateState, setTemplateState] = useState<ChecklistTemplateState>(
    () =>
      (initialDraft?.content as ChecklistTemplateState | undefined) ??
      newChecklistTemplateState(),
  )
  const [showTemplateErrors, setShowTemplateErrors] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [published, setPublished] = useState<{ suiteId: string; version: number } | null>(null)
  const pendingVersionPublish = usePendingPublish<PendingPublish>()

  const templateValidation = useMemo(
    () => validateChecklist(templateState),
    [templateState],
  )
  const [discardOpen, setDiscardOpen] = useState(false)
  const [preparingPublish, setPreparingPublish] = useState(false)
  const pendingDraftPublish = usePendingPublish<DraftPublishSubmission>()
  const serverDraft = useServerDraft<ChecklistTemplateState>(
    'checklist',
    {
      target_suite_id: id.trim(),
      base_version: 0,
      source: null,
      content: templateState,
    },
    initialDraft,
    0,
    mode === 'template',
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
      setShowTemplateErrors(false)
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

  const saveVersion = useMutation({
    mutationFn: async ({
      suiteId,
      expectedVersion,
      spec,
      key,
    }: {
      suiteId: string
      expectedVersion: number
      spec: SuiteDefinition
      key: string
    }) =>
      unwrap(
        await api.POST('/api/v1/suites/{suite_id}/versions', {
          params: {
            path: { suite_id: suiteId },
            header: { 'Idempotency-Key': key },
          },
          body: { expected_version: expectedVersion, spec },
        }),
      ),
    onSuccess: async (ref) => {
      pendingVersionPublish.clear()
      setFormError(null)
      setFieldErrors({})
      setPublished({ suiteId: ref.id, version: ref.version })
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
      await queryClient.invalidateQueries({ queryKey: ['suites', ref.id] })
    },
    onError: (error) => {
      if (isApiError(error) && error.code === 'VERSION_CONFLICT') {
        setFormError(CONFLICT_MESSAGE)
        return
      }
      setFormError(formatApiError(error))
    },
  })

  function clearFieldError(field: FieldName) {
    setFieldErrors((prev) => ({ ...prev, [field]: undefined }))
    setFormError(null)
  }

  function submit(suiteId: string, spec: SuiteDefinition) {
    const fingerprint = JSON.stringify({ suiteId, expectedVersion: 0, spec })
    const submission = pendingVersionPublish.resolve(fingerprint, (key) => ({
      fingerprint,
      key,
    }))
    saveVersion.mutate({
      suiteId,
      expectedVersion: 0,
      spec,
      key: submission.key,
    })
  }

  async function submitChecklist(suiteId: string) {
    const spec = checklistSpec(templateState)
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
    }

    if (mode === 'template') {
      setShowTemplateErrors(true)
      if (Object.keys(errors).length > 0 || !templateValidation.valid) {
        setFieldErrors(errors)
        const targetId = errors.id
          ? FIELD_INPUT_IDS.id
          : document.getElementById('new-checklist-name')
            ? 'new-checklist-name'
            : null
        if (targetId) document.getElementById(targetId)?.focus()
        return
      }
      setFieldErrors({})
      void submitChecklist(trimmedId)
      return
    }

    if (mode === 'browser') {
      if (Object.keys(errors).length > 0) {
        setFieldErrors(errors)
        document.getElementById(FIELD_INPUT_IDS.id)?.focus()
        return
      }
      setFieldErrors({})
      submit(trimmedId, browserHealthTemplateSpec())
      return
    }

    let parsedSpec: SuiteDefinition | undefined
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
    submit(trimmedId, parsedSpec as SuiteDefinition)
  }

  if (published) {
    return (
      <div className="flex flex-col gap-6">
        <PageHeader
          title="测试集"
          description="管理测试集身份与不可变版本。列表展示每个测试集的最新状态，版本历史在详情中维护。"
        />
        <Card>
          <CardHeader>
            <CardTitle>测试集版本已发布</CardTitle>
            <CardDescription>
              从发布结果可直接进入运行页，刚发布的版本已自动选定。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Alert>
              <AlertTitle className="flex flex-wrap items-center gap-2">
                已发布 <span className="font-mono">{published.suiteId}</span>
                <Badge variant="success">v{published.version}</Badge>
              </AlertTitle>
              <AlertDescription>
                发布不会自动执行。下一步在运行页选择被测部署与已配置的运行环境。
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
        description="管理测试集身份与不可变版本。列表展示每个测试集的最新状态，版本历史在详情中维护。"
      />

      <Card>
        <CardHeader>
          <CardTitle>新建测试集</CardTitle>
          <CardDescription>
            选择“{CHECKLIST_TEMPLATE_NAME}”或“{BROWSER_HEALTH_TEMPLATE_NAME}”模板发布 v1；原有高级 JSON 定义仍可查看和维护。
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={handleSubmit} className="flex flex-col gap-5">
            <div className="flex flex-wrap items-center gap-3">
              <span className="text-sm font-medium">创建方式</span>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                value={mode}
                onValueChange={(value) => {
                  if (!value) return
                  setMode(value as CreateMode)
                  setFormError(null)
                  setFieldErrors({})
                  setShowTemplateErrors(false)
                }}
                aria-label="创建方式"
              >
                <ToggleGroupItem value="template">按编号找回已登记构建</ToggleGroupItem>
                <ToggleGroupItem value="browser">展开健康检查</ToggleGroupItem>
                <ToggleGroupItem value="json">高级 JSON 定义</ToggleGroupItem>
              </ToggleGroup>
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
                  {mode === 'template'
                    ? '发布 v1 使用此 ID；填写已有 ID 会被版本冲突拒绝，追加版本请进入详情页。'
                    : '填写已有 ID 会被版本冲突拒绝，追加版本请进入详情页。'}
                </FieldDescription>
                <FieldError>{fieldErrors.id}</FieldError>
              </Field>
            </FieldGroup>

            {mode === 'template' ? (
              <>
                <DraftSaveStatus draft={serverDraft} />
                <ChecklistTemplateEditor
                  state={templateState}
                  onChange={(next) => {
                    setTemplateState(next)
                    setFormError(null)
                  }}
                  validation={templateValidation}
                  showErrors={showTemplateErrors}
                  idPrefix="new-checklist"
                />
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
                </div>
                <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>放弃当前草稿？</AlertDialogTitle>
                      <AlertDialogDescription>
                        将删除服务端草稿并恢复初始中文清单，此操作不会创建测试集版本。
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
              </>
            ) : mode === 'browser' ? (
              <>
                <BrowserHealthTemplatePreview />
                <div>
                  <Button type="submit" disabled={saveVersion.isPending}>
                    {saveVersion.isPending && <Spinner data-icon="inline-start" />}
                    {saveVersion.isPending ? '提交中…' : '发布测试集 v1'}
                  </Button>
                </div>
              </>
            ) : (
              <>
                <FieldGroup>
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
                  <Button type="submit" disabled={saveVersion.isPending}>
                    {saveVersion.isPending && <Spinner data-icon="inline-start" />}
                    {saveVersion.isPending ? '提交中…' : '创建测试集'}
                  </Button>
                </div>
              </>
            )}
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
              服务端保存的未发布草稿与已发布关联；重新打开不会依赖当前标签页存储。
            </CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>类型</TableHead>
                  <TableHead>目标测试集</TableHead>
                  <TableHead>修订</TableHead>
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
                        {draft.kind === 'checklist' ? '中文清单' : '发现草稿'}
                      </Badge>
                    </TableCell>
                    <TableCell className="font-mono text-xs">
                      {draft.target_suite_id || '（待填写）'}
                    </TableCell>
                    <TableCell>r{draft.revision}</TableCell>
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
                      ) : draft.kind === 'checklist' && draft.base_version === 0 ? (
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          onClick={() => onResumeDraft(draft as ChecklistSuiteDraft)}
                        >
                          继续编辑
                        </Button>
                      ) : draft.kind === 'checklist' && draft.target_suite_id ? (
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
              description="使用上方“按编号找回已登记构建”模板创建第一个测试集。"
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
