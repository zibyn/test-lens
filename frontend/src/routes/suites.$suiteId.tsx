import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, createFileRoute } from '@tanstack/react-router'
import { ChevronRightIcon, XIcon } from 'lucide-react'
import {
  Fragment,
  useEffect,
  useMemo,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import {
  BrowserHealthReadable,
} from '@/components/browser-health-template'
import { AssistantOutcomeTemplateEditor } from '@/components/assistant-outcome-template'
import { ChecklistReadable, DraftSaveStatus } from '@/components/checklist-template'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import { PageHeader } from '@/components/page-header'
import { SuiteEditor } from '@/components/suite-editor'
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
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  assistantOutcomeDraftContent,
  parseAssistantOutcomeDraftContent,
  parseAssistantOutcomeTemplate,
  validateAssistantOutcomeTemplate,
  type AssistantOutcomeTemplateState,
} from '@/lib/assistant-outcome-template'
import { parseBrowserHealthTemplate } from '@/lib/browser-health-template'
import { parseChecklistTemplate } from '@/lib/checklist-template'
import { DraftSaveError, useServerDraft } from '@/lib/discovery-draft'
import { formatMs } from '@/lib/format'
import {
  usePendingPublish,
  type DraftPublishSubmission,
  type PendingPublish,
} from '@/lib/pending-publish'
import {
  canEditDraftContent,
  canEditWithSuiteEditor,
  editorStateFromDraftContent,
  editorStateFromSpec,
  editorStateToDraftContent,
  validateSuiteEditor,
  type SuiteEditorState,
} from '@/lib/suite-editor'
import { cn } from '@/lib/utils'

type SuiteDefinition = components['schemas']['SuiteDefinition']
type ManualSuiteDraft = components['schemas']['ManualSuiteDraft']

const CONFLICT_MESSAGE = '测试集版本已被更新，本次未创建版本。请核对版本历史后重试。'
type EditorMode = 'editor' | 'json'

function canVisualEdit(spec: SuiteDefinition): boolean {
  return (
    parseAssistantOutcomeTemplate(spec) !== null || canEditWithSuiteEditor(spec)
  )
}

export const Route = createFileRoute('/suites/$suiteId')({ component: SuiteDetailRoute })

function SuiteDetailRoute() {
  const { suiteId } = Route.useParams()
  return <SuiteDetailPage key={suiteId} suiteId={suiteId} />
}

interface EditorBase {
  sourceVersion: number
  expectedVersion: number
  spec: SuiteDefinition
  mode: EditorMode
  nonce: number
  draft: ManualSuiteDraft | null
}

