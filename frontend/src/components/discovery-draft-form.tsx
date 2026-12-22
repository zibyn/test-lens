import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link, useBlocker } from '@tanstack/react-router'
import { PlusIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import { api, formatApiError, isApiError, unwrap } from '@/api/client'
import type { components } from '@/api/schema'
import { ErrorAlert, LoadingState } from '@/components/feedback'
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
import { Checkbox } from '@/components/ui/checkbox'
import { Field, FieldDescription, FieldError, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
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
import { Textarea } from '@/components/ui/textarea'
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/toggle-group'
import {
  FACT_TYPES,
  DraftSaveError,
  newCheck,
  newDraft,
  useServerDraft,
  type CheckDraft,
  type DiscoveryDraft,
  type ExpectedMode,
  type InputFieldDraft,
  type RowDraft,
  type ValueType,
} from '@/lib/discovery-draft'
import {
  FACT_ID_PATTERN,
  ID_PATTERN,
  newIdempotencyKey,
  type Exploration,
  type ExplorationReview,
  type FactType,
  type SourceDraft,
  type SuiteDefinition,
} from '@/lib/exploration'
import { formatMs } from '@/lib/format'

type SuiteVersionRef = components['schemas']['SuiteVersionRef']

function parseLiteral(type: ValueType, raw: string): { ok: true; value: string | number | boolean } | { ok: false; message: string } {
  if (type === 'text') {
    return { ok: true, value: raw }
  }
  if (type === 'bool') {
    if (raw === 'true' || raw === 'false') return { ok: true, value: raw === 'true' }
    return { ok: false, message: '布尔值只能是 true 或 false' }
  }
  if (!/^-?\d+$/.test(raw.trim())) {
    return { ok: false, message: '整数输入必须是整数' }
  }
  const parsed = Number(raw.trim())
  if (!Number.isSafeInteger(parsed)) {
    return { ok: false, message: '整数超出安全范围' }
  }
  return { ok: true, value: parsed }
}

function optionalClientError(suiteId: string): string | null {
  if (!suiteId.trim()) return '请填写测试集 ID'
  if (!ID_PATTERN.test(suiteId.trim())) {
    return '测试集 ID 需以字母开头，仅包含字母、数字、下划线或短横线'
  }
  return null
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
    queryKey: ['suite-drafts', { source: exploration.id, kind: 'discovery' }],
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
          <LoadingState label="加载任务草稿…" />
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
            加载任务草稿失败：{formatApiError(draftsQuery.error)}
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
          item.source?.review_id === review.id,
      )
      .sort((left, right) => right.updated_ms - left.updated_ms || right.id.localeCompare(left.id))[0] ??
    null
  return (
    <DiscoveryDraftFormContent
      key={`${matched?.id ?? 'new'}-${epoch}`}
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
  const [draft, setDraft] = useState<DiscoveryDraft>(
    () => (initialDraft ? (initialDraft.content as DiscoveryDraft) : newDraft(exploration)),
  )
  const [baseVersion, setBaseVersion] = useState(initialDraft?.base_version ?? 0)
  const skipBaseResolveRef = useRef(initialDraft !== null)
  const { suiteId, name, goal, caseId, caseName, binding, rows, sources, checks } = draft
  const [discardOpen, setDiscardOpen] = useState(false)
  const [checkingVersion, setCheckingVersion] = useState(false)
  const [checkingBase, setCheckingBase] = useState(false)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  const [formError, setFormError] = useState<string | null>(null)
  const [versionConflict, setVersionConflict] = useState(false)
  const [published, setPublished] = useState<{ id: string; version: number } | null>(null)
  const pendingPublishRef = useRef<{
    fingerprint: string
    draftId: string
    expectedRevision: number
    expectedVersion: number
    key: string
  } | null>(null)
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
    if (!ID_PATTERN.test(trimmed)) {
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

  async function recheckBaseVersion() {
    const trimmed = draft.suiteId.trim()
    if (!ID_PATTERN.test(trimmed)) {
      setFormError('请先填写有效的测试集 ID，再重新核对基准版本。')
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
        setFormError(`重新核对基准版本失败：${formatApiError(error)}`)
      }
    } finally {
      setCheckingBase(false)
    }
  }

  function setRows(update: (rows: RowDraft[]) => RowDraft[]) {
    edit({ rows: update(rows) })
  }

  function setSources(update: (sources: SourceDraft[]) => SourceDraft[]) {
    edit({ sources: update(sources) })
  }

  function setChecks(update: (checks: CheckDraft[]) => CheckDraft[]) {
    edit({ checks: update(checks) })
  }

  async function discardDraft() {
    const draftId = serverDraft.draftId
    try {
      await serverDraft.discard()
      setFieldErrors({})
      setFormError(null)
      pendingPublishRef.current = null
      onUnsavedChange(false)
      onDiscarded(draftId)
    } catch (error) {
      setFormError(formatApiError(error))
    }
  }

  const factOptions = sources.flatMap((source) =>
    source.fields
      .filter((field) => FACT_ID_PATTERN.test(source.name) && FACT_ID_PATTERN.test(field.name))
      .map((field) => ({
        value: `facts.${source.name}.${field.name}`,
        label: `${source.name}.${field.name}`,
      })),
  )
  const rowKeys = Array.from(
    new Set(rows.flatMap((row) => row.fields.map((field) => field.key.trim()).filter(Boolean))),
  )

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
      pendingPublishRef.current = null
      onUnsavedChange(false)
      setPublished(ref)
      await queryClient.invalidateQueries({ queryKey: ['suites'] })
      await queryClient.invalidateQueries({ queryKey: ['suites', ref.id] })
      await queryClient.invalidateQueries({ queryKey: ['explorations'] })
      await queryClient.invalidateQueries({ queryKey: ['suite-drafts'] })
    },
    onError: (error) => {
      if (isApiError(error) && error.code === 'REVISION_CONFLICT') {
        pendingPublishRef.current = null
        serverDraft.markConflict()
        setFormError('任务草稿已被更新，本次未创建版本。请重新核对并保留当前输入。')
        return
      }
      if (isApiError(error) && error.code === 'VERSION_CONFLICT') {
        pendingPublishRef.current = null
        setFormError(null)
        setVersionConflict(true)
        void queryClient.invalidateQueries({ queryKey: ['suites', draft.suiteId.trim()] })
        return
      }
      setFormError(formatApiError(error))
    },
  })

  function updateRow(index: number, patch: Partial<RowDraft>) {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  function updateRowField(rowIndex: number, fieldIndex: number, patch: Partial<InputFieldDraft>) {
    setRows((prev) =>
      prev.map((row, i) =>
        i === rowIndex
          ? {
              ...row,
              fields: row.fields.map((field, fi) =>
                fi === fieldIndex ? { ...field, ...patch } : field,
              ),
            }
          : row,
      ),
    )
  }

  function updateSource(index: number, patch: Partial<SourceDraft>) {
    setSources((prev) => prev.map((source, i) => (i === index ? { ...source, ...patch } : source)))
  }

  function updateSourceField(
    sourceIndex: number,
    fieldIndex: number,
    patch: Partial<SourceDraft['fields'][number]>,
  ) {
    setSources((prev) =>
      prev.map((source, i) =>
        i === sourceIndex
          ? {
              ...source,
              fields: source.fields.map((field, fi) =>
                fi === fieldIndex ? { ...field, ...patch } : field,
              ),
            }
          : source,
      ),
    )
  }

  function updateCheck(index: number, patch: Partial<CheckDraft>) {
    setChecks((prev) => prev.map((check, i) => (i === index ? { ...check, ...patch } : check)))
  }

  function buildSpec(): { spec: SuiteDefinition | null; errors: Record<string, string> } {
    const errors: Record<string, string> = {}
    const trimmedSuiteId = suiteId.trim()
    const suiteError = optionalClientError(trimmedSuiteId)
    if (suiteError) errors.suiteId = suiteError
    if (!name.trim()) errors.name = '请填写任务名称'
    if (!goal.trim()) errors.goal = '请填写任务目标'
    if (!caseId.trim()) errors.caseId = '请填写用例 ID'
    else if (!ID_PATTERN.test(caseId.trim())) errors.caseId = '用例 ID 格式无效'
    if (!caseName.trim()) errors.caseName = '请填写用例名称'
    if (!binding) errors.binding = '请选择受信任执行绑定'

    if (rows.length === 0) errors.rows = '至少需要一行输入'
    const builtRows: components['schemas']['Row'][] = []
    const seenRowIds = new Set<string>()
    rows.forEach((row, rowIndex) => {
      const rowId = row.id.trim()
      if (!ID_PATTERN.test(rowId)) {
        errors.rows = `第 ${rowIndex + 1} 行 ID 无效`
      } else if (seenRowIds.has(rowId)) {
        errors.rows = `重复的行 ID：${rowId}`
      }
      seenRowIds.add(rowId)
      if (row.fields.length === 0) {
        errors.rows = `第 ${rowIndex + 1} 行至少填写一个输入字段`
      }
      const values: Record<string, string | number | boolean> = {}
      for (const field of row.fields) {
        const key = field.key.trim()
        if (!FACT_ID_PATTERN.test(key)) {
          errors.rows = `第 ${rowIndex + 1} 行包含无效输入字段名`
          continue
        }
        if (key in values) {
          errors.rows = `第 ${rowIndex + 1} 行包含重复输入字段 ${key}`
          continue
        }
        const parsed = parseLiteral(field.type, field.value)
        if (!parsed.ok) {
          errors.rows = `第 ${rowIndex + 1} 行字段 ${key}：${parsed.message}`
          continue
        }
        values[key] = parsed.value
      }
      builtRows.push({ id: rowId, values })
    })

    if (sources.length === 0) errors.sources = '至少声明一个外部事实来源'
    const builtSources: Record<string, Record<string, string>> = {}
    sources.forEach((source, sourceIndex) => {
      const sourceName = source.name.trim()
      if (!FACT_ID_PATTERN.test(sourceName)) {
        errors.sources = `第 ${sourceIndex + 1} 个来源名无效`
      } else if (sourceName in builtSources) {
        errors.sources = `重复的来源名：${sourceName}`
      }
      if (source.fields.length === 0) {
        errors.sources = `来源 ${sourceName || sourceIndex + 1} 至少声明一个字段`
      }
      const fields: Record<string, string> = {}
      for (const field of source.fields) {
        const fieldName = field.name.trim()
        if (!FACT_ID_PATTERN.test(fieldName)) {
          errors.sources = `来源 ${sourceName || sourceIndex + 1} 存在无效字段名`
          continue
        }
        if (fieldName in fields) {
          errors.sources = `来源 ${sourceName || sourceIndex + 1} 包含重复字段 ${fieldName}`
          continue
        }
        fields[fieldName] = field.type
      }
      builtSources[sourceName] = fields
    })

    const availableFacts = new Set(factOptions.map((option) => option.value))
    if (checks.length === 0) errors.checks = '至少需要一项验收条件'
    const builtChecks: components['schemas']['ValueCheck'][] = []
    const seenCheckIds = new Set<string>()
    checks.forEach((check, index) => {
      const checkId = check.id.trim()
      if (!ID_PATTERN.test(checkId) || checkId.startsWith('sys_')) {
        errors.checks = `第 ${index + 1} 项验收条件 ID 无效（不能以 sys_ 开头）`
      } else if (seenCheckIds.has(checkId)) {
        errors.checks = `重复的验收条件 ID：${checkId}`
      }
      seenCheckIds.add(checkId)
      if (!availableFacts.has(check.actual)) {
        errors.checks = `第 ${index + 1} 项验收条件需选择已声明的事实字段`
      }
      let expected: components['schemas']['VarRef'] | string | number | boolean | null
      if (check.expectedMode === 'row') {
        const key = check.expectedRowKey.trim()
        if (!key || !rowKeys.includes(key)) {
          errors.checks = `第 ${index + 1} 项验收条件需选择输入列`
          expected = null
        } else {
          expected = { $: `row.${key}` }
        }
      } else {
        const parsed = parseLiteral(check.expectedType, check.expectedLiteral)
        if (!parsed.ok) {
          errors.checks = `第 ${index + 1} 项验收条件预期值：${parsed.message}`
          expected = null
        } else if ((check.op === 'gte' || check.op === 'lte') && typeof parsed.value !== 'number') {
          errors.checks = `第 ${index + 1} 项验收条件使用 ${check.op} 时预期应为整数`
          expected = null
        } else {
          expected = parsed.value
        }
      }
      builtChecks.push({
        id: checkId,
        actual: check.actual,
        op: check.op,
        expected,
        block: check.block,
      })
    })

    if (!binding || Object.keys(errors).length > 0) {
      return { spec: null, errors }
    }
    return {
      spec: {
        name: name.trim(),
        goal: goal.trim(),
        execution_binding: binding,
        cases: [
          {
            id: caseId.trim(),
            name: caseName.trim(),
            rows: builtRows,
            sources: builtSources,
            checks: builtChecks,
          },
        ],
      },
      errors,
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setFormError(null)
    const { spec, errors } = buildSpec()
    setFieldErrors(errors)
    if (!spec) {
      const firstField = ['suiteId', 'name', 'goal', 'binding', 'caseId', 'caseName'].find(
        (field) => errors[field],
      )
      if (firstField) {
        document.getElementById(`draft-${firstField}`)?.focus()
      } else {
        document.getElementById('draft-submit')?.focus()
      }
      return
    }
    const trimmedSuiteId = suiteId.trim()
    setCheckingVersion(true)
    try {
      const saved = await serverDraft.flush()
      const fingerprint = JSON.stringify({
        suiteId: trimmedSuiteId,
        spec,
        draftId: saved.draftId,
        revision: saved.revision,
        baseVersion: saved.baseVersion,
      })
      const pending = pendingPublishRef.current
      const submission =
        pending !== null && pending.fingerprint === fingerprint
          ? pending
          : {
              fingerprint,
              draftId: saved.draftId,
              expectedRevision: saved.revision,
              expectedVersion: saved.baseVersion,
              key: newIdempotencyKey(),
            }
      pendingPublishRef.current = submission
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

  if (published) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>任务版本已发布</CardTitle>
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
              发布不会自动运行或批准发布门禁。请为此版本选择被测系统和构建，导出回归请求后在项目内执行。
            </AlertDescription>
          </Alert>
          <div className="flex flex-wrap gap-2">
            <Button asChild>
              <Link to="/suites/$suiteId" params={{ suiteId: published.id }}>
                查看任务版本与来源
              </Link>
            </Button>
            <Button variant="outline" asChild>
              <Link
                to="/runs"
                search={{ suiteId: published.id, suiteVersion: published.version }}
              >
                运行回归
              </Link>
            </Button>
          </div>
        </CardContent>
      </Card>
    )
  }

  return (
    <Card id="task-draft" className="scroll-mt-4">
      <CardHeader>
        <CardTitle>任务草稿</CardTitle>
        <CardDescription>
          草稿自动保存到服务端，离开页面或刷新后可继续编辑。确认输入、证据和验收条件后再发布，已发布版本不可修改。
        </CardDescription>
        {serverDraft.savedAt !== null && !serverDraft.dirty && !serverDraft.saving && !blocked && (
          <p className="text-xs text-muted-foreground">
            草稿已保存 · {formatMs(serverDraft.savedAt)}
          </p>
        )}
        {(serverDraft.saving || serverDraft.dirty) && !blocked && (
          <p className="text-xs text-muted-foreground">
            {serverDraft.saving ? '正在保存草稿…' : '有未保存修改，正在保存…'}
          </p>
        )}
        {serverDraft.conflict && (
          <ErrorAlert
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void serverDraft.resolveConflictKeepMine()}
              >
                重新核对并保留当前输入
              </Button>
            }
          >
            草稿已在其他会话更新，请重新核对；当前输入已保留。
          </ErrorAlert>
        )}
        {serverDraft.saveError && (
          <ErrorAlert
            action={
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void serverDraft.retrySave()}
              >
                重试保存
              </Button>
            }
          >
            草稿保存失败：{serverDraft.saveError}
          </ErrorAlert>
        )}
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} inert={publishing} className="flex flex-col gap-6">
          <FieldGroup className="grid gap-4 sm:grid-cols-2">
            <Field data-invalid={fieldErrors.suiteId ? true : undefined}>
              <FieldLabel htmlFor="draft-suiteId">测试集 ID</FieldLabel>
              <Input
                id="draft-suiteId"
                value={suiteId}
                aria-invalid={fieldErrors.suiteId ? true : undefined}
                onChange={(event) => {
                  edit({ suiteId: event.target.value })
                  setFieldErrors((prev) => ({ ...prev, suiteId: '' }))
                }}
              />
              <FieldDescription>已存在时追加新版本，不存在时创建测试集。</FieldDescription>
              <FieldError>{fieldErrors.suiteId}</FieldError>
            </Field>
            <Field data-invalid={fieldErrors.name ? true : undefined}>
              <FieldLabel htmlFor="draft-name">任务名称</FieldLabel>
              <Input
                id="draft-name"
                value={name}
                aria-invalid={fieldErrors.name ? true : undefined}
                onChange={(event) => {
                  edit({ name: event.target.value })
                  setFieldErrors((prev) => ({ ...prev, name: '' }))
                }}
              />
              <FieldError>{fieldErrors.name}</FieldError>
            </Field>
            <Field className="sm:col-span-2" data-invalid={fieldErrors.goal ? true : undefined}>
              <FieldLabel htmlFor="draft-goal">任务目标</FieldLabel>
              <Textarea
                id="draft-goal"
                value={goal}
                aria-invalid={fieldErrors.goal ? true : undefined}
                onChange={(event) => {
                  edit({ goal: event.target.value })
                  setFieldErrors((prev) => ({ ...prev, goal: '' }))
                }}
              />
              <FieldError>{fieldErrors.goal}</FieldError>
            </Field>
            <Field data-invalid={fieldErrors.caseId ? true : undefined}>
              <FieldLabel htmlFor="draft-caseId">用例 ID</FieldLabel>
              <Input
                id="draft-caseId"
                value={caseId}
                aria-invalid={fieldErrors.caseId ? true : undefined}
                onChange={(event) => {
                  edit({ caseId: event.target.value })
                  setFieldErrors((prev) => ({ ...prev, caseId: '' }))
                }}
              />
              <FieldError>{fieldErrors.caseId}</FieldError>
            </Field>
            <Field data-invalid={fieldErrors.caseName ? true : undefined}>
              <FieldLabel htmlFor="draft-caseName">用例名称</FieldLabel>
              <Input
                id="draft-caseName"
                value={caseName}
                aria-invalid={fieldErrors.caseName ? true : undefined}
                onChange={(event) => {
                  edit({ caseName: event.target.value })
                  setFieldErrors((prev) => ({ ...prev, caseName: '' }))
                }}
              />
              <FieldError>{fieldErrors.caseName}</FieldError>
            </Field>
          </FieldGroup>

          <Field data-invalid={fieldErrors.binding ? true : undefined}>
            <FieldLabel>受信任执行绑定（必选）</FieldLabel>
            <ToggleGroup
              type="single"
              variant="outline"
              value={binding}
              onValueChange={(value) => {
                if (value === 'external_sources') {
                  edit({ binding: value })
                  setFieldErrors((prev) => ({ ...prev, binding: '' }))
                }
              }}
              aria-label="受信任执行绑定"
            >
              <ToggleGroupItem value="external_sources" id="draft-binding">
                外部事实来源（项目脚本 / CI 导入）
              </ToggleGroupItem>
            </ToggleGroup>
            <FieldDescription>
              首版发现草稿只绑定由项目侧可信执行器采集并导入的事实来源；模型输出不会变成脚本。
            </FieldDescription>
            <FieldError>{fieldErrors.binding}</FieldError>
          </Field>

          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">输入行</h3>
                <p className="text-xs text-muted-foreground">每行对应一次试验的业务输入。</p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setRows((prev) => [
                    ...prev,
                    { id: `row-${prev.length + 1}`, fields: [{ key: '', type: 'text', value: '' }] },
                  ])
                }
              >
                <PlusIcon />
                添加输入行
              </Button>
            </div>
            {fieldErrors.rows && <FieldError>{fieldErrors.rows}</FieldError>}
            {rows.map((row, rowIndex) => (
              <div key={rowIndex} className="flex flex-col gap-3 rounded-lg border p-3">
                <div className="flex flex-wrap items-end gap-3">
                  <Field className="min-w-40 flex-1">
                    <FieldLabel htmlFor={`draft-row-${rowIndex}-id`}>行 ID</FieldLabel>
                    <Input
                      id={`draft-row-${rowIndex}-id`}
                      value={row.id}
                      onChange={(event) => updateRow(rowIndex, { id: event.target.value })}
                    />
                  </Field>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`移除输入行 ${rowIndex + 1}`}
                    disabled={rows.length <= 1}
                    onClick={() => setRows((prev) => prev.filter((_, i) => i !== rowIndex))}
                  >
                    <Trash2Icon />
                    移除行
                  </Button>
                </div>
                {row.fields.map((field, fieldIndex) => (
                  <div key={fieldIndex} className="flex flex-wrap items-end gap-2">
                    <Field className="min-w-32 flex-1">
                      <FieldLabel htmlFor={`draft-row-${rowIndex}-key-${fieldIndex}`}>
                        字段名
                      </FieldLabel>
                      <Input
                        id={`draft-row-${rowIndex}-key-${fieldIndex}`}
                        value={field.key}
                        placeholder="例如 build_id"
                        onChange={(event) =>
                          updateRowField(rowIndex, fieldIndex, { key: event.target.value })
                        }
                      />
                    </Field>
                    <Field className="w-28">
                      <FieldLabel htmlFor={`draft-row-${rowIndex}-type-${fieldIndex}`}>
                        类型
                      </FieldLabel>
                      <NativeSelect
                        id={`draft-row-${rowIndex}-type-${fieldIndex}`}
                        className="w-full"
                        value={field.type}
                        onChange={(event) =>
                          updateRowField(rowIndex, fieldIndex, {
                            type: event.target.value as ValueType,
                          })
                        }
                      >
                        <NativeSelectOption value="text">文本</NativeSelectOption>
                        <NativeSelectOption value="int">整数</NativeSelectOption>
                        <NativeSelectOption value="bool">布尔</NativeSelectOption>
                      </NativeSelect>
                    </Field>
                    <Field className="min-w-32 flex-1">
                      <FieldLabel htmlFor={`draft-row-${rowIndex}-value-${fieldIndex}`}>
                        输入值
                      </FieldLabel>
                      {field.type === 'bool' ? (
                        <NativeSelect
                          id={`draft-row-${rowIndex}-value-${fieldIndex}`}
                          className="w-full"
                          value={field.value === 'true' ? 'true' : 'false'}
                          onChange={(event) =>
                            updateRowField(rowIndex, fieldIndex, { value: event.target.value })
                          }
                        >
                          <NativeSelectOption value="true">true</NativeSelectOption>
                          <NativeSelectOption value="false">false</NativeSelectOption>
                        </NativeSelect>
                      ) : (
                        <Input
                          id={`draft-row-${rowIndex}-value-${fieldIndex}`}
                          value={field.value}
                          inputMode={field.type === 'int' ? 'numeric' : undefined}
                          onChange={(event) =>
                            updateRowField(rowIndex, fieldIndex, { value: event.target.value })
                          }
                        />
                      )}
                    </Field>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`移除输入行 ${rowIndex + 1} 字段 ${fieldIndex + 1}`}
                      onClick={() =>
                        setRows((prev) =>
                          prev.map((item, i) =>
                            i === rowIndex
                              ? {
                                  ...item,
                                  fields: item.fields.filter((_, fi) => fi !== fieldIndex),
                                }
                              : item,
                          ),
                        )
                      }
                    >
                      <Trash2Icon />
                      移除字段
                    </Button>
                  </div>
                ))}
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`为输入行 ${rowIndex + 1} 添加输入字段`}
                    onClick={() =>
                      setRows((prev) =>
                        prev.map((item, i) =>
                          i === rowIndex
                            ? {
                                ...item,
                                fields: [
                                  ...item.fields,
                                  { key: '', type: 'text' as ValueType, value: '' },
                                ],
                              }
                            : item,
                        ),
                      )
                    }
                  >
                    <PlusIcon />
                    添加输入字段
                  </Button>
                </div>
              </div>
            ))}
          </section>

          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">证据要求（外部事实来源）</h3>
                <p className="text-xs text-muted-foreground">
                  声明受信任执行器将采集的来源与字段类型；检查只能引用已声明字段。
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setSources((prev) => [
                    ...prev,
                    {
                      name: `source${prev.length + 1}`,
                      fields: [{ name: 'observed', type: 'bool' }],
                    },
                  ])
                }
              >
                <PlusIcon />
                添加来源
              </Button>
            </div>
            {fieldErrors.sources && <FieldError>{fieldErrors.sources}</FieldError>}
            {sources.map((source, sourceIndex) => (
              <div key={sourceIndex} className="flex flex-col gap-3 rounded-lg border p-3">
                <div className="flex flex-wrap items-end gap-3">
                  <Field className="min-w-40 flex-1">
                    <FieldLabel htmlFor={`draft-source-${sourceIndex}-name`}>来源名</FieldLabel>
                    <Input
                      id={`draft-source-${sourceIndex}-name`}
                      value={source.name}
                      onChange={(event) =>
                        updateSource(sourceIndex, { name: event.target.value })
                      }
                    />
                  </Field>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-label={`移除来源 ${source.name || sourceIndex + 1}`}
                    disabled={sources.length <= 1}
                    onClick={() =>
                      setSources((prev) => prev.filter((_, i) => i !== sourceIndex))
                    }
                  >
                    <Trash2Icon />
                    移除来源
                  </Button>
                </div>
                {source.fields.map((field, fieldIndex) => (
                  <div key={fieldIndex} className="flex flex-wrap items-end gap-2">
                    <Field className="min-w-32 flex-1">
                      <FieldLabel htmlFor={`draft-source-${sourceIndex}-field-${fieldIndex}`}>
                        字段名
                      </FieldLabel>
                      <Input
                        id={`draft-source-${sourceIndex}-field-${fieldIndex}`}
                        value={field.name}
                        onChange={(event) =>
                          updateSourceField(sourceIndex, fieldIndex, {
                            name: event.target.value,
                          })
                        }
                      />
                    </Field>
                    <Field className="w-32">
                      <FieldLabel htmlFor={`draft-source-${sourceIndex}-type-${fieldIndex}`}>
                        字段类型
                      </FieldLabel>
                      <NativeSelect
                        id={`draft-source-${sourceIndex}-type-${fieldIndex}`}
                        className="w-full"
                        value={field.type}
                        onChange={(event) =>
                          updateSourceField(sourceIndex, fieldIndex, {
                            type: event.target.value as FactType,
                          })
                        }
                      >
                        {FACT_TYPES.map((type) => (
                          <NativeSelectOption key={type} value={type}>
                            {type}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </Field>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={`移除来源 ${source.name || sourceIndex + 1} 的字段 ${field.name || fieldIndex + 1}`}
                      onClick={() =>
                        setSources((prev) =>
                          prev.map((item, i) =>
                            i === sourceIndex
                              ? {
                                  ...item,
                                  fields: item.fields.filter((_, fi) => fi !== fieldIndex),
                                }
                              : item,
                          ),
                        )
                      }
                    >
                      <Trash2Icon />
                      移除字段
                    </Button>
                  </div>
                ))}
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-label={`为来源 ${source.name || sourceIndex + 1} 添加字段`}
                    onClick={() =>
                      setSources((prev) =>
                        prev.map((item, i) =>
                          i === sourceIndex
                            ? {
                                ...item,
                                fields: [...item.fields, { name: '', type: 'str' as FactType }],
                              }
                            : item,
                        ),
                      )
                    }
                  >
                    <PlusIcon />
                    添加字段
                  </Button>
                </div>
              </div>
            ))}
          </section>

          <section className="flex flex-col gap-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-medium">验收条件</h3>
                <p className="text-xs text-muted-foreground">
                  明确必须满足与禁止出现的业务结果；阻断项失败会阻止放行。
                </p>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() =>
                  setChecks((prev) => [...prev, newCheck(prev.length)])
                }
              >
                <PlusIcon />
                添加验收条件
              </Button>
            </div>
            {fieldErrors.checks && <FieldError>{fieldErrors.checks}</FieldError>}
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>ID</TableHead>
                  <TableHead>事实字段</TableHead>
                  <TableHead>算子</TableHead>
                  <TableHead>预期来源</TableHead>
                  <TableHead>预期值</TableHead>
                  <TableHead>阻断</TableHead>
                  <TableHead className="text-right">操作</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {checks.map((check, index) => (
                  <TableRow key={index}>
                    <TableCell>
                      <Input
                        aria-label={`验收条件 ${index + 1} ID`}
                        value={check.id}
                        onChange={(event) =>
                          updateCheck(index, { id: event.target.value })
                        }
                      />
                    </TableCell>
                    <TableCell>
                      <NativeSelect
                        aria-label={`验收条件 ${index + 1} 事实字段`}
                        className="w-full min-w-40"
                        value={factOptions.some((option) => option.value === check.actual) ? check.actual : ''}
                        onChange={(event) =>
                          updateCheck(index, { actual: event.target.value })
                        }
                      >
                        <NativeSelectOption value="">请选择字段</NativeSelectOption>
                        {factOptions.map((option) => (
                          <NativeSelectOption key={option.value} value={option.value}>
                            {option.label}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </TableCell>
                    <TableCell>
                      <NativeSelect
                        aria-label={`验收条件 ${index + 1} 算子`}
                        value={check.op}
                        onChange={(event) =>
                          updateCheck(index, { op: event.target.value as CheckDraft['op'] })
                        }
                      >
                        <NativeSelectOption value="eq">等于</NativeSelectOption>
                        <NativeSelectOption value="gte">大于等于</NativeSelectOption>
                        <NativeSelectOption value="lte">小于等于</NativeSelectOption>
                      </NativeSelect>
                    </TableCell>
                    <TableCell>
                      <NativeSelect
                        aria-label={`验收条件 ${index + 1} 预期来源`}
                        value={check.expectedMode}
                        onChange={(event) =>
                          updateCheck(index, {
                            expectedMode: event.target.value as ExpectedMode,
                          })
                        }
                      >
                        <NativeSelectOption value="literal">固定值</NativeSelectOption>
                        <NativeSelectOption value="row">引用输入列</NativeSelectOption>
                      </NativeSelect>
                    </TableCell>
                    <TableCell>
                      {check.expectedMode === 'row' ? (
                        <NativeSelect
                          aria-label={`验收条件 ${index + 1} 输入列`}
                          value={rowKeys.includes(check.expectedRowKey) ? check.expectedRowKey : ''}
                          onChange={(event) =>
                            updateCheck(index, { expectedRowKey: event.target.value })
                          }
                        >
                          <NativeSelectOption value="">请选择输入列</NativeSelectOption>
                          {rowKeys.map((key) => (
                            <NativeSelectOption key={key} value={key}>
                              {key}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      ) : (
                        <div className="flex min-w-36 items-center gap-1.5">
                          <NativeSelect
                            aria-label={`验收条件 ${index + 1} 预期类型`}
                            value={check.expectedType}
                            onChange={(event) =>
                              updateCheck(index, {
                                expectedType: event.target.value as ValueType,
                              })
                            }
                          >
                            <NativeSelectOption value="text">文本</NativeSelectOption>
                            <NativeSelectOption value="int">整数</NativeSelectOption>
                            <NativeSelectOption value="bool">布尔</NativeSelectOption>
                          </NativeSelect>
                          {check.expectedType === 'bool' ? (
                            <NativeSelect
                              aria-label={`验收条件 ${index + 1} 预期布尔值`}
                              value={check.expectedLiteral === 'true' ? 'true' : 'false'}
                              onChange={(event) =>
                                updateCheck(index, { expectedLiteral: event.target.value })
                              }
                            >
                              <NativeSelectOption value="true">true</NativeSelectOption>
                              <NativeSelectOption value="false">false</NativeSelectOption>
                            </NativeSelect>
                          ) : (
                            <Input
                              aria-label={`验收条件 ${index + 1} 预期值`}
                              value={check.expectedLiteral}
                              inputMode={check.expectedType === 'int' ? 'numeric' : undefined}
                              onChange={(event) =>
                                updateCheck(index, { expectedLiteral: event.target.value })
                              }
                            />
                          )}
                        </div>
                      )}
                    </TableCell>
                    <TableCell>
                      <Checkbox
                        aria-label={`验收条件 ${index + 1} 是否阻断`}
                        checked={check.block}
                        onCheckedChange={(checked) =>
                          updateCheck(index, { block: checked === true })
                        }
                      />
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={checks.length <= 1}
                        onClick={() =>
                          setChecks((prev) => prev.filter((_, i) => i !== index))
                        }
                      >
                        <Trash2Icon />
                        移除
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </section>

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
                  {checkingBase ? '核对中…' : '重新核对基准版本'}
                </Button>
              }
            >
              任务版本已被更新，本次未创建版本。请重新核对基准版本后重新提交；当前输入已保留。
            </ErrorAlert>
          )}
          {formError && <ErrorAlert>{formError}</ErrorAlert>}
          <div className="flex flex-col gap-1">
            <p className="text-xs text-muted-foreground">当前基准版本：v{baseVersion}</p>
            <p className="text-xs text-muted-foreground">
              重新核对会读取测试集最新版本并更新草稿基准，不会修改当前输入。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <Button type="submit" id="draft-submit" disabled={publishing}>
              {publishing && <Spinner data-icon="inline-start" />}
              {publishing ? '发布中…' : '发布任务版本'}
            </Button>
            {!versionConflict && (
              <Button
                type="button"
                variant="outline"
                disabled={publishing || checkingBase}
                onClick={() => void recheckBaseVersion()}
              >
                {checkingBase && <Spinner data-icon="inline-start" />}
                {checkingBase ? '核对中…' : '重新核对基准版本'}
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
                  : '将放弃当前复核的服务端草稿并恢复初始内容。此操作不会创建任务版本。'}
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
