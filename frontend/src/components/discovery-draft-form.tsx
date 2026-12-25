import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useBlocker } from '@tanstack/react-router'
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { DraftSaveStatus } from '@/components/checklist-template'
import { ErrorAlert, LoadingState } from '@/components/feedback'
import { SuiteEditor } from '@/components/suite-editor'
import { SuiteSuggestionPanel } from '@/components/suite-suggestions'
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
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  DraftSaveError,
  applySuiteEditorStateToDiscoveryDraft,
  newDraft,
  normalizeDraft,
  suiteEditorStateFromDiscoveryDraft,
  useServerDraft,
  validateDiscoveryDraft,
  type Binding,
  type DiscoveryDraft,
} from '@/lib/discovery-draft'
import type { Exploration, ExplorationReview } from '@/lib/exploration'
import { newClientId } from '@/lib/ids'
import {
  usePendingPublish,
  type DraftPublishSubmission,
} from '@/lib/pending-publish'
import { isExternal } from '@/lib/regression'
import type { SuiteEditorState } from '@/lib/suite-editor'
import { useSuiteVersion } from '@/lib/use-suite-version'

type SuiteVersionRef = components['schemas']['SuiteVersionRef']

function sampleRowSummary(values: Record<string, boolean | number | string | null>): string {
  return Object.entries(values)
    .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(' · ')
}

export function SuiteSampleRunPicker({
  suiteId,
  version,
  spec,
}: {
  suiteId: string
  version: number
  spec?: components['schemas']['SuiteDefinition']
}) {
  const versionQuery = useSuiteVersion(suiteId, spec ? 0 : version)
  const resolvedSpec = spec ?? versionQuery.data?.spec ?? null
  if (!resolvedSpec) {
    if (versionQuery.isError) {
      return <ErrorAlert>读取单条样例列表失败：{formatApiError(versionQuery.error)}</ErrorAlert>
    }
    return <p className="text-xs text-muted-foreground">正在读取单条样例列表…</p>
  }
  const samples = resolvedSpec.cases.flatMap((testCase) =>
    testCase.rows.map((row) => ({
      caseId: testCase.id,
      caseName: testCase.name,
      rowId: row.id,
      external: isExternal(testCase),
      summary: sampleRowSummary(row.values),
    })),
  )
  const sampleSearch = (caseId: string, rowId: string) => ({
    suiteId,
    suiteVersion: version,
    selectionKind: 'selected' as const,
    caseId,
    rowId,
    repeats: 1,
  })
  return (
    <section className="flex flex-col gap-2" aria-label="测这一条或导入这一条">
      <div>
        <h3 className="text-sm font-medium">测这一条或导入这一条</h3>
        <p className="text-xs text-muted-foreground">
          测试集 <span className="font-mono">{suiteId}</span> · v{version}。选中一条样例进入单条执行或单条导入：
          只计划该样例重复 1 次，属于局部范围，不能代替全量测试。外部来源用例只提供导入；步骤用例可平台执行，也可导入按步骤采集的事实。
          打开链接、刷新或返回都不会自动执行。
        </p>
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>用例</TableHead>
            <TableHead>样例</TableHead>
            <TableHead>输入</TableHead>
            <TableHead className="text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {samples.map((sample) => (
            <TableRow key={`${sample.caseId}/${sample.rowId}`}>
              <TableCell>
                <span className="flex flex-wrap items-center gap-1.5">
                  <span>{sample.caseName}</span>
                  <span className="font-mono text-xs text-muted-foreground">{sample.caseId}</span>
                  <Badge variant="outline">{sample.external ? '外部来源' : '步骤'}</Badge>
                </span>
              </TableCell>
              <TableCell className="font-mono text-xs">{sample.rowId}</TableCell>
              <TableCell className="whitespace-normal text-xs text-muted-foreground">
                {sample.summary || '（无输入）'}
              </TableCell>
              <TableCell className="space-x-2 text-right">
                {!sample.external && (
                  <Button variant="outline" size="xs" asChild>
                    <Link to="/runs" search={sampleSearch(sample.caseId, sample.rowId)}>
                      运行这一条
                    </Link>
                  </Button>
                )}
                <Button variant="outline" size="xs" asChild>
                  <Link to="/runs/import" search={sampleSearch(sample.caseId, sample.rowId)}>
                    导入这一条
                  </Link>
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  )
}