function SuiteDetailPage({ suiteId }: { suiteId: string }) {
  const queryClient = useQueryClient()
  const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
  const [editorBase, setEditorBase] = useState<EditorBase | null>(null)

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

  useEffect(() => {
    const latestSpec = latestSpecQuery.data
    if (!suite || !latestSpec) return
    if (latestSpec.version !== suite.latest_version) return
    setEditorBase(
      (prev) =>
        prev ?? {
          sourceVersion: latestSpec.version,
          expectedVersion: suite.latest_version,
          spec: latestSpec.spec,
          mode: canVisualEdit(latestSpec.spec) ? 'editor' : 'json',
          nonce: 1,
          draft: null,
        },
    )
  }, [suite, latestSpecQuery.data])
  const activeBase = editorBase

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
    if (!suite) return
    try {
      const data = await unwrap(
        await api.GET('/api/v1/suites/{suite_id}/versions/{version}', {
          params: { path: { suite_id: suiteId, version } },
        }),
      )
      setEditorBase((prev) => ({
        sourceVersion: version,
        expectedVersion: suite.latest_version,
        spec: data.spec,
        mode: canVisualEdit(data.spec) ? 'editor' : 'json',
        nonce: (prev?.nonce ?? 0) + 1,
        draft: null,
      }))
    } catch {
      // The form keeps its current content; the list row shows its own error state.
    }
  }

  const draftsQuery = useQuery({
    queryKey: ['suite-drafts', { target: suiteId, kind: 'manual' }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suite-drafts', {
          params: {
            query: { kind: 'manual', target_suite_id: suiteId, limit: 100 },
          },
        }),
      ),
    enabled: suite !== undefined,
  })
  const unpublishedDrafts = (draftsQuery.data?.items ?? []).filter(
    (item): item is ManualSuiteDraft =>
      item.kind === 'manual' && item.published === null && item.target_suite_id === suiteId,
  )

  function resumeDraft(draft: ManualSuiteDraft) {
    const spec = draft.content.spec as SuiteDefinition
    const sourceVersion = draft.base_version >= 1 ? draft.base_version : suite?.latest_version ?? 1
    const visualDraft =
      parseAssistantOutcomeDraftContent(draft.content) !== null ||
      canEditDraftContent(draft.content)
    setEditorBase((prev) => ({
      sourceVersion,
      expectedVersion: draft.base_version,
      spec,
      mode: visualDraft ? 'editor' : 'json',
      nonce: (prev?.nonce ?? 0) + 1,
      draft,
    }))
  }

  function clearDraftFromEditor() {
    setEditorBase((prev) =>
      prev ? { ...prev, draft: null, nonce: prev.nonce + 1 } : prev,
    )
    void queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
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
          {!activeBase && latestSpecQuery.isPending && <LoadingState label="加载最新定义…" />}
          {!activeBase && latestSpecQuery.isError && (
            <ErrorAlert>加载最新定义失败：{formatApiError(latestSpecQuery.error)}</ErrorAlert>
          )}
          {activeBase && (
            <SuiteVersionEditorCard
              key={`${activeBase.nonce}-${activeBase.draft?.id ?? 'new'}`}
              suiteId={suiteId}
              base={activeBase}
              initialDraft={activeBase.draft}
              onDraftRemoved={clearDraftFromEditor}
            />
          )}

          {unpublishedDrafts.length > 0 && (
            <Card id="suite-draft-list">
              <CardHeader>
                <CardTitle>本测试集草稿</CardTitle>
                <CardDescription>
                  服务端保存的未发布草稿，可在新浏览器上下文继续编辑；放弃不会创建版本。
                </CardDescription>
              </CardHeader>
              <CardContent>
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>草稿</TableHead>
                      <TableHead>基准测试集版本</TableHead>
                      <TableHead>草稿修订</TableHead>
                      <TableHead>更新时间</TableHead>
                      <TableHead className="text-right">操作</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {unpublishedDrafts.map((draft) => (
                      <TableRow key={draft.id}>
                        <TableCell className="font-mono text-xs">{draft.id}</TableCell>
                        <TableCell>基准 {draft.base_version}</TableCell>
                        <TableCell>r{draft.revision}</TableCell>
                        <TableCell className="text-muted-foreground">
                          {formatMs(draft.updated_ms)}
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            onClick={() => void resumeDraft(draft)}
                          >
                            继续编辑草稿
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          )}

          <Card>
            <CardHeader>
              <CardTitle>版本历史</CardTitle>
              <CardDescription>
                共 {suite.versions.length} 个版本；每个版本发布后不能修改。点击一行查看它检查什么（中文清单）和完整定义。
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
                              <div className="flex flex-col gap-3 p-4">
                                <div className="flex items-center justify-between gap-3">
                                  <div className="flex items-baseline gap-2">
                                    <h3 className="text-sm font-medium">版本详情</h3>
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
                                  <VersionDetail spec={previewQuery.data.spec} />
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

function VersionDetail({ spec }: { spec: SuiteDefinition }) {
  const checklist = parseChecklistTemplate(spec)
  const browserTemplate = parseBrowserHealthTemplate(spec)
  if (browserTemplate) {
    return (
      <>
        <BrowserHealthReadable template={browserTemplate} />
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">
            完整定义（JSON）
          </summary>
          <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-background p-3 font-mono text-xs leading-relaxed">
            {JSON.stringify(spec, null, 2)}
          </pre>
        </details>
      </>
    )
  }
  if (checklist) {
    return (
      <>
        <ChecklistReadable state={checklist} />
        <details>
          <summary className="cursor-pointer text-xs text-muted-foreground">
            完整定义（JSON）
          </summary>
          <pre className="mt-2 max-h-96 overflow-auto rounded-md bg-background p-3 font-mono text-xs leading-relaxed">
            {JSON.stringify(spec, null, 2)}
          </pre>
        </details>
      </>
    )
  }
  return (
    <>
      <p className="text-xs text-muted-foreground">
        此版本包含高级步骤、外部事实或自定义结构，无法无损还原为中文清单，仅展示完整定义。
      </p>
      <pre className="max-h-96 overflow-auto rounded-md bg-background p-3 font-mono text-xs leading-relaxed">
        {JSON.stringify(spec, null, 2)}
      </pre>
    </>
  )
}

function SuiteVersionEditorCard({
  suiteId,
  base,
  initialDraft,
  onDraftRemoved,
}: {
  suiteId: string
  base: EditorBase
  initialDraft: ManualSuiteDraft | null
  onDraftRemoved: () => void
}) {
  const queryClient = useQueryClient()
  const assistantBase = useMemo(() => parseAssistantOutcomeTemplate(base.spec), [base.spec])
  const initialAssistant = initialDraft
    ? parseAssistantOutcomeDraftContent(initialDraft.content)
    : null
  const canEditor = useMemo(
    () =>
      assistantBase !== null ||
      initialAssistant !== null ||
      (initialDraft !== null
        ? canEditDraftContent(initialDraft.content)
        : canEditWithSuiteEditor(base.spec)),
    [assistantBase, base.spec, initialAssistant, initialDraft],
  )
  const [mode, setMode] = useState<EditorMode>(base.mode)
  const [usingAssistantTemplate, setUsingAssistantTemplate] = useState(
    assistantBase !== null || initialAssistant !== null,
  )
  const [assistantState, setAssistantState] = useState<AssistantOutcomeTemplateState | null>(
    () => initialAssistant ?? assistantBase,
  )
  const [editorState, setEditorState] = useState<SuiteEditorState>(() =>
    initialDraft && initialAssistant === null
      ? editorStateFromDraftContent(initialDraft.content)
      : editorStateFromSpec(base.spec),
  )
  const [showEditorErrors, setShowEditorErrors] = useState(false)
  const [specJson, setSpecJson] = useState(() => JSON.stringify(base.spec, null, 2))
  const [specError, setSpecError] = useState<string | null>(null)
  const [formError, setFormError] = useState<string | null>(null)
  const [publishedVersion, setPublishedVersion] = useState<number | null>(null)
  const [discardOpen, setDiscardOpen] = useState(false)
  const [preparingPublish, setPreparingPublish] = useState(false)
  const pendingVersionPublish = usePendingPublish<PendingPublish>()
  const pendingDraftPublish = usePendingPublish<DraftPublishSubmission>()
  const draftContent = useMemo(
    () =>
      usingAssistantTemplate && assistantState
        ? assistantOutcomeDraftContent(assistantState)
        : editorStateToDraftContent(editorState),
    [assistantState, editorState, usingAssistantTemplate],
  )
  const validation = useMemo(
    () =>
      usingAssistantTemplate && assistantState
        ? validateAssistantOutcomeTemplate(assistantState)
        : validateSuiteEditor(editorState),
    [assistantState, editorState, usingAssistantTemplate],
  )
  const serverDraft = useServerDraft(
    'manual',
    {
      target_suite_id: suiteId,
      base_version: base.expectedVersion,
      source: null,
      content: draftContent,
    },
    initialDraft,
    0,
    mode === 'editor',
  )

  const saveVersion = useMutation({
    mutationFn: async ({
      spec,
      expectedVersion,
      key,
    }: {
      spec: SuiteDefinition
      expectedVersion: number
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
      setSpecError(null)
      setPublishedVersion(ref.version)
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
      setSpecError(null)
      setShowEditorErrors(false)
      setPublishedVersion(ref.version)
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
      await queryClient.invalidateQueries({ queryKey: ['suites', suiteId] })
      await queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
    },
    onError: async (error) => {
      if (isApiError(error) && error.code === 'REVISION_CONFLICT') {
        pendingDraftPublish.clear()
        serverDraft.markConflict()
        setFormError('草稿已被更新，本次未发布。请重新核对并保留当前输入。')
        return
      }
      if (isApiError(error) && error.code === 'VERSION_CONFLICT') {
        pendingDraftPublish.clear()
        setFormError(CONFLICT_MESSAGE)
        await queryClient.invalidateQueries({ queryKey: ['suites', suiteId] })
        return
      }
      setFormError(formatApiError(error))
    },
  })

  async function discardEditorDraft() {
    try {
      await serverDraft.discard()
      setDiscardOpen(false)
      onDraftRemoved()
    } catch (error) {
      setDiscardOpen(false)
      setFormError(formatApiError(error))
    }
  }

  function mutateVersion(spec: SuiteDefinition) {
    const fingerprint = JSON.stringify({
      suiteId,
      expectedVersion: base.expectedVersion,
      spec,
    })
    const submission = pendingVersionPublish.resolve(fingerprint, (key) => ({
      fingerprint,
      key,
    }))
    saveVersion.mutate({
      spec,
      expectedVersion: base.expectedVersion,
      key: submission.key,
    })
  }

  async function handleEditorSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    setShowEditorErrors(true)
    if (validation.issues.length > 0) {
      const firstInvalid = document.querySelector<HTMLElement>(
        '[data-invalid="true"] input, [data-invalid="true"] select, [data-invalid="true"] textarea',
      )
      firstInvalid?.focus()
      return
    }
    setPreparingPublish(true)
    try {
      const saved = await serverDraft.flush()
      const fingerprint = JSON.stringify({
        suiteId,
        spec: validation.spec,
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

  function handleJsonSubmit(event: FormEvent<HTMLFormElement>) {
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
    mutateVersion(parsed as SuiteDefinition)
  }

  function changeMode(next: string) {
    if (!next || next === mode) return
    setFormError(null)
    if (next === 'editor') {
      if (!canEditor) return
      let parsed: unknown
      try {
        parsed = JSON.parse(specJson)
      } catch {
        setSpecError('当前 JSON 不是合法定义，请先修正后再切换到可视化编辑。')
        return
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        setSpecError('定义必须是 JSON 对象')
        return
      }
      const assistantTemplate = parseAssistantOutcomeTemplate(parsed)
      if (assistantTemplate) {
        setAssistantState(assistantTemplate)
        setUsingAssistantTemplate(true)
        setShowEditorErrors(false)
        setSpecError(null)
        setMode('editor')
        return
      }
      if (
        !canEditDraftContent({
          spec: parsed,
          ui: { mode: 'suite-editor' },
        })
      ) {
        setSpecError('当前 JSON 包含外部事实来源或不支持的步骤，请继续使用高级 JSON 定义。')
        return
      }
      setAssistantState(null)
      setUsingAssistantTemplate(false)
      setEditorState(editorStateFromSpec(parsed as SuiteDefinition))
      setShowEditorErrors(false)
      setSpecError(null)
      setMode('editor')
      return
    }
    setSpecJson(JSON.stringify(validation.spec, null, 2))
    setSpecError(null)
    setMode('json')
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>追加测试集版本</CardTitle>
        <CardDescription>
          当前从测试集版本 v{base.sourceVersion} 开始修改，发布后会生成新的测试集版本 v{base.expectedVersion + 1}，
          旧测试集版本保持不变。如果期间已有更新的版本，发布会提示冲突并保留当前输入。
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-sm font-medium">编辑方式</span>
          <ToggleGroup
            type="single"
            variant="outline"
            size="sm"
            value={mode}
            onValueChange={changeMode}
            aria-label="编辑方式"
          >
            {canEditor && <ToggleGroupItem value="editor">可视化编辑</ToggleGroupItem>}
            <ToggleGroupItem value="json">高级 JSON 定义</ToggleGroupItem>
          </ToggleGroup>
          {!canEditor && (
            <span className="text-xs text-muted-foreground">
              此版本包含外部事实来源或不在可视化编辑器范围内的步骤，只能编辑完整 JSON 定义。
            </span>
          )}
        </div>

        {publishedVersion !== null && (
          <Alert>
            <AlertTitle className="flex flex-wrap items-center gap-2">
              已发布 <span className="font-mono">{suiteId}</span>
              <Badge variant="success">v{publishedVersion}</Badge>
            </AlertTitle>
            <AlertDescription>
              <span className="flex flex-wrap items-center gap-2">
                版本历史已保留旧版本。
                {usingAssistantTemplate || assistantBase !== null ? (
                  <Button variant="outline" size="xs" asChild>
                    <Link
                      to="/runs/import"
                      search={{ suiteId, suiteVersion: publishedVersion }}
                    >
                      前往导入评测
                    </Link>
                  </Button>
                ) : (
                  <Button variant="outline" size="xs" asChild>
                    <Link
                      to="/runs"
                      search={{ suiteId, suiteVersion: publishedVersion }}
                    >
                      运行此版本
                    </Link>
                  </Button>
                )}
              </span>
            </AlertDescription>
          </Alert>
        )}

        {mode === 'editor' ? (
          <form onSubmit={handleEditorSubmit} className="flex flex-col gap-4">
            <DraftSaveStatus draft={serverDraft} />
            {usingAssistantTemplate && assistantState ? (
              <AssistantOutcomeTemplateEditor
                state={assistantState}
                onChange={(next) => {
                  setAssistantState(next)
                  setFormError(null)
                }}
                issues={validation.issues}
                showErrors={showEditorErrors}
                idPrefix="edit-suite"
              />
            ) : (
              <SuiteEditor
                state={editorState}
                onChange={(next) => {
                  setEditorState(next)
                  setFormError(null)
                }}
                issues={validation.issues}
                showErrors={showEditorErrors}
                idPrefix="edit-suite"
              />
            )}
            {showEditorErrors && validation.issues.length > 0 && (
              <Alert variant="destructive">
                <AlertTitle>
                  还不能发布，请先修正 {validation.issues.length} 项
                </AlertTitle>
                <AlertDescription>
                  <ul className="list-disc pl-5 text-xs">
                    {validation.issues.slice(0, 10).map((issue, index) => (
                      <li key={`${issue.path}-${index}`}>{issue.message}</li>
                    ))}
                  </ul>
                </AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap items-center gap-3">
              <Button
                type="submit"
                disabled={
                  preparingPublish || publishDraft.isPending || publishedVersion !== null
                }
              >
                {(preparingPublish || publishDraft.isPending) && (
                  <Spinner data-icon="inline-start" />
                )}
                {preparingPublish || publishDraft.isPending
                  ? '提交中…'
                  : `发布测试集版本 v${base.expectedVersion + 1}`}
              </Button>
              {(serverDraft.draftId !== null || serverDraft.dirty) && (
                <Button type="button" variant="outline" onClick={() => setDiscardOpen(true)}>
                  放弃草稿
                </Button>
              )}
              <span className="text-xs text-muted-foreground">
                发布后追加不可变的测试集版本，旧版本保持不变。
              </span>
            </div>
            <AlertDialog open={discardOpen} onOpenChange={setDiscardOpen}>
              <AlertDialogContent>
                <AlertDialogHeader>
                  <AlertDialogTitle>放弃当前草稿？</AlertDialogTitle>
                  <AlertDialogDescription>
                    将删除已保存的草稿并恢复为测试集版本 v{base.sourceVersion} 的内容，此操作不会创建新的测试集版本。
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>继续编辑</AlertDialogCancel>
                  <AlertDialogAction onClick={() => void discardEditorDraft()}>
                    确认放弃
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </form>
        ) : (
          <form onSubmit={handleJsonSubmit} className="flex flex-col gap-4">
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
                默认载入 v{base.sourceVersion} 定义；保存后生成 v{base.expectedVersion + 1}。
              </FieldDescription>
              <FieldError>{specError}</FieldError>
            </Field>
            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={saveVersion.isPending || publishedVersion !== null}>
                {saveVersion.isPending && <Spinner data-icon="inline-start" />}
                {saveVersion.isPending ? '提交中…' : '保存新版本'}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setSpecJson(JSON.stringify(base.spec, null, 2))
                  setSpecError(null)
                  setFormError(null)
                }}
              >
                撤销编辑
              </Button>
              {publishedVersion !== null && (
                <span className="text-sm text-muted-foreground">
                  已保存 <span className="font-mono">{suiteId} v{publishedVersion}</span>
                </span>
              )}
              <span className="text-xs text-muted-foreground">
                撤销编辑不会创建版本；保存后才会追加不可变版本。
              </span>
            </div>
          </form>
        )}
        {formError && (
          <ErrorAlert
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
