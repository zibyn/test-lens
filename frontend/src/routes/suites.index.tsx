import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { DraftSaveStatus } from '@/components/checklist-template'
import { CopyButton } from '@/components/copy-button'
import { EmptyState, ErrorAlert, LoadingState } from '@/components/feedback'
import { AssistantOutcomeTemplateEditor } from '@/components/assistant-outcome-template'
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
import { Field, FieldLabel } from '@/components/ui/field'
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
import { BROWSER_HEALTH_TEMPLATE_NAME } from '@/lib/browser-health-template'
import { CHECKLIST_TEMPLATE_NAME } from '@/lib/checklist-template'
import {
  ASSISTANT_OUTCOME_EDIT_MODE,
  ASSISTANT_OUTCOME_TEMPLATE_NAME,
  assistantOutcomeDraftContent,
  newAssistantOutcomeTemplateState,
  parseAssistantOutcomeDraftContent,
  validateAssistantOutcomeTemplate,
  type AssistantOutcomeTemplateState,
} from '@/lib/assistant-outcome-template'
import {
  DraftSaveError,
  useServerDraft,
  type ServerSuiteDraft,
} from '@/lib/discovery-draft'
import { formatMs } from '@/lib/format'
import { newClientId } from '@/lib/ids'
import {
  usePendingPublish,
  type DraftPublishSubmission,
} from '@/lib/pending-publish'
import {
  canEditDraftContent,
  editorStateFromDraftContent,
  editorStateToDraftContent,
  goalSuiteState,
  templateSuiteState,
  validateSuiteEditor,
  type DraftSuiteDefinition,
  type SuiteEditorState,
  type TemplateKind,
} from '@/lib/suite-editor'

type ManualSuiteDraft = components['schemas']['ManualSuiteDraft']
type SuiteTemplateKind = TemplateKind | 'assistant-outcome'
type TemplateSelection = SuiteTemplateKind | ''

const CONFLICT_MESSAGE =
  '这个测试集已有版本，本次未发布。请到该测试集的详情页追加版本后重试。'

type StartChoice =
  | { kind: 'template'; template: SuiteTemplateKind }
  | { kind: 'goal'; goal: string }
  | { kind: 'draft' }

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

function canOpenStepsDraft(draft: ManualSuiteDraft | null): boolean {
  if (!draft) return true
  try {
    return canEditDraftContent(draft.content)
  } catch {
    return false
  }
}

function initialTemplateKind(initialDraft: ManualSuiteDraft | null): TemplateSelection {
  if (!initialDraft) return ''
  if (parseAssistantOutcomeDraftContent(initialDraft.content)) return 'assistant-outcome'
  const name = (initialDraft.content.spec as { name?: unknown } | undefined)?.name
  if (name === BROWSER_HEALTH_TEMPLATE_NAME) return 'browser-health'
  if (name === CHECKLIST_TEMPLATE_NAME) return 'catalog-build'
  return ''
}

function initialAssistantState(
  initialDraft: ManualSuiteDraft | null,
): AssistantOutcomeTemplateState | null {
  if (!initialDraft) return null
  return parseAssistantOutcomeDraftContent(initialDraft.content)
}

function initialProtectedDraft(initialDraft: ManualSuiteDraft | null): ManualSuiteDraft | null {
  if (!initialDraft) return null
  if (parseAssistantOutcomeDraftContent(initialDraft.content)) return null
  const ui = initialDraft.content.ui as { mode?: unknown } | undefined
  if (ui?.mode === ASSISTANT_OUTCOME_EDIT_MODE) return initialDraft
  return canOpenStepsDraft(initialDraft) ? null : initialDraft
}

function initialSuiteState(
  initialDraft: ManualSuiteDraft | null,
  start: StartChoice | null,
): SuiteEditorState {
  if (initialDraft) {
    if (initialAssistantState(initialDraft) !== null || initialProtectedDraft(initialDraft) !== null) {
      return templateSuiteState('catalog-build')
    }
    return editorStateFromDraftContent(initialDraft.content)
  }
  if (start?.kind === 'goal') return goalSuiteState(start.goal)
  if (start?.kind === 'template' && start.template !== 'assistant-outcome') {
    return templateSuiteState(start.template)
  }
  return templateSuiteState('catalog-build')
}