export function DiscoveryDraftForm({
  exploration,
  review,
  onCancel,
  onUnsavedChange,
  flushRef,
}: {
  exploration: Exploration
  review: ExplorationReview
  onCancel: () => void
  onUnsavedChange: (unsaved: boolean) => void
  flushRef?: { current: (() => Promise<unknown>) | null }
}) {
  const queryClient = useQueryClient()
  const [epoch, setEpoch] = useState(0)
  const [ignoredId, setIgnoredId] = useState<string | null>(null)
  const draftsQuery = useQuery({
    queryKey: ['suite-drafts', { source: exploration.id, kind: 'discovery', review: review.id }],
    queryFn: async () =>
      unwrap(
        await api.GET('/api/v1/suite-drafts', {
          params: {
            query: {
              source_exploration_id: exploration.id,
              kind: 'discovery',
              limit: 100,
            },
          },
        }),
      ),
    retry: false,
    gcTime: 0,
  })
  if (draftsQuery.isPending) {
    return (
      <Card id="task-draft" className="scroll-mt-4">
        <CardContent className="py-6">
          <LoadingState label="加载测试集草稿…" />
        </CardContent>
      </Card>
    )
  }
  if (draftsQuery.isError) {
    return (
      <Card id="task-draft" className="scroll-mt-4">
        <CardContent className="py-6">
          <ErrorAlert
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void draftsQuery.refetch()}
              >
                重试
              </Button>
            }
          >
            加载测试集草稿失败：{formatApiError(draftsQuery.error)}
          </ErrorAlert>
        </CardContent>
      </Card>
    )
  }
  const matched =
    (draftsQuery.data?.items ?? [])
      .filter(
        (item): item is components['schemas']['DiscoverySuiteDraft'] =>
          item.kind === 'discovery' &&
          item.published === null &&
          item.id !== ignoredId &&
          item.source?.review_id === review.id &&
          item.source?.exploration_id === exploration.id,
      )
      .sort((left, right) => right.updated_ms - left.updated_ms || right.id.localeCompare(left.id))[0] ??
    null
  return (
    <DiscoveryDraftFormContent
      key={epoch}
      exploration={exploration}
      review={review}
      onCancel={onCancel}
      onUnsavedChange={onUnsavedChange}
      flushRef={flushRef}
      initialDraft={matched}
      onDiscarded={(id) => {
        if (id) setIgnoredId(id)
        setEpoch((value) => value + 1)
        void queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
      }}
    />
  )
}

function DiscoveryDraftFormContent({
  exploration,
  review,
  onCancel,
  onUnsavedChange,
  initialDraft,
  onDiscarded,
  flushRef,
}: {
  exploration: Exploration
  review: ExplorationReview
  onCancel: () => void
  onUnsavedChange: (unsaved: boolean) => void
  initialDraft: components['schemas']['DiscoverySuiteDraft'] | null
  onDiscarded: (draftId: string | null) => void
  flushRef?: { current: (() => Promise<unknown>) | null }
}) {
  const queryClient = useQueryClient()
  const [draft, setDraft] = useState<DiscoveryDraft>(() =>
    initialDraft
      ? normalizeDraft(initialDraft.content as Partial<DiscoveryDraft>)
      : newDraft(exploration),
  )
  const [baseVersion, setBaseVersion] = useState(initialDraft?.base_version ?? 0)
  const skipBaseResolveRef = useRef(initialDraft !== null)
  const [showErrors, setShowErrors] = useState(false)
  const { suiteId, binding } = draft
  const suitesQuery = useQuery({
    queryKey: ['suites'],
    queryFn: async () =>
      unwrap(await api.GET('/api/v1/suites', { params: { query: { limit: 100 } } })),
  })
  const existingSuites = suitesQuery.data?.items ?? []
  const selectedExistingSuite = existingSuites.find((item) => item.id === suiteId) ?? null
  const [discardOpen, setDiscardOpen] = useState(false)
  const [checkingVersion, setCheckingVersion] = useState(false)
  const [checkingBase, setCheckingBase] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [versionConflict, setVersionConflict] = useState(false)
  const [published, setPublished] = useState<{ id: string; version: number } | null>(null)
  const pendingDraftPublish = usePendingPublish<DraftPublishSubmission>()
  const serverDraft = useServerDraft<DiscoveryDraft>(
    'discovery',
    {
      target_suite_id: draft.suiteId.trim(),
      base_version: baseVersion,
      source: { exploration_id: exploration.id, review_id: review.id },
      content: draft,
    },
    initialDraft,
  )
  const blocked = serverDraft.saveError !== null || serverDraft.conflict
  const editorState = useMemo(
    () => suiteEditorStateFromDiscoveryDraft(draft),
    [draft],
  )
  const issues = useMemo(() => validateDiscoveryDraft(draft), [draft])

  useEffect(() => {
    onUnsavedChange(blocked)
  }, [blocked, onUnsavedChange])

  useEffect(() => {
    if (!flushRef) return
    flushRef.current = () => serverDraft.flush()
    return () => {
      flushRef.current = null
    }
  }, [flushRef, serverDraft.flush])

  const blocker = useBlocker({
    disabled: !blocked || published !== null,
    shouldBlockFn: () => true,
    withResolver: true,
  })

  useEffect(() => {
    if (window.location.hash === '#task-draft') {
      document.getElementById('task-draft')?.scrollIntoView()
    }
  }, [])

  useEffect(() => {
    const trimmed = draft.suiteId.trim()
    if (skipBaseResolveRef.current) {
      skipBaseResolveRef.current = false
      return
    }
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(trimmed)) {
      setBaseVersion(0)
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const result = await api.GET('/api/v1/suites/{suite_id}', {
          params: { path: { suite_id: trimmed } },
        })
        if (cancelled) return
        if (result.response.ok && result.data) setBaseVersion(result.data.latest_version)
        else setBaseVersion(0)
      } catch {
        if (!cancelled) setBaseVersion(0)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [draft.suiteId])

  function edit(patch: Partial<DiscoveryDraft>) {
    setDraft((prev) => ({ ...prev, ...patch }))
    setFormError(null)
    if (patch.suiteId !== undefined) setVersionConflict(false)
  }

  function changeBinding(value: Binding) {
    if (value !== 'steps' && value !== 'external_sources') return
    setDraft((prev) => ({
      ...prev,
      binding: value,
      ...(value === 'steps' && prev.steps.length === 0
        ? { steps: newDraft(exploration).steps }
        : {}),
    }))
    setFormError(null)
  }

  function handleEditorChange(next: SuiteEditorState) {
    setDraft((prev) => applySuiteEditorStateToDiscoveryDraft(prev, next))
    setFormError(null)
  }

  async function previewDraft(input: {
    caseId: string
    rowId: string
    observation: components['schemas']['PreviewObservation']
  }) {
    const saved = await serverDraft.flush()
    return await unwrap(
      await api.POST('/api/v1/suite-drafts/{draft_id}/preview', {
        params: { path: { draft_id: saved.draftId } },
        body: {
          expected_revision: saved.revision,
          case_id: input.caseId,
          row_id: input.rowId,
          observation: input.observation,
        },
      }),
    )
  }

  async function recheckBaseVersion() {
    const trimmed = draft.suiteId.trim()
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(trimmed)) {
      setFormError('请先填写有效的测试集 ID，再重新核对基准测试集版本。')
      return
    }
    setCheckingBase(true)
    setFormError(null)
    try {
      const suite = await unwrap(
        await api.GET('/api/v1/suites/{suite_id}', {
          params: { path: { suite_id: trimmed } },
        }),
      )
      setBaseVersion(suite.latest_version)
      setVersionConflict(false)
    } catch (error) {
      if (isApiError(error) && error.status === 404) {
        setBaseVersion(0)
        setVersionConflict(false)
      } else {
        setFormError(`重新核对基准测试集版本失败：${formatApiError(error)}`)
      }
    } finally {
      setCheckingBase(false)
    }
  }

  async function discardDraft() {
    const draftId = serverDraft.draftId
    try {
      await serverDraft.discard()
      setFormError(null)
      setShowErrors(false)
      pendingDraftPublish.clear()
      onUnsavedChange(false)
      onDiscarded(draftId)
    } catch (error) {
      setFormError(formatApiError(error))
    }
  }

  const publishVersion = useMutation({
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
    }): Promise<SuiteVersionRef> =>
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
      onUnsavedChange(false)
      setPublished(ref)
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
      await queryClient.invalidateQueries({ queryKey: ['suites', ref.id] })
      await queryClient.invalidateQueries({ queryKey: ['explorations'] })
      await queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
    },
    onError: (error) => {
      if (isApiError(error) && error.code === 'REVISION_CONFLICT') {
        pendingDraftPublish.clear()
        serverDraft.markConflict()
        setFormError('测试集草稿已被更新，本次未创建版本。请重新核对并保留当前输入。')
        return
      }
      if (isApiError(error) && error.code === 'VERSION_CONFLICT') {
        pendingDraftPublish.clear()
        setFormError(null)
        setVersionConflict(true)
        void queryClient.invalidateQueries({ queryKey: ['suites', draft.suiteId.trim()] })
        return
      }
      setFormError(formatApiError(error))
    },
  })

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    setShowErrors(true)
    if (issues.length > 0) {
      if (!binding) {
        document.getElementById('draft-binding-steps')?.scrollIntoView({ block: 'center' })
        document.getElementById('draft-binding-steps')?.focus()
      } else {
        document.getElementById('task-draft')?.scrollIntoView({ block: 'start' })
      }
      return
    }
    const trimmedSuiteId = draft.suiteId.trim()
    setCheckingVersion(true)
    try {
      const saved = await serverDraft.flush()
      const fingerprint = JSON.stringify({
        suiteId: trimmedSuiteId,
        content: draft,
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
      publishVersion.mutate({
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
      setCheckingVersion(false)
    }
  }

  const publishing = checkingVersion || publishVersion.isPending
  const hasSafeActions = (exploration.safe_actions ?? []).length > 0
  const readSteps =
    binding === 'steps'
      ? draft.steps.filter((step) => step.action === 'read')
      : []
  const missingSetup = Array.from(
    new Set(
      issues
        .filter(
          (issue) =>
            issue.path.startsWith('cases.0.steps') ||
            issue.path.startsWith('cases.0.checks') ||
            issue.path.startsWith('cases.0.rows') ||
            issue.path.startsWith('cases.0.columns') ||
            issue.path.startsWith('cases.0.sources'),
        )
        .map((issue) => issue.message),
    ),
  )

  if (published) {
    const externalPublished = binding === 'external_sources'
    return (
      <Card>
        <CardHeader>
          <CardTitle>测试集版本已发布</CardTitle>
          <CardDescription>
            版本来源已记录为探索 {exploration.id} 的确认复核 {review.id}。
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-3">
          {formError && <ErrorAlert>{formError}</ErrorAlert>}
          <Alert>
            <AlertTitle className="flex flex-wrap items-center gap-2">
              已发布 <span className="font-mono">{published.id}</span>
              <Badge variant="success">v{published.version}</Badge>
            </AlertTitle>
            <AlertDescription>
              {externalPublished
                ? '发布不会自动开始测试或批准发布检查。下一步请为此版本选择被测对象和被测版本，通过导入评测提交外部观测记录。'
                : '发布不会自动开始测试或批准发布检查。下一步请选择被测对象、被测版本并确认访问入口后从工作台开始测试。'}
            </AlertDescription>
          </Alert>
          <div className="flex flex-wrap gap-2">
            <Button asChild>
              <Link to="/suites/$suiteId" params={{ suiteId: published.id }}>
                查看测试集版本与来源
              </Link>
            </Button>
            {externalPublished ? (
              <Button variant="outline" asChild>
                <Link
                  to="/runs/import"
                  search={{ suiteId: published.id, suiteVersion: published.version }}
                >
                  前往导入评测
                </Link>
              </Button>
            ) : (
              <Button variant="outline" asChild>
                <Link
                  to="/runs"
                  search={{ suiteId: published.id, suiteVersion: published.version }}
                >
                  开始测试
                </Link>
              </Button>
            )}
          </div>
          <SuiteSampleRunPicker
            suiteId={published.id}
            version={published.version}
          />
        </CardContent>
      </Card>
    )
  }

  return (
    <Card id="task-draft" className="scroll-mt-4">
      <CardHeader>
        <CardTitle>测试集草稿</CardTitle>
        <CardDescription>
          草稿自动保存到服务端，离开页面或刷新后可继续编辑。确认输入、证据和检查项后再发布，已发布版本不可修改。
        </CardDescription>
        <DraftSaveStatus draft={serverDraft} />
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} inert={publishing} className="flex flex-col gap-6">
          {(exploration.report?.replay_gaps ?? []).length > 0 && (
            <Alert className="border-warning/30">
              <AlertTitle className="text-warning">人工介入造成复现缺口</AlertTitle>
              <AlertDescription>
                <ul className="flex list-disc flex-col gap-1 pl-4 text-xs">
                  {(exploration.report?.replay_gaps ?? []).map((gap) => (
                    <li key={gap.step}>{gap.reason}</li>
                  ))}
                </ul>
                <p className="mt-2 text-xs">
                  请补充人工操作对应的步骤，或只保留可独立回放的片段后再发布。
                </p>
              </AlertDescription>
            </Alert>
          )}
          {!hasSafeActions && (
            <Alert className="border-warning/30">
              <AlertTitle className="text-warning">未取得可回放操作</AlertTitle>
              <AlertDescription>
                本次确认的探索没有可回放的浏览器动作。可改用外部事实来源补充证据，或返回探索记录补充可回放步骤后重新确认。
              </AlertDescription>
            </Alert>
          )}
          <Field>
            <FieldLabel htmlFor="draft-suite-target">目标测试集</FieldLabel>
            <NativeSelect
              id="draft-suite-target"
              className="w-full"
              value={selectedExistingSuite?.id ?? ''}
              onChange={(event) => {
                const value = event.target.value
                setVersionConflict(false)
                edit({ suiteId: value || newClientId('suite') })
              }}
            >
              <NativeSelectOption value="">新建测试集（自动生成编号）</NativeSelectOption>
              {existingSuites.map((item) => (
                <NativeSelectOption key={item.id} value={item.id}>
                  {item.name}（{item.id}）
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <FieldDescription>
              默认新建测试集；也可选择已有测试集追加新版本。发布后使用返回的测试集编号。
            </FieldDescription>
          </Field>

          <Field data-invalid={showErrors && !binding ? true : undefined}>
            <FieldLabel>受信任执行绑定（必选）</FieldLabel>
            <ToggleGroup
              type="single"
              variant="outline"
              value={binding}
              onValueChange={(value) => changeBinding(value as Binding)}
              aria-label="受信任执行绑定"
            >
              <ToggleGroupItem value="steps" id="draft-binding-steps">
                浏览器步骤回放（步骤）
              </ToggleGroupItem>
              <ToggleGroupItem value="external_sources" id="draft-binding">
                外部事实来源（项目脚本 / CI 导入）
              </ToggleGroupItem>
            </ToggleGroup>
            <FieldDescription>
              {binding === 'steps'
                ? '只回放经人工确认的站内打开、点击、读取、填写、按键、选择、勾选、悬停和等待操作，不记录或回放登录动作，也不执行模型输出。'
                : '首版发现草稿只绑定由项目侧可信执行器采集并导入的事实来源；模型输出不会变成脚本。'}
            </FieldDescription>
            <FieldError>{showErrors && !binding ? '请选择受信任执行绑定' : undefined}</FieldError>
          </Field>

          <p className="text-xs text-muted-foreground">
            访问入口 <span className="font-mono">{exploration.url}</span> · 来源探索{' '}
            <span className="font-mono">{exploration.id}</span> · 确认复核{' '}
            <span className="font-mono">{review.id}</span>
          </p>

          {binding === 'steps' && readSteps.length > 0 && (
            <section className="flex flex-col gap-2 rounded-lg border p-3">
              <div>
                <h3 className="text-sm font-medium">读取到的实际文字（仅供参考）</h3>
                <p className="text-xs text-muted-foreground">
                  观察到的文字不会自动成为预期，请在下方独立预期中确认期望值。
                </p>
              </div>
              <ul className="flex flex-col gap-1 text-xs">
                {readSteps.map((step, index) => (
                  <li key={step.id} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-muted-foreground">
                      {step.id || `read-${index + 1}`}
                    </span>
                    <span className="font-mono" data-testid={`observed-${index}`}>
                      {step.observedText || '（未观察到文字）'}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {missingSetup.length > 0 && (
            <Alert>
              <AlertTitle>缺少的配置</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-5">
                  {missingSetup.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          <SuiteEditor
            state={editorState}
            onChange={handleEditorChange}
            issues={issues}
            showErrors={showErrors}
            idPrefix="discovery"
            discoveryMode
            preview={{ preview: previewDraft }}
          />

          <SuiteSuggestionPanel
            suiteState={editorState}
            revision={serverDraft.revision}
            flushDraft={serverDraft.flush}
            onAdopt={handleEditorChange}
            showCandidates={false}
            discoveryMode
          />

          {showErrors && issues.length > 0 && (
            <Alert variant="destructive">
              <AlertTitle>还不能发布，请先修正 {issues.length} 项</AlertTitle>
              <AlertDescription>
                <ul className="list-disc pl-5 text-xs">
                  {issues.slice(0, 10).map((issue, index) => (
                    <li key={`${issue.path}-${index}`}>{issue.message}</li>
                  ))}
                </ul>
              </AlertDescription>
            </Alert>
          )}

          {versionConflict && (
            <ErrorAlert
              action={
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={checkingBase}
                  onClick={() => void recheckBaseVersion()}
                >
                  {checkingBase ? '核对中…' : '重新核对基准测试集版本'}
                </Button>
              }
            >
              测试集版本已被更新，本次未创建版本。请重新核对基准测试集版本后重新提交；当前输入已保留。
            </ErrorAlert>
          )}
          {formError && <ErrorAlert>{formError}</ErrorAlert>}
          <div className="flex flex-col gap-1">
            <p className="text-xs text-muted-foreground">当前基准测试集版本：v{baseVersion}</p>
            <p className="text-xs text-muted-foreground">
              重新核对会读取测试集最新版本并更新草稿基准，不会修改当前输入。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" id="draft-submit" disabled={publishing}>
              {publishing && <Spinner data-icon="inline-start" />}
              {publishing ? '发布中…' : '发布测试集版本'}
            </Button>
            {!versionConflict && (
              <Button
                type="button"
                variant="outline"
                disabled={publishing || checkingBase}
                onClick={() => void recheckBaseVersion()}
              >
                {checkingBase && <Spinner data-icon="inline-start" />}
                {checkingBase ? '核对中…' : '重新核对基准测试集版本'}
              </Button>
            )}
            <Button type="button" variant="outline" onClick={onCancel} disabled={blocked}>
              收起草稿
            </Button>
            {(serverDraft.draftId !== null || blocked || serverDraft.dirty) && (
              <Button type="button" variant="ghost" onClick={() => setDiscardOpen(true)}>
                放弃修改
              </Button>
            )}
          </div>
        </form>
        <AlertDialog
          open={discardOpen || blocker.status === 'blocked'}
          onOpenChange={(open) => {
            if (open) return
            setDiscardOpen(false)
            blocker.reset?.()
          }}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>放弃草稿修改？</AlertDialogTitle>
              <AlertDialogDescription>
                {blocker.status === 'blocked'
                  ? '草稿尚未保存，离开会丢失本次修改。'
                  : '将放弃当前复核的服务端草稿并恢复初始内容。此操作不会创建测试集版本。'}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>继续编辑</AlertDialogCancel>
              <AlertDialogAction
                onClick={blocker.proceed ?? (() => void discardDraft())}
              >
                {blocker.status === 'blocked' ? '放弃并离开' : '确认放弃'}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </CardContent>
    </Card>
  )
}