function initialAssistantFor(
  initialDraft: ManualSuiteDraft | null,
  start: StartChoice | null,
): AssistantOutcomeTemplateState | null {
  if (initialDraft) return initialAssistantState(initialDraft)
  if (start?.kind === 'template' && start.template === 'assistant-outcome') {
    return newAssistantOutcomeTemplateState()
  }
  return null
}

function initialTemplateSelection(
  initialDraft: ManualSuiteDraft | null,
  start: StartChoice | null,
): TemplateSelection {
  if (initialDraft) return initialTemplateKind(initialDraft)
  if (start?.kind === 'template') return start.template
  return ''
}

function initialBaseline(
  initialDraft: ManualSuiteDraft | null,
  start: StartChoice | null,
): string | null {
  if (initialDraft || start?.kind !== 'template') return null
  if (start.template === 'assistant-outcome') {
    return JSON.stringify(assistantOutcomeDraftContent(newAssistantOutcomeTemplateState()))
  }
  return JSON.stringify(editorStateToDraftContent(templateSuiteState(start.template)))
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
  const [start, setStart] = useState<StartChoice | null>(() =>
    initialDraft ? { kind: 'draft' } : null,
  )
  const [goalInput, setGoalInput] = useState('')
  const [published, setPublished] = useState<{
    suiteId: string
    version: number
    templateKind: TemplateSelection
  } | null>(null)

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

  function chooseTemplate(value: SuiteTemplateKind) {
    setPublished(null)
    setStart({ kind: 'template', template: value })
  }

  if (published) {
    const assistantPublished = published.templateKind === 'assistant-outcome'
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
              {assistantPublished
                ? '发布成功，下一步可导入外部观测记录；刚发布的测试集版本已自动选定。'
                : '发布成功，下一步仍需开始测试；刚发布的测试集版本已自动选定。'}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <Alert>
              <AlertTitle className="flex flex-wrap items-center gap-2">
                已发布 <span className="font-mono">{published.suiteId}</span>
                <CopyButton value={published.suiteId} label="复制测试集编号" />
                <Badge variant="success">v{published.version}</Badge>
              </AlertTitle>
              <AlertDescription>
                {assistantPublished
                  ? '发布不会自动开始测试或调用模型。下一步在导入评测填写助手答复与独立业务记录，由服务端按标准判定。'
                  : '发布不会自动开始测试。下一步在运行页选择被测对象、被测版本与测试集版本；执行方式按步骤自动推导。'}
              </AlertDescription>
            </Alert>
            <div className="flex flex-wrap gap-2">
              {assistantPublished ? (
                <Button asChild>
                  <Link
                    to="/runs/import"
                    search={{ suiteId: published.suiteId, suiteVersion: published.version }}
                  >
                    前往导入评测
                  </Link>
                </Button>
              ) : (
                <Button asChild>
                  <Link
                    to="/runs"
                    search={{ suiteId: published.suiteId, suiteVersion: published.version }}
                  >
                    运行此版本
                  </Link>
                </Button>
              )}
              <Button variant="outline" asChild>
                <Link to="/suites/$suiteId" params={{ suiteId: published.suiteId }}>
                  查看版本历史
                </Link>
              </Button>
              <Button type="button" variant="ghost" onClick={onDraftRemoved}>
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

      {start ? (
        <SuiteDraftComposer
          initialDraft={start.kind === 'draft' ? initialDraft : null}
          initialStart={start}
          onPublished={(next) => setPublished(next)}
          onDraftRemoved={onDraftRemoved}
        />
      ) : (
        <Card>
          <CardHeader>
            <CardTitle>新建测试集</CardTitle>
            <CardDescription>
              写一句业务目标从空白清单开始，或选择参考模板作为起点。打开列表时不会自动创建草稿，选择后再逐步补齐每个用例的输入样例、验收条件和核对依据。
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-6">
            <section className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <h2 className="text-sm font-medium">参考模板</h2>
                <p className="text-xs text-muted-foreground">
                  选择模板会打开对应清单；模板只提供起点，之后可以继续修改用例、样例、步骤和检查项。
                </p>
              </div>
              <ToggleGroup
                type="single"
                variant="outline"
                size="sm"
                onValueChange={(value) => {
                  if (!value) return
                  chooseTemplate(value as SuiteTemplateKind)
                }}
                aria-label="参考模板"
              >
                <ToggleGroupItem value="catalog-build">{CHECKLIST_TEMPLATE_NAME}</ToggleGroupItem>
                <ToggleGroupItem value="browser-health">
                  {BROWSER_HEALTH_TEMPLATE_NAME}
                </ToggleGroupItem>
                <ToggleGroupItem value="assistant-outcome">
                  {ASSISTANT_OUTCOME_TEMPLATE_NAME}
                </ToggleGroupItem>
              </ToggleGroup>
              <p className="text-xs text-muted-foreground">
                要检查某个访问入口上的具体操作，可以先到{' '}
                <Link to="/explorations" className="underline underline-offset-4">
                  探索
                </Link>{' '}
                记录一次并确认发现，再从探索页发布为测试集。
              </p>
            </section>

            <section className="flex flex-col gap-3 rounded-lg border bg-muted/20 p-3">
              <div className="flex flex-col gap-1">
                <h2 className="text-sm font-medium">从业务目标开始</h2>
                <p className="text-xs text-muted-foreground">
                  只写业务目标即可保存未完成的清单草稿；不会预填示例数据、规则或步骤。
                </p>
              </div>
              <Field>
                <FieldLabel htmlFor="goal-start-input">业务目标</FieldLabel>
                <Textarea
                  id="goal-start-input"
                  value={goalInput}
                  onChange={(event) => setGoalInput(event.target.value)}
                  placeholder="例如：用户重试后只应创建一条研究任务"
                  className="min-h-20"
                />
              </Field>
              <div>
                <Button
                  type="button"
                  disabled={goalInput.trim() === ''}
                  onClick={() =>
                    setStart({ kind: 'goal', goal: goalInput.trim() })
                  }
                >
                  从业务目标开始
                </Button>
              </div>
            </section>
          </CardContent>
        </Card>
      )}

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
              description="在上方写业务目标或选择参考模板开始，补齐清单后发布 v1。"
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

function SuiteDraftComposer({
  initialDraft,
  initialStart,
  onPublished,
  onDraftRemoved,
}: {
  initialDraft: ManualSuiteDraft | null
  initialStart: Exclude<StartChoice, { kind: 'draft' }> | { kind: 'draft' }
  onPublished: (published: {
    suiteId: string
    version: number
    templateKind: TemplateSelection
  }) => void
  onDraftRemoved: () => void
}) {
  const queryClient = useQueryClient()
  const [id] = useState(() => initialDraft?.target_suite_id || newClientId('suite'))
  const [templateKind, setTemplateKind] = useState<TemplateSelection>(() =>
    initialTemplateSelection(initialDraft, initialStart),
  )
  const [suiteState, setSuiteState] = useState<SuiteEditorState>(() =>
    initialSuiteState(initialDraft, initialStart),
  )
  const [assistantState, setAssistantState] = useState<AssistantOutcomeTemplateState | null>(
    () => initialAssistantFor(initialDraft, initialStart),
  )
  const [protectedDraft, setProtectedDraft] = useState<ManualSuiteDraft | null>(() =>
    initialProtectedDraft(initialDraft),
  )
  const [showEditorErrors, setShowEditorErrors] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [pendingTemplate, setPendingTemplate] = useState<SuiteTemplateKind | null>(null)
  const [preparingPublish, setPreparingPublish] = useState(false)
  const pendingDraftPublish = usePendingPublish<DraftPublishSubmission>()
  const [baseline, setBaseline] = useState<string | null>(() =>
    initialBaseline(initialDraft, initialStart),
  )
  const autoSaveOnMount = useRef(!initialDraft && initialStart.kind === 'goal')

  const usingAssistantTemplate =
    templateKind === 'assistant-outcome' && assistantState !== null && protectedDraft === null
  const draftContent = useMemo(
    () =>
      usingAssistantTemplate && assistantState
        ? assistantOutcomeDraftContent(assistantState)
        : editorStateToDraftContent(suiteState),
    [assistantState, suiteState, usingAssistantTemplate],
  )
  const draftKey = useMemo(() => JSON.stringify(draftContent), [draftContent])
  const editorValidation = useMemo(
    () =>
      usingAssistantTemplate && assistantState
        ? validateAssistantOutcomeTemplate(assistantState)
        : validateSuiteEditor(suiteState),
    [assistantState, suiteState, usingAssistantTemplate],
  )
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
    protectedDraft === null,
  )

  useEffect(() => {
    if (!autoSaveOnMount.current) return
    autoSaveOnMount.current = false
    if (protectedDraft === null) void serverDraft.retrySave()
    // Save the initial goal-only draft once so it can be restored without further edits.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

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
    }) => {
      return await unwrap(
        await api.POST('/api/v1/suite-drafts/{draft_id}/publish', {
          params: {
            path: { draft_id: draftId },
            header: { 'Idempotency-Key': key },
          },
          body: { expected_revision: expectedRevision, expected_version: expectedVersion },
        }),
      )
    },
    onSuccess: async (ref) => {
      pendingDraftPublish.clear()
      setFormError(null)
      setShowEditorErrors(false)
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
      await queryClient.invalidateQueries({ queryKey: ['suites', ref.id] })
      await queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
      onPublished({ suiteId: ref.id, version: ref.version, templateKind })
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

  function applyTemplate(kind: SuiteTemplateKind) {
    setTemplateKind(kind)
    setShowEditorErrors(false)
    setFormError(null)
    setProtectedDraft(null)
    setPendingTemplate(null)
    if (kind === 'assistant-outcome') {
      const next = newAssistantOutcomeTemplateState()
      setAssistantState(next)
      setBaseline(JSON.stringify(assistantOutcomeDraftContent(next)))
      return
    }
    const next = templateSuiteState(kind)
    setAssistantState(null)
    setSuiteState(next)
    setBaseline(JSON.stringify(editorStateToDraftContent(next)))
  }

  function requestApplyTemplate(kind: SuiteTemplateKind) {
    if (kind === templateKind) return
    if (protectedDraft === null && baseline !== null && baseline === draftKey) {
      applyTemplate(kind)
      return
    }
    setPendingTemplate(kind)
  }

  async function submitSuite(
    suiteId: string,
    spec: DraftSuiteDefinition,
  ) {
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
    setShowEditorErrors(true)
    if (protectedDraft) {
      setFormError('此草稿包含无法无损编辑的结构，请先放弃草稿或改选参考模板。')
      return
    }
    if (editorValidation.issues.length > 0) {
      return
    }
    void submitSuite(id, editorValidation.spec)
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{initialDraft ? '继续编辑测试集草稿' : '新建测试集清单'}</CardTitle>
        <CardDescription>
          先核对每个用例的输入样例、验收条件和核对依据；技术参数在高级编辑中展开。发布后生成测试集版本 v1，之后可在“运行”里反复执行。
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="flex flex-col gap-6">
          <section className="flex flex-col gap-3">
            <div className="flex flex-col gap-1">
              <h2 className="text-sm font-medium">参考模板</h2>
              <p className="text-xs text-muted-foreground">
                切换模板会替换当前未提交的内容，切换前会确认。
              </p>
            </div>
            <ToggleGroup
              type="single"
              variant="outline"
              size="sm"
              value={templateKind}
              onValueChange={(value) => {
                if (!value) return
                requestApplyTemplate(value as SuiteTemplateKind)
              }}
              aria-label="参考模板"
            >
              <ToggleGroupItem value="catalog-build">{CHECKLIST_TEMPLATE_NAME}</ToggleGroupItem>
              <ToggleGroupItem value="browser-health">
                {BROWSER_HEALTH_TEMPLATE_NAME}
              </ToggleGroupItem>
              <ToggleGroupItem value="assistant-outcome">
                {ASSISTANT_OUTCOME_TEMPLATE_NAME}
              </ToggleGroupItem>
            </ToggleGroup>
            {templateKind !== '' && (
              <div className="flex flex-col gap-1 rounded-lg border bg-muted/30 p-3 text-sm">
                <p className="font-medium">
                  {templateKind === 'catalog-build'
                    ? CHECKLIST_TEMPLATE_NAME
                    : templateKind === 'browser-health'
                      ? BROWSER_HEALTH_TEMPLATE_NAME
                      : ASSISTANT_OUTCOME_TEMPLATE_NAME}
                </p>
                <p className="text-xs text-muted-foreground">
                  {templateKind === 'catalog-build'
                    ? '示例会查询被测版本记录并核对登记版本：需要在被测版本下配置构建历史查询配置。套用后可以修改被测对象、编号、期望版本、查询步骤和检查项。'
                    : templateKind === 'browser-health'
                      ? '示例会打开 /selftest、点击“展开”并逐行读取 PostgreSQL、Redis、RustFS 的状态：需要为被测对象配置访问入口。套用后可以修改步骤、定位方式和期望值。'
                      : '示例面向“助手重试后只创建一次”的评测标准：按业务对象核对助手声称已创建与独立业务记录的实际创建数量，固定 assistant 与 business 两类外部证据。无需先探索或手写 JSON，填写业务对象并确认关键检查“恰好 1 条”即可保存草稿并发布。'}
                </p>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              要检查某个访问入口上的具体操作，可以先到{' '}
              <Link to="/explorations" className="underline underline-offset-4">
                探索
              </Link>{' '}
              记录一次并确认发现，再从探索页发布为测试集。
            </p>
          </section>

          {protectedDraft ? (
            <div className="flex flex-col gap-3">
              <Alert>
                <AlertTitle>此草稿包含无法无损编辑的结构</AlertTitle>
                <AlertDescription>
                  为避免静默删字段或把外部证据来源改成步骤，当前草稿保留原始内容且未自动改写。原始定义如下；如需重新开始，请放弃草稿或改选参考模板。
                </AlertDescription>
              </Alert>
              <pre className="max-h-96 overflow-auto rounded-md bg-background p-3 font-mono text-xs leading-relaxed">
                {JSON.stringify(protectedDraft.content, null, 2)}
              </pre>
            </div>
          ) : (
            <>
              <DraftSaveStatus draft={serverDraft} />
              {usingAssistantTemplate && assistantState ? (
                <AssistantOutcomeTemplateEditor
                  state={assistantState}
                  onChange={(next) => {
                    setAssistantState(next)
                    setFormError(null)
                  }}
                  issues={editorValidation.issues}
                  showErrors={showEditorErrors}
                  idPrefix="new-suite"
                />
              ) : (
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
              )}
            </>
          )}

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
            <Button
              type="submit"
              disabled={preparingPublish || publishDraft.isPending || protectedDraft !== null}
            >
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
                  将删除已保存的草稿并返回新建入口，此操作不会创建测试集版本。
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
          <AlertDialog
            open={pendingTemplate !== null}
            onOpenChange={(open) => {
              if (!open) setPendingTemplate(null)
            }}
          >
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>替换当前测试集内容？</AlertDialogTitle>
                <AlertDialogDescription>
                  切换参考模板会替换当前未提交的内容，并更新已保存的草稿。当前内容不会自动保留；如需要请先选择“保留当前内容”。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>保留当前内容</AlertDialogCancel>
                <AlertDialogAction
                  onClick={() => {
                    if (pendingTemplate) applyTemplate(pendingTemplate)
                  }}
                >
                  确认替换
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
  )
}
